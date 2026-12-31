// Runs one Codex session in a prepared workspace under the factory's execution policy. The agent
// edits and tests; it cannot touch Git metadata, credentials or unlisted hosts. Codex must be
// signed in with ChatGPT: API keys and other providers are never used.
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "smol-toml";
import { confirmBun } from "./bun-probe.ts";
import { PREFERENCE_PATTERNS } from "./preferences.ts";
import { confirmIsolation } from "./isolation-probes.ts";
import { saveStartupDiagnostics, TAIL_LIMIT } from "./startup-diagnostics.ts";
import {
  policyConfig,
  sandboxEnvironment,
  type ExecutionPolicy,
} from "./execution-policy.ts";
import {
  agentDirectory,
  canonical,
  factoryHome,
  loadRun,
  saveRun,
  SESSION_ID,
  type AgentRecord,
} from "./run-store.ts";
import {
  checkpoint,
  currentSupervisor,
  RunStopped,
  spawn,
} from "./supervisor.ts";

export class AgentError extends Error {}

export type Preferences = { model: string | null; effort: string | null };

/** Codex features that reach outside the sandbox or run configuration the factory did not choose. */
const DISABLED_FEATURES = [
  "hooks",
  "apps",
  "plugins",
  "remote_plugin",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "memories",
];

/**
 * Native helpers run as threads of the same Codex process. They share its permission profile,
 * environment and network proxy, and stop when the factory stops the session at its deadline.
 * Helpers cannot start their own helpers.
 */
export const DELEGATION = { maxDepth: 1, maxThreads: 4 };

const toml = (value: string) => JSON.stringify(value);

/** Only the model and reasoning effort carry over from the user's Codex configuration. */
export async function readPreferences(codexHome: string): Promise<Preferences> {
  let config: Record<string, unknown>;
  try {
    config = parse(await readFile(join(codexHome, "config.toml"), "utf8"), {
      // An unrelated 64-bit setting is valid TOML and must not stop the run.
      integersAsBigInt: "asNeeded",
    });
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT")
      return { model: null, effort: null };
    throw new AgentError(
      "Cannot read the Codex configuration. Check ~/.codex/config.toml.",
    );
  }
  const pick = (value: unknown, pattern: RegExp) =>
    typeof value === "string" && pattern.test(value) ? value : null;
  return {
    model: pick(config.model, PREFERENCE_PATTERNS.model),
    effort: pick(config.model_reasoning_effort, PREFERENCE_PATTERNS.effort),
  };
}

type Outcome = {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
};

/** Drain even very noisy processes, keeping only the tail for classification. */
async function diagnosticTail(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of stream)
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(
      -(TAIL_LIMIT + 1),
    );
  return tail + decoder.decode();
}

