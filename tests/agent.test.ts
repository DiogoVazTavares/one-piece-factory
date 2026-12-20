import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentError, readPreferences, runAgent } from "../src/agent";
import { IsolationError, preparePolicy } from "../src/execution-policy";
import { HANDOFF_SCHEMA } from "../src/handoff";
import { RunStopped } from "../src/supervisor";
import { sanitizeStartupDiagnostics } from "../src/startup-diagnostics";
import { saveRun } from "../src/run-store";
import { loadRun } from "../src/workspace";
import {
  checkoutState,
  git,
  installFakeCodex,
  preparedRun,
  SESSION,
} from "./support";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-agent-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));
const SLOW = 60_000;

const started = { type: "thread.started", thread_id: SESSION };
const command = {
  type: "item.completed",
  item: {
    id: "item_1",
    type: "command_execution",
    command: "bun test --arg SECRET_COMMAND_MARKER",
    aggregated_output: "SECRET_OUTPUT_MARKER",
    exit_code: 0,
    status: "completed",
  },
};
const message = (text: string) => ({
  type: "item.completed",
  item: { id: "item_2", type: "agent_message", text },
});
const completed = {
  type: "turn.completed",
  usage: {
    input_tokens: 1200,
    cached_input_tokens: 800,
    output_tokens: 300,
    private: "SECRET_USAGE_MARKER",
  },
};
const handoff = {
  outcome: "change",
  summary: "Fixed it.",
  question: null,
  branch: "fix/42-total",
  commit_message: "fix: total",
  changed_files: [{ path: "app.txt", reason: "the fix" }],
};

const saved = {
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  GH_TOKEN: process.env.GH_TOKEN,
  CODEX_API_KEY: process.env.CODEX_API_KEY,
};
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function fixture(scenario: Record<string, unknown>) {
  const f = await preparedRun(temporary);
  const fake = await installFakeCodex(f.root, scenario);
  const policy = await preparePolicy(f.run, {
    home: f.home,
    codex: fake.codex,
    codexHome: fake.codexHome,
  });
  return { ...f, ...fake, policy };
}

test("carries over only the model and reasoning effort from the user's Codex configuration", async () => {
  const home = await mkdtemp(join(temporary, "prefs-"));
  expect(await readPreferences(home)).toEqual({ model: null, effort: null });
  await writeFile(
    join(home, "config.toml"),
    'model = "gpt-x"\nmodel_reasoning_effort = "high"\nsandbox_mode = "danger-full-access"\n',
  );
  expect(await readPreferences(home)).toEqual({
    model: "gpt-x",
    effort: "high",
  });
  await writeFile(
    join(home, "config.toml"),
    'model = "--dangerously-bypass"\nmodel_reasoning_effort = "high; rm"\n',
  );
  expect(await readPreferences(home)).toEqual({ model: null, effort: null });
  await writeFile(join(home, "config.toml"), "not toml [");
  expect(readPreferences(home)).rejects.toThrow(AgentError);
});

test(
  "requires ChatGPT sign-in and never starts a session otherwise",
  async () => {
    for (const login of [
      "Logged in using an API key - REDACTED_TOKEN",
      "Not logged in",
    ]) {
      const f = await fixture({ login, events: [] });
      const failure = await runAgent(f.run.runId, f.policy, {
        prompt: "work",
        schema: HANDOFF_SCHEMA,
        home: f.home,
      }).catch((error) => error);
      expect(failure).toBeInstanceOf(AgentError);
      expect(failure.message).toContain("not signed in with ChatGPT");
      expect(failure.message).not.toContain("REDACTED_TOKEN");
      expect((await f.calls()).map((call) => call.args[0])).not.toContain(
        "exec",
      );
      expect(
        (await loadRun(f.run.runId, { home: f.home })).agent ?? null,
      ).toBeNull();
    }
  },
  SLOW,
);

