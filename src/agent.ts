// Runs one Codex session in a prepared workspace under the factory's execution policy. The agent
// edits and tests; it cannot touch Git metadata, credentials or unlisted hosts. Codex must be
// signed in with ChatGPT: API keys and other providers are never used.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { confirmIsolation } from "./isolation-probes";
import { policyConfig, sandboxEnvironment, type ExecutionPolicy } from "./execution-policy";
import { canonical, factoryHome, loadRun, runPaths, saveRun, type AgentRecord } from "./run-store";

export class AgentError extends Error {}

export type Preferences = { model: string | null; effort: string | null };

/** Codex features that reach outside the sandbox or run configuration the factory did not choose. */
const DISABLED_FEATURES = ["hooks", "apps", "plugins", "remote_plugin", "browser_use", "browser_use_external", "computer_use", "memories"];

const toml = (value: string) => JSON.stringify(value);

/** Only the model and reasoning effort carry over from the user's Codex configuration. */
export async function readPreferences(codexHome: string): Promise<Preferences> {
  let config: Record<string, unknown>;
  try {
    config = Bun.TOML.parse(await readFile(join(codexHome, "config.toml"), "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { model: null, effort: null };
    throw new AgentError("Cannot read the Codex configuration. Check ~/.codex/config.toml.");
  }
  const pick = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value) ? value : null;
  return {
    model: pick(config.model, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/),
    effort: pick(config.model_reasoning_effort, /^[a-z]{1,20}$/),
  };
}

type Outcome = { status: number | null; signal: string | null; stdout: string; stderr: string };

async function codex(policy: ExecutionPolicy, args: string[], timeoutMs = 30_000): Promise<Outcome> {
  const env = { ...sandboxEnvironment(policy), CODEX_HOME: policy.codexHome };
  const child = Bun.spawn([policy.codex, ...args], { env, cwd: policy.workspace, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { status: child.signalCode ? null : status, signal: child.signalCode ?? null, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Confirms Codex is installed and signed in with ChatGPT, using the same environment as the
 * session. An API key login, a missing login or unreadable status stops the run.
 */
export async function checkAuthentication(policy: ExecutionPolicy): Promise<{ version: string }> {
  const version = await codex(policy, ["--version"]).catch(() => null);
  const match = version?.status === 0 ? /^codex-cli (\S+)$/m.exec(version.stdout) : null;
  if (!match) throw new AgentError("Cannot run the Codex CLI. Check the installation.");
  const status = await codex(policy, ["login", "status"]).catch(() => null);
  if (status?.status !== 0 || !/^Logged in using ChatGPT\s*$/m.test(`${status.stdout}\n${status.stderr}`)) {
    throw new AgentError("Codex is not signed in with ChatGPT. Run `codex login` and choose ChatGPT; API keys are not used.");
  }
  return { version: match[1]! };
}

/** Builds the `codex exec` command. Everything outside the policy and preferences is fixed here. */
export function execArguments(policy: ExecutionPolicy, preferences: Preferences, schemaPath: string): string[] {
  return [
    policy.codex, "exec", "--json", "--color", "never",
    // User configuration may add MCP servers, plugins or permissive settings; rules may allow
    // commands outside the sandbox. Neither applies to factory sessions.
    "--ignore-user-config", "--ignore-rules",
    "-C", policy.workspace, "--output-schema", schemaPath,
    ...(preferences.model ? ["-m", preferences.model] : []),
    ...(preferences.effort ? ["-c", `model_reasoning_effort=${toml(preferences.effort)}`] : []),
    "-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"',
    "-c", 'approval_policy="never"', "-c", 'web_search="live"',
    "-c", 'shell_environment_policy.inherit="all"', "-c", "shell_environment_policy.ignore_default_excludes=false",
    ...DISABLED_FEATURES.flatMap(feature => ["--disable", feature]),
    ...policyConfig(policy),
    "-",
  ];
}

type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number };

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const clip = (value: unknown, length = 200) => typeof value === "string" ? value.slice(0, length) : undefined;

/**
 * Keeps the shape of an event without command output, file contents, reasoning or messages,
 * which can contain anything the agent read.
 */
export function sanitizeEvent(event: Record<string, unknown>) {
  const item = object(event.item);
  const changes = Array.isArray(item?.changes) ? item.changes.map(change => clip(object(change)?.path, 500)).filter(Boolean) : undefined;
  return {
    type: clip(event.type, 50),
    ...(event.thread_id !== undefined ? { thread_id: clip(event.thread_id, 100) } : {}),
    ...(item ? { item: { id: clip(item.id, 100), type: clip(item.type, 50), status: clip(item.status, 50), command: clip(item.command, 500), exit_code: typeof item.exit_code === "number" ? item.exit_code : undefined, changes } } : {}),
    ...(event.usage !== undefined ? { usage: event.usage } : {}),
    ...(event.type === "turn.failed" || event.type === "error" ? { error: clip(object(event.error)?.message ?? event.message) } : {}),
  };
}

function classify(message: string): string {
  if (/usage limit|quota|insufficient_quota|rate.?limit|too many requests/i.test(message)) return "Codex usage limit reached. Try again after it resets; the workspace is preserved.";
  if (/unauthori[sz]ed|\b401\b|log ?in again|refresh token|not logged in/i.test(message)) return "Codex authentication failed. Run `codex login` with ChatGPT, then resubmit.";
  return "Codex stopped with an error before returning a result.";
}

/** Reads the model and effort Codex actually used from its session record, when available. */
export async function effectiveSettings(codexHome: string, sessionId: string): Promise<Preferences | null> {
  if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) return null;
  try {
    for await (const path of new Bun.Glob(`**/rollout-*-${sessionId}.jsonl`).scan({ cwd: join(codexHome, "sessions"), absolute: true })) {
      for (const line of (await readFile(path, "utf8")).split("\n")) {
        const entry = object(JSON.parse(line || "null"));
        const payload = object(entry?.payload);
        if (entry?.type === "turn_context" && payload) {
          return { model: typeof payload.model === "string" ? payload.model : null, effort: typeof payload.effort === "string" ? payload.effort : null };
        }
      }
    }
  } catch { /* A missing or unreadable session record leaves the values unknown. */ }
  return null;
}

export type AgentOptions = {
  prompt: string;
  /** JSON Schema for the final response. */
  schema: object;
  home?: string;
  /** Per-run model or effort, overriding the user's Codex configuration. */
  preferences?: Partial<Preferences>;
  timeoutMs?: number;
  /** Called with each sanitized event, for progress. */
  onEvent?: (event: ReturnType<typeof sanitizeEvent>) => void;
  now?: () => Date;
};

export type AgentResult = { record: AgentRecord; result: unknown };

/**
 * Runs one Codex session and records its session ID, sanitized events, process outcome and
 * final structured response with the run. Before launching, it confirms the ChatGPT sign-in and
 * probes the execution policy; either failure stops the run with nothing executed. The caller
 * validates the response.
 */
export async function runAgent(runId: string, policy: ExecutionPolicy, options: AgentOptions): Promise<AgentResult> {
  const home = await canonical(options.home ?? factoryHome());
  const now = options.now ?? (() => new Date());
  const directory = join(runPaths(home, runId).directory, "agent");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const schemaPath = join(directory, "result.schema.json");
  const eventsPath = join(directory, "events.jsonl");
  await writeFile(schemaPath, `${JSON.stringify(options.schema, null, 2)}\n`, { mode: 0o600 });

  const run = await loadRun(runId, { home });
  if (run.state !== "ready" || run.workspace.path !== policy.workspace) throw new AgentError(`Run ${runId} is not ready for the agent.`);
  const { version } = await checkAuthentication(policy);
  await confirmIsolation(policy, run, { home });
  const requested = { ...await readPreferences(policy.codexHome), ...options.preferences };
  const startedAt = now().toISOString();
  const env = { ...sandboxEnvironment(policy), CODEX_HOME: policy.codexHome };
  let child;
  try {
    child = Bun.spawn(execArguments(policy, requested, schemaPath), { env, cwd: policy.workspace, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  } catch {
    throw new AgentError("Cannot launch Codex.");
  }
  child.stdin.write(options.prompt);
  await child.stdin.end();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
  }, options.timeoutMs ?? 60 * 60_000);

  // Assigned by the event reader; the casts stop narrowing to the initial null.
  let sessionId = null as string | null;
  let usage = null as Usage | null;
  let message = null as string | null;
  let failure = null as string | null;
  const events: string[] = [];
  const consume = (line: string) => {
    let event: Record<string, unknown> | null;
    try { event = object(JSON.parse(line)); } catch { event = null; }
    if (!event) return;
    const item = object(event.item);
    if (event.type === "thread.started" && typeof event.thread_id === "string") sessionId = event.thread_id;
    if (event.type === "turn.completed") {
      const reported = object(event.usage);
      usage = { inputTokens: Number(reported?.input_tokens ?? 0), cachedInputTokens: Number(reported?.cached_input_tokens ?? 0), outputTokens: Number(reported?.output_tokens ?? 0) };
    }
    if (event.type === "turn.failed") failure = String(object(event.error)?.message ?? "turn failed");
    if (event.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") message = item.text;
    const safe = sanitizeEvent(event);
    events.push(JSON.stringify(safe));
    options.onEvent?.(safe);
  };

  const reader = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        consume(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    if (buffer.trim()) consume(buffer);
  })();
  // Diagnostics stay private: stderr is only classified, never stored or shown.
  const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited, reader]);
  clearTimeout(timer);
  await writeFile(eventsPath, events.length ? `${events.join("\n")}\n` : "", { mode: 0o600 });

  let result: unknown = null;
  let reason: string | null = null;
  if (timedOut) reason = "Codex did not finish before the deadline. The workspace is preserved.";
  else if (child.signalCode) reason = `Codex was terminated by signal ${child.signalCode}.`;
  else if (failure !== null || status !== 0) reason = classify(`${failure ?? ""}\n${stderr}`);
  else if (message === null) reason = "Codex finished without a final response.";
  else {
    try { result = JSON.parse(message); } catch { reason = "Codex returned a final response that is not valid JSON."; }
  }
  if (result !== null) await writeFile(join(directory, "result.json"), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });

  const record: AgentRecord = {
    sessionId, codexVersion: version, requested,
    effective: sessionId ? await effectiveSettings(policy.codexHome, sessionId) : null,
    startedAt, finishedAt: now().toISOString(),
    exit: { status: child.signalCode ? null : status, signal: child.signalCode ?? null, timedOut },
    usage, failure: reason, eventsFile: eventsPath, resultFile: result !== null ? join(directory, "result.json") : null,
  };
  const latest = await loadRun(runId, { home });
  await saveRun(home, { ...latest, agent: record, lastCompletedStep: reason ? latest.lastCompletedStep : "agent returned a result" }, now);
  if (reason) throw new AgentError(reason);
  return { record, result };
}