async function codex(
  policy: ExecutionPolicy,
  args: string[],
  timeoutMs = 30_000,
): Promise<Outcome> {
  const env = { ...sandboxEnvironment(policy), CODEX_HOME: policy.codexHome };
  const child = await spawn([policy.codex, ...args], {
    env,
    cwd: policy.workspace,
    stdin: "ignore",
  });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [stdout, stderr, status] = await Promise.all([
      diagnosticTail(child.stdout),
      diagnosticTail(child.stderr),
      child.exited,
    ]);
    checkpoint();
    return {
      status: child.signalCode ? null : status,
      signal: child.signalCode ?? null,
      stdout,
      stderr,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Confirms Codex is installed and signed in with ChatGPT, using the same environment as the
 * session. An API key login, a missing login or unreadable status stops the run.
 */
export async function checkAuthentication(
  policy: ExecutionPolicy,
): Promise<{ version: string }> {
  const unavailable = (error: unknown) => {
    if (error instanceof RunStopped) throw error;
    return null;
  };
  const version = await codex(policy, ["--version"]).catch(unavailable);
  const match =
    version?.status === 0 ? /^codex-cli (\S+)$/m.exec(version.stdout) : null;
  if (!match)
    throw new AgentError("Cannot run the Codex CLI. Check the installation.");
  const status = await codex(policy, ["login", "status"]).catch(unavailable);
  if (
    status?.status !== 0 ||
    !/^Logged in using ChatGPT\s*$/m.test(`${status.stdout}\n${status.stderr}`)
  ) {
    throw new AgentError(
      "Codex is not signed in with ChatGPT. Run `codex login` and choose ChatGPT; API keys are not used.",
    );
  }
  return { version: match[1]! };
}

/**
 * Builds the `codex exec` command, or with `resume` the command that continues that exact
 * session. Everything outside the policy and preferences is fixed here, and a resumed session
 * gets the same restrictions as the first turn.
 */
export function execArguments(
  policy: ExecutionPolicy,
  preferences: Preferences,
  schemaPath: string,
  resume?: string,
): string[] {
  return [
    policy.codex,
    "exec",
    "--json",
    "--color",
    "never",
    // User configuration may add MCP servers, plugins or permissive settings; rules may allow
    // commands outside the sandbox. Neither applies to factory sessions.
    "--ignore-user-config",
    "--ignore-rules",
    "-C",
    policy.workspace,
    "--output-schema",
    schemaPath,
    ...(preferences.model ? ["-m", preferences.model] : []),
    ...(preferences.effort
      ? ["-c", `model_reasoning_effort=${toml(preferences.effort)}`]
      : []),
    "-c",
    'forced_login_method="chatgpt"',
    "-c",
    'model_provider="openai"',
    "-c",
    'approval_policy="never"',
    "-c",
    'web_search="live"',
    "-c",
    'shell_environment_policy.inherit="all"',
    "-c",
    "shell_environment_policy.ignore_default_excludes=false",
    "-c",
    `agents.max_depth=${DELEGATION.maxDepth}`,
    "-c",
    `agents.max_threads=${DELEGATION.maxThreads}`,
    ...DISABLED_FEATURES.flatMap((feature) => ["--disable", feature]),
    ...policyConfig(policy),
    // An explicit session ID only: never --last, which could pick an unrelated recent session.
    ...(resume ? ["resume", resume] : []),
    "-",
  ];
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function usageCounts(value: unknown): AgentRecord["usage"] {
  const usage = object(value);
  const count = (n: unknown) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;
  return usage
    ? {
        inputTokens: count(usage.input_tokens),
        cachedInputTokens: count(usage.cached_input_tokens),
        outputTokens: count(usage.output_tokens),
      }
    : null;
}

// Keep only known operation names. Arguments, paths and diagnostics are private.
function operation(command: unknown) {
  if (typeof command !== "string") return undefined;
  return /\b(?:git (?:status|diff|add|switch|commit|push)|(?:npm|bun|yarn|pnpm) (?:install|test))\b/.exec(
    command,
  )?.[0];
}

export function sanitizeEvent(event: Record<string, unknown>) {
  const item = object(event.item);
  const label = (value: unknown) =>
    typeof value === "string" && /^[a-z][a-z_.]{0,49}$/.test(value)
      ? value
      : undefined;
  const error = event.type === "turn.failed" || event.type === "error";
  return {
    type: label(event.type) ?? "unknown",
    thread_id:
      typeof event.thread_id === "string" &&
      /^[0-9a-f-]{8,64}$/i.test(event.thread_id)
        ? event.thread_id
        : undefined,
    item: item
      ? {
          id:
            typeof item.id === "string" && /^item_\d+$/.test(item.id)
              ? item.id
              : undefined,
          type: label(item.type),
          status: label(item.status),
          operation: operation(item.command),
          exit_code: Number.isSafeInteger(item.exit_code)
            ? item.exit_code
            : undefined,
          changedFiles: Array.isArray(item.changes)
            ? item.changes.length
            : undefined,
          // Plan progress and helper activity keep counts and tool names, never their text.
          plan: Array.isArray(item.items)
            ? {
                total: item.items.length,
                completed: item.items.filter(
                  (step) => object(step)?.completed === true,
                ).length,
              }
            : undefined,
          tool: label(item.tool),
        }
      : undefined,
    usage: usageCounts(event.usage) ?? undefined,
    error: error
      ? classify(String(object(event.error)?.message ?? event.message))
      : undefined,
  };
}

export type AgentEvent = ReturnType<typeof sanitizeEvent>;

const QUOTA =
  "Codex usage limit reached. No other provider or API key is used; try again after it resets. The workspace is preserved.";

/** Exhausted quota, as opposed to a transient limit Codex is already retrying. */
function exhausted(message: string) {
  return (
    /usage limit|quota|insufficient_quota|rate.?limit|too many requests/i.test(
      message,
    ) && !/reconnecting|retrying/i.test(message)
  );
}

function classify(message: string): string {
  if (exhausted(message)) return QUOTA;
  if (
    /unauthori[sz]ed|\b401\b|log ?in again|refresh token|not logged in/i.test(
      message,
    )
  )
    return "Codex authentication failed. Run `codex login` with ChatGPT, then resubmit.";
  return "Codex stopped with an error before returning a result.";
}

/** Files matching `name` under `directory`. Hidden directories and symlinks are not followed. */
async function* findFiles(
  directory: string,
  name: RegExp,
): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith("."))
      yield* findFiles(path, name);
    else if (entry.isFile() && name.test(entry.name)) yield path;
  }
}