test(
  "stops a Bun repository before agent execution when Bun is missing",
  async () => {
    const f = await fixture({});
    await writeFile(join(f.policy.workspace, "bun.lock"), "");
    const failure = await runAgent(
      f.run.runId,
      { ...f.policy, path: "/usr/bin:/bin" },
      {
        prompt: "work",
        schema: HANDOFF_SCHEMA,
        home: f.home,
      },
    ).catch((error) => error);
    expect(failure).toBeInstanceOf(IsolationError);
    expect(failure.message).toContain("Bun is not on the sandbox's PATH");
    expect((await f.calls()).map((call) => call.args[0])).not.toContain("exec");
  },
  SLOW,
);

test(
  "stops before launching when the restrictions cannot be confirmed",
  async () => {
    const f = await fixture({
      holes: ["git-ref-write"],
      events: [started, completed, message(JSON.stringify(handoff))],
    });
    const failure = await runAgent(f.run.runId, f.policy, {
      prompt: "work",
      schema: HANDOFF_SCHEMA,
      home: f.home,
    }).catch((error) => error);
    expect(failure).toBeInstanceOf(IsolationError);
    expect(failure.message).toContain("git-ref-write allowed");
    // Positive control: the same ref must be writable outside Seatbelt.
    const sandbox = (await f.calls()).find(
      (call) => call.args[0] === "sandbox",
    )!;
    const ref = sandbox.args.find((arg) =>
      arg.startsWith("refs/one-piece/probes/"),
    )!;
    await git(f.policy.gitView, "update-ref", ref, "HEAD");
    expect(await git(f.policy.gitView, "rev-parse", ref)).toBe(
      f.run.base.commit,
    );
    await git(f.policy.gitView, "update-ref", "-d", ref);
    expect((await f.calls()).map((call) => call.args[0])).not.toContain("exec");
    expect(
      (await loadRun(f.run.runId, { home: f.home })).agent ?? null,
    ).toBeNull();
  },
  SLOW,
);

test(
  "launches Codex with an explicit environment, fixed restrictions and the user's permitted preferences",
  async () => {
    process.env.OPENAI_API_KEY = "REDACTED_TOKEN";
    process.env.CODEX_API_KEY = "REDACTED_TOKEN";
    process.env.GH_TOKEN = "REDACTED_TOKEN";
    const f = await fixture({
      events: [started, completed, message(JSON.stringify(handoff))],
    });
    await runAgent(f.run.runId, f.policy, {
      prompt: "Implement issue 42.",
      schema: HANDOFF_SCHEMA,
      home: f.home,
    });
    const exec = (await f.calls()).find((call) => call.args[0] === "exec")!;
    const { args, env } = exec;

    expect(exec.stdin).toBe("Implement issue 42.");
    expect(args.at(-1)).toBe("-");
    for (const flag of ["--json", "--ignore-user-config", "--ignore-rules"])
      expect(args).toContain(flag);
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).not.toContain("--sandbox");
    expect(args[args.indexOf("-C") + 1]).toBe(f.run.workspace.path);
    expect(args[args.indexOf("-m") + 1]).toBe("gpt-preferred");
    const config = args.filter((_, index) => args[index - 1] === "-c");
    expect(config).toEqual(
      expect.arrayContaining([
        'model_reasoning_effort="medium"',
        'forced_login_method="chatgpt"',
        'model_provider="openai"',
        'approval_policy="never"',
        'default_permissions="one_piece"',
        "features.network_proxy=true",
      ]),
    );
    const disabled = args.filter((_, index) => args[index - 1] === "--disable");
    expect(disabled).toEqual(
      expect.arrayContaining(["hooks", "apps", "plugins", "computer_use"]),
    );
    // Native helpers stay available inside the same process, bounded in number and depth.
    expect(disabled.some((feature) => feature.startsWith("multi_agent"))).toBe(
      false,
    );
    expect(config).toEqual(
      expect.arrayContaining(["agents.max_depth=1", "agents.max_threads=4"]),
    );
    expect(
      JSON.parse(
        await readFile(args[args.indexOf("--output-schema") + 1]!, "utf8"),
      ),
    ).toEqual(HANDOFF_SCHEMA);

    // The child environment is explicit: no keys, tokens or sockets from the caller.
    expect(env.CODEX_HOME).toBe(f.codexHome);
    expect(env.HOME).toBe(f.policy.home);
    expect(env.TMPDIR).toBe(f.policy.tmp);
    for (const name of [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "GH_TOKEN",
      "SSH_AUTH_SOCK",
      "ONE_PIECE_HOME",
    ])
      expect(env[name]).toBeUndefined();
    expect(JSON.stringify(exec)).not.toContain("REDACTED_TOKEN");
  },
  SLOW,
);