/** Reads the model and effort Codex actually used from its session record, when available. */
export async function effectiveSettings(
  codexHome: string,
  sessionId: string,
): Promise<Preferences | null> {
  if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) return null;
  try {
    // Codex names a record rollout-<timestamp>-<session ID>.jsonl.
    const name = new RegExp(`^rollout-.*-${sessionId}\\.jsonl$`);
    for await (const path of findFiles(join(codexHome, "sessions"), name)) {
      for await (const line of lines(createReadStream(path))) {
        const entry = object(JSON.parse(line || "null"));
        const payload = object(entry?.payload);
        if (entry?.type === "turn_context" && payload) {
          return {
            model: typeof payload.model === "string" ? payload.model : null,
            effort: typeof payload.effort === "string" ? payload.effort : null,
          };
        }
      }
    }
  } catch {
    /* A missing or unreadable session record leaves the values unknown. */
  }
  return null;
}

export type AgentOptions = {
  prompt: string;
  /** JSON Schema for the final response. */
  schema: object;
  home?: string;
  /** Per-run model or effort, overriding the user's Codex configuration. */
  preferences?: Partial<Preferences>;
  /** Absolute run deadline, including authentication and isolation checks. */
  deadline?: Date;
  /** Additional limit on the session itself. */
  timeoutMs?: number;
  /** Called with each sanitized event, for progress. */
  onEvent?: (event: AgentEvent) => void;
  now?: () => Date;
  /**
   * Continue the run's recorded session for its one correction instead of starting a new one.
   * The run must hold a correction request for this session that has not yet run.
   */
  resume?: string;
};

async function* lines(stream: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
    }
    if (buffer.length > 16 * 1024 * 1024)
      throw new AgentError("Oversized Codex event.");
  }
  buffer += decoder.decode();
  if (buffer.trim()) yield buffer;
}

async function readEvents(
  stream: ReadableStream<Uint8Array>,
  path: string,
  onEvent: AgentOptions["onEvent"],
  onQuota: () => void,
) {
  const file = await open(path, "w", 0o600);
  let sessionId: string | null = null;
  let usage: AgentRecord["usage"] = null;
  let message: string | null = null;
  let failure: string | null = null;
  let commands = 0;
  try {
    for await (const line of lines(stream)) {
      let event;
      try {
        event = object(JSON.parse(line));
      } catch {
        continue;
      }
      if (!event) continue;
      const item = object(event.item);
      const safe = sanitizeEvent(event);
      if (safe.type === "thread.started") sessionId = safe.thread_id ?? null;
      if (safe.type === "turn.completed") usage = safe.usage ?? null;
      if (safe.type === "turn.failed")
        failure = String(object(event.error)?.message ?? "turn failed").slice(
          0,
          16_384,
        );
      if (
        safe.type === "item.completed" &&
        item?.type === "agent_message" &&
        typeof item.text === "string"
      )
        message = item.text;
      if (safe.type === "item.completed" && item?.type === "command_execution")
        commands++;
      await file.writeFile(JSON.stringify(safe) + "\n");
      onEvent?.(safe);
      if (safe.error === QUOTA) onQuota();
    }
    return { sessionId, usage, message, failure, commands };
  } finally {
    await file.close();
  }
}

export type AgentResult = {
  record: AgentRecord & { commands: number };
  result: unknown;
};

/**
 * Runs one Codex session and records its session ID, sanitized events, process outcome and
 * final structured response with the run. Before launching, it confirms the ChatGPT sign-in and
 * probes the execution policy; either failure stops the run with nothing executed. The caller
 * validates the response.
 */