test(
  "records the session ID apart from the run ID with sanitized events, the result and the process outcome",
  async () => {
    const f = await fixture({
      events: [
        started,
        { type: "turn.started" },
        command,
        "not json",
        completed,
        message(JSON.stringify(handoff)),
      ],
    });
    const eventsPath = join(
      f.home,
      "runs",
      f.run.runId,
      "agent",
      "events.jsonl",
    );
    const seen: string[] = [];
    const progress: unknown[] = [];
    const { record, result } = await runAgent(f.run.runId, f.policy, {
      prompt: "work",
      schema: HANDOFF_SCHEMA,
      home: f.home,
      onEvent: (event) => {
        seen.push(event.type);
        progress.push(event);
        expect(
          readFileSync(eventsPath, "utf8").trim().split("\n"),
        ).toHaveLength(seen.length);
      },
    });
    expect(result).toEqual(handoff);
    expect(record.sessionId).toBe(SESSION);
    expect(record.sessionId).not.toBe(f.run.runId);
    expect(record).toMatchObject({
      codexVersion: "9.9.9",
      requested: { model: "gpt-preferred", effort: "medium" },
      effective: { model: "gpt-effective", effort: "high" },
      exit: { status: 0, signal: null, timedOut: false },
      usage: { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 300 },
      failure: null,
    });
    expect(seen).toEqual([
      "thread.started",
      "turn.started",
      "item.completed",
      "turn.completed",
      "item.completed",
    ]);

    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.agent).toEqual(record);
    expect(run.lastCompletedStep).toBe("agent returned a result");
    expect(
      record.eventsFile.startsWith(join(f.home, "runs", f.run.runId)),
    ).toBe(true);
    const events = await readFile(record.eventsFile, "utf8");
    expect(events).toContain('"operation":"bun test"');
    expect(events).not.toContain("SECRET_");
    expect(events).not.toContain("Fixed it.");
    expect(
      events
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(JSON.parse(JSON.stringify(progress)));
    expect(JSON.stringify(progress)).not.toContain("SECRET_");
    expect(JSON.parse(await readFile(record.resultFile!, "utf8"))).toEqual(
      handoff,
    );
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  SLOW,
);

test("startup diagnostics handle silence, private paths and multibyte tails", () => {
  const clean = (text: string) =>
    sanitizeStartupDiagnostics(text, "/Users/example");
  expect(clean("")).toContain("no diagnostics");
  const log = clean(
    "警告\n".repeat(4000) +
      "Error: cannot load /Users/example/.codex/config.toml\n",
  );
  expect(Buffer.byteLength(log)).toBeLessThanOrEqual(16_384);
  expect(log).toContain("earlier stderr omitted");
  expect(log).toContain("Error: cannot load ~/.codex/config.toml");
  expect(log).not.toContain("\ufffd");
  expect(clean("-----BEGIN PRIVATE KEY-----\nPRIVATE_MATERIAL")).not.toContain(
    "PRIVATE_",
  );
});

test(
  "an unavailable diagnostic file cannot mask a Codex startup failure",
  async () => {
    const f = await fixture({
      exit: 1,
      stderr: "Error: failed to load config",
    });
    const directory = join(f.home, "runs", f.run.runId, "agent");
    const path = join(directory, "diagnostics.log");
    await Bun.write(path, "already exists", { createPath: true });
    expect(
      runAgent(f.run.runId, f.policy, {
        prompt: "work",
        schema: HANDOFF_SCHEMA,
        home: f.home,
      }),
    ).rejects.toThrow("Codex stopped with an error");
    expect(await readFile(path, "utf8")).toBe("already exists");
    const run = await loadRun(f.run.runId, { home: f.home });
    expect(run.agent?.exit.status).toBe(1);
    expect(run.agent?.diagnosticsFile).toBeUndefined();
  },
  SLOW,
);

test(
  "reports unusable results, quota exhaustion and failures with factory-written reasons",
  async () => {
    // Quota exhaustion stops the whole run, so it surfaces as a stop rather than an agent failure.
    const cases: [
      Record<string, unknown>,
      string,
      typeof AgentError | typeof RunStopped,
    ][] = [
      [
        { events: [started, completed, message("not json")] },
        "not valid JSON",
        AgentError,
      ],
      [
        { events: [started, completed] },
        "without a final response",
        AgentError,
      ],
      [
        {
          events: [
            started,
            {
              type: "turn.failed",
              error: {
                message: "You've hit your usage limit. Try again later.",
              },
            },
          ],
          exit: 1,
        },
        "usage limit reached",
        RunStopped,
      ],
      [
        {
          events: [started, { type: "error", message: "PRIVATE_DIAGNOSTIC" }],
          exit: 1,
        },
        "stopped with an error",
        AgentError,
      ],
    ];
    for (const [scenario, reason, kind] of cases) {
      const f = await fixture(scenario);
      const progress: unknown[] = [];
      const failure = await runAgent(f.run.runId, f.policy, {
        prompt: "work",
        schema: HANDOFF_SCHEMA,
        home: f.home,
        onEvent: (event) => progress.push(event),
      }).catch((error) => error);
      expect(failure).toBeInstanceOf(kind);
      expect(failure.message).toContain(reason);
      expect(failure.message).not.toContain("PRIVATE_DIAGNOSTIC");
      const run = await loadRun(f.run.runId, { home: f.home });
      expect(run.agent?.sessionId).toBe(SESSION);
      expect(
        existsSync(
          join(f.home, "runs", f.run.runId, "agent", "diagnostics.log"),
        ),
      ).toBe(false);
      expect(run.agent?.failure).toBe(failure.message);
      expect(JSON.stringify(progress)).not.toContain("PRIVATE_DIAGNOSTIC");
      expect(await readFile(run.agent!.eventsFile, "utf8")).not.toContain(
        "PRIVATE_DIAGNOSTIC",
      );
      expect(run.state).toBe("ready");
    }
  },
  SLOW,
);

test(
  "stops a session that outlives its deadline",
  async () => {
    const f = await fixture({ events: [started], sleep: 30_000 });
    const startedAt = Date.now();
    const failure = await runAgent(f.run.runId, f.policy, {
      prompt: "work",
      schema: HANDOFF_SCHEMA,
      home: f.home,
      timeoutMs: 500,
    }).catch((error) => error);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expect(failure).toBeInstanceOf(RunStopped);
    expect(failure.reason).toBe("deadline");
    expect(failure.message).toContain("deadline");
    expect(
      (await loadRun(f.run.runId, { home: f.home })).agent?.exit.timedOut,
    ).toBe(true);
  },
  SLOW,
);

test(
  "refuses incomplete, duplicate and malformed isolation results before exec",
  async () => {
    for (const scenario of [
      { omit: "network-direct" },
      { duplicate: "private-tmp-write" },
      { malformed: "environment-GH_TOKEN" },
    ]) {
      const f = await fixture(scenario);
      expect(
        runAgent(f.run.runId, f.policy, {
          prompt: "work",
          schema: HANDOFF_SCHEMA,
          home: f.home,
        }),
      ).rejects.toThrow("incomplete or invalid");
      expect((await f.calls()).map((call) => call.args[0])).not.toContain(
        "exec",
      );
    }
  },
  SLOW,
);

test(
  "loads historical agent records and validates recorded command counts",
  async () => {
    const f = await fixture({
      events: [started, completed, message(JSON.stringify(handoff))],
    });
    const { record } = await runAgent(f.run.runId, f.policy, {
      prompt: "work",
      schema: HANDOFF_SCHEMA,
      home: f.home,
    });
    const path = join(f.home, "runs", f.run.runId, "run.json");
    // JSON.stringify omits undefined, as in records written before command counting.
    for (const commands of [undefined, 0, 3]) {
      await writeFile(
        path,
        JSON.stringify({ ...f.run, agent: { ...record, commands } }),
      );
      const run = await loadRun(f.run.runId, { home: f.home });
      expect(run.agent?.sessionId).toBe(SESSION);
      expect(run.agent?.commands).toBe(commands);
    }
    for (const commands of [-1, 0.5, "1", null, Number.MAX_SAFE_INTEGER + 1]) {
      await writeFile(
        path,
        JSON.stringify({ ...f.run, agent: { ...record, commands } }),
      );
      expect(loadRun(f.run.runId, { home: f.home })).rejects.toThrow(
        "valid run record",
      );
    }
  },
  SLOW,
);

test(
  "rejects malformed agent records and artifact paths outside the run",
  async () => {
    const f = await fixture({
      events: [started, completed, message(JSON.stringify(handoff))],
    });
    const { record } = await runAgent(f.run.runId, f.policy, {
      prompt: "work",
      schema: HANDOFF_SCHEMA,
      home: f.home,
    });
    const path = join(f.home, "runs", f.run.runId, "run.json");
    for (const agent of [
      {},
      { ...record, requested: {} },
      { ...record, effective: "invalid" },
      { ...record, exit: { ...record.exit, status: "0" } },
      { ...record, usage: { ...record.usage, inputTokens: -1 } },
      { ...record, finishedAt: "invalid" },
      { ...record, eventsFile: "/outside" },
      { ...record, resultFile: "/outside" },
    ]) {
      await writeFile(path, JSON.stringify({ ...f.run, agent }));
      expect(loadRun(f.run.runId, { home: f.home })).rejects.toThrow(
        "valid run record",
      );
    }
  },
  SLOW,
);

async function requestCorrection(f: Awaited<ReturnType<typeof fixture>>) {
  const directory = join(f.home, "runs", f.run.runId, "agent", "correction");
  const run = await loadRun(f.run.runId, { home: f.home });
  const commit = f.run.base.commit;
  await saveRun(
    f.home,
    {
      ...run,
      correction: {
        sessionId: SESSION,
        rejected: { candidate: commit, attempt: 1 },
        requestedAt: new Date().toISOString(),
        feedbackFile: join(directory, "feedback.md"),
        agent: null,
      },
    },
    () => new Date(),
  );
  return { directory, run };
}

test(
  "a correction reuses the effective model and effort when neither was configured",
  async () => {
    const events = [started, completed, message(JSON.stringify(handoff))];
    const f = await fixture({ events, resume: { events } });
    await writeFile(join(f.codexHome, "config.toml"), "");
    const options = { schema: HANDOFF_SCHEMA, home: f.home };
    await runAgent(f.run.runId, f.policy, { ...options, prompt: "work" });
    const { run } = await requestCorrection(f);
    expect(run.agent?.requested).toEqual({ model: null, effort: null });
    const defaults = { model: "gpt-effective", effort: "high" };
    expect(run.agent?.effective).toEqual(defaults);

    await runAgent(f.run.runId, f.policy, {
      ...options,
      prompt: "correct it",
      resume: SESSION,
    });
    const updated = await loadRun(f.run.runId, { home: f.home });
    expect(updated.correction?.agent?.requested).toEqual(defaults);
    const args = (await f.calls()).find((call) =>
      call.args.includes("resume"),
    )!.args;
    expect(args[args.indexOf("-m") + 1]).toBe(defaults.model);
    expect(args).toContain('model_reasoning_effort="high"');
  },
  SLOW,
);

test(
  "resumes only the run's recorded session, and only for a pending correction",
  async () => {
    const f = await fixture({
      events: [started, completed, message(JSON.stringify(handoff))],
      resume: {
        events: [started, completed, message(JSON.stringify(handoff))],
      },
    });
    const options = {
      prompt: "correct it",
      schema: HANDOFF_SCHEMA,
      home: f.home,
    };
    // Nothing to resume before the first session, nor without a recorded correction request.
    expect(
      runAgent(f.run.runId, f.policy, { ...options, resume: SESSION }),
    ).rejects.toThrow("no pending correction");
    // With no effort configured, Codex reports the default it used.
    await writeFile(
      join(f.codexHome, "config.toml"),
      'model = "gpt-preferred"',
    );
    await runAgent(f.run.runId, f.policy, {
      prompt: "work",
      schema: HANDOFF_SCHEMA,
      home: f.home,
    });
    expect(
      runAgent(f.run.runId, f.policy, { ...options, resume: SESSION }),
    ).rejects.toThrow("no pending correction");
    expect(
      (await f.calls()).filter((call) => call.args[0] === "exec"),
    ).toHaveLength(1);

    const { directory, run } = await requestCorrection(f);
    // Another session ID, even a valid UUID, is refused.
    expect(
      runAgent(f.run.runId, f.policy, {
        ...options,
        resume: "0190f2a4-9999-7222-8333-944455556666",
      }),
    ).rejects.toThrow("no pending correction");

    // Resuming must not reread configuration, even if it is now invalid.
    await writeFile(join(f.codexHome, "config.toml"), "not toml [");
    const { record } = await runAgent(f.run.runId, f.policy, {
      ...options,
      resume: SESSION,
      preferences: { model: "ignored-model", effort: "low" },
    });
    expect(record.eventsFile).toBe(join(directory, "events.jsonl"));
    const updated = await loadRun(f.run.runId, { home: f.home });
    expect(updated.correction?.agent).toEqual(record);
    expect(updated.agent?.eventsFile).toBe(
      join(f.home, "runs", f.run.runId, "agent", "events.jsonl"),
    );
    expect(updated.lastCompletedStep).toBe("agent returned a correction");
    const execs = (await f.calls()).filter((call) => call.args[0] === "exec");
    expect(execs.at(-1)!.args.slice(-3)).toEqual(["resume", SESSION, "-"]);
    expect(execs.at(-1)!.stdin).toBe("correct it");
    expect(run.agent?.requested.effort).toBeNull();
    expect(record.requested).toEqual({
      model: "gpt-preferred",
      effort: "high",
    });
    expect(execs.at(-1)!.args).toContain("gpt-preferred");
    expect(execs.at(-1)!.args).toContain('model_reasoning_effort="high"');
    expect(execs.at(-1)!.args).not.toContain("ignored-model");
    // The one correction has run, so it cannot run again.
    expect(
      runAgent(f.run.runId, f.policy, { ...options, resume: SESSION }),
    ).rejects.toThrow("no pending correction");

    // A record whose correction names another session, or keeps its files elsewhere, is invalid.
    const otherSession = "0190f2a4-9999-7222-8333-944455556666";
    for (const correction of [
      { ...updated.correction!, sessionId: otherSession },
      { ...updated.correction!, feedbackFile: join(f.home, "feedback.md") },
      { ...updated.correction!, agent: { ...record, sessionId: otherSession } },
      { ...updated.correction!, agent: { ...record, sessionId: null } },
    ]) {
      await saveRun(f.home, { ...updated, correction }, () => new Date());
      expect(loadRun(f.run.runId, { home: f.home })).rejects.toThrow(
        "Cannot read a valid run record",
      );
    }
  },
  SLOW,
);