export async function runAgent(
  runId: string,
  policy: ExecutionPolicy,
  options: AgentOptions,
): Promise<AgentResult> {
  const home = await canonical(options.home ?? factoryHome());
  const now = options.now ?? (() => new Date());
  const { resume } = options;
  const directory = agentDirectory(home, runId, resume !== undefined);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const schemaPath = join(directory, "result.schema.json");
  const eventsPath = join(directory, "events.jsonl");
  await writeFile(schemaPath, `${JSON.stringify(options.schema, null, 2)}\n`, {
    mode: 0o600,
  });

  const run = await loadRun(runId, { home });
  if (run.state !== "ready" || run.workspace.path !== policy.workspace)
    throw new AgentError(`Run ${runId} is not ready for the agent.`);
  if (
    resume !== undefined &&
    (!SESSION_ID.test(resume) ||
      run.agent?.sessionId !== resume ||
      run.correction?.sessionId !== resume ||
      run.correction.agent !== null)
  ) {
    throw new AgentError(
      `Run ${runId} has no pending correction for the recorded Codex session.`,
    );
  }
  function remainingTime(at: Date) {
    const remaining = options.deadline
      ? options.deadline.getTime() - at.getTime()
      : Infinity;
    if (!(remaining > 0))
      throw new RunStopped(
        "deadline",
        "The run's deadline passed before Codex could start. The workspace is preserved.",
      );
    return Math.min(remaining, options.timeoutMs ?? 60 * 60_000);
  }
  remainingTime(now());
  const { version } = await checkAuthentication(policy);
  await confirmIsolation(policy, run, { home });
  await confirmBun(policy);
  // A correction continues the original session, even if config or overrides changed.
  const original = resume ? run.agent : null;
  const requested = original
    ? {
        model: original.requested.model ?? original.effective?.model ?? null,
        effort: original.requested.effort ?? original.effective?.effort ?? null,
      }
    : {
        ...(await readPreferences(policy.codexHome)),
        ...options.preferences,
      };
  const start = now();
  const remaining = remainingTime(start);
  const startedAt = start.toISOString();
  const env = { ...sandboxEnvironment(policy), CODEX_HOME: policy.codexHome };
  let child;
  try {
    child = await spawn(execArguments(policy, requested, schemaPath, resume), {
      env,
      cwd: policy.workspace,
      stdin: "pipe",
    });
  } catch (error) {
    if (error instanceof RunStopped) throw error;
    throw new AgentError("Cannot launch Codex.");
  }

  const supervisor = currentSupervisor();
  let timedOut = false;
  let quota = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (supervisor && Date.now() >= supervisor.deadline.getTime())
      supervisor.stop("deadline");
    else child.kill();
  }, remaining);
  // Exhausted quota stops the session and the run at once. Nothing retries elsewhere.
  const onQuota = () => {
    if (quota) return;
    quota = true;
    if (supervisor) supervisor.stop("quota");
    else child.kill();
  };
  const stopped = () => {
    const reason = supervisor?.stopped ?? (quota ? "quota" : null);
    if (reason)
      return reason === "quota"
        ? new RunStopped("quota", QUOTA)
        : new RunStopped(reason);
    return timedOut
      ? new RunStopped(
          "deadline",
          "Codex did not finish before the deadline. The workspace is preserved.",
        )
      : null;
  };

  let stderr: string;
  let status: number;
  let session: Awaited<ReturnType<typeof readEvents>>;
  try {
    child.stdin.end(options.prompt);
    [stderr, status, session] = await Promise.all([
      diagnosticTail(child.stderr),
      child.exited,
      readEvents(child.stdout, eventsPath, options.onEvent, onQuota),
    ]);
  } catch {
    child.kill();
    await child.exited;
    throw stopped() ?? new AgentError("Cannot record the Codex event stream.");
  } finally {
    clearTimeout(timer);
  }
  const { sessionId, usage, failure, message, commands } = session;
  // A busy event loop can deliver a completed process before its timeout callback.
  if (options.deadline && now() >= options.deadline) timedOut = true;

  const stop = stopped();
  let result: unknown = null;
  let reason: string | null = null;
  if (stop) reason = stop.message;
  else if (child.signalCode)
    reason = `Codex was terminated by signal ${child.signalCode}.`;
  else if (failure !== null || status !== 0)
    reason = classify(`${failure ?? ""}\n${stderr}`);
  else if (resume !== undefined && sessionId === null)
    reason = "Codex did not confirm the resumed session ID.";
  else if (resume !== undefined && sessionId !== resume)
    reason = "Codex continued a different session than the recorded one.";
  else if (message === null)
    reason = "Codex finished without a final response.";
  else {
    try {
      result = JSON.parse(message);
    } catch {
      reason = "Codex returned a final response that is not valid JSON.";
    }
  }
  if (result !== null)
    await writeFile(
      join(directory, "result.json"),
      `${JSON.stringify(result, null, 2)}\n`,
      { mode: 0o600 },
    );

  // Never collect command output from an established session. A logging failure
  // must not replace the original Codex error or prevent saving the run.
  const diagnosticsFile =
    reason && !sessionId
      ? await saveStartupDiagnostics(directory, stderr, policy.user).catch(
          () => undefined,
        )
      : undefined;
  const record: AgentResult["record"] = {
    sessionId,
    codexVersion: version,
    requested,
    effective: sessionId
      ? await effectiveSettings(policy.codexHome, sessionId)
      : null,
    startedAt,
    finishedAt: now().toISOString(),
    exit: {
      status: child.signalCode ? null : status,
      signal: child.signalCode ?? null,
      timedOut,
    },
    usage,
    commands,
    failure: reason,
    ...(diagnosticsFile && { diagnosticsFile }),
    eventsFile: eventsPath,
    resultFile: result !== null ? join(directory, "result.json") : null,
  };
  const latest = await loadRun(runId, { home });
  if (resume !== undefined && latest.correction) {
    await saveRun(
      home,
      {
        ...latest,
        correction: { ...latest.correction, agent: record },
        lastCompletedStep: reason
          ? latest.lastCompletedStep
          : "agent returned a correction",
      },
      now,
    );
  } else {
    await saveRun(
      home,
      {
        ...latest,
        agent: record,
        lastCompletedStep: reason
          ? latest.lastCompletedStep
          : "agent returned a result",
      },
      now,
    );
  }
  if (stop) throw stop;
  if (reason === QUOTA) {
    onQuota();
    throw stopped();
  }
  if (reason) throw new AgentError(reason);
  return { record, result };
}
