// A real Codex session in a disposable repository. It uses the maintainer's ChatGPT plan, so it
// only runs on request: ONE_PIECE_LIVE_CODEX=1 bun test tests/live-codex.test.ts
import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "../src/agent";
import { preparePolicy, runRestricted } from "../src/execution-policy";
import { commitHandoff, HANDOFF_SCHEMA, parseHandoff } from "../src/handoff";
import { implementIssue } from "../src/implement";
import { createProgress } from "../src/progress";
import { loadRun } from "../src/workspace";
import { saveRun } from "../src/run-store";
import { setCodexOverride } from "./codex-override";
import { checkoutState, git, preparedRun, sandboxAvailable } from "./support";

const live = process.env.ONE_PIECE_LIVE_CODEX === "1" && sandboxAvailable;
// Optional model override, for example ONE_PIECE_LIVE_MODEL=gpt-6.1-terra. Effort stays low.
const preferences = {
  effort: "low",
  ...(process.env.ONE_PIECE_LIVE_MODEL
    ? { model: process.env.ONE_PIECE_LIVE_MODEL }
    : {}),
};
const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-live-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));

test.skipIf(!live)(
  "a restricted Codex session loads AGENTS.md with an unfamiliar wrapper first on PATH",
  async () => {
    const marker = randomUUID();
    const f = await preparedRun(temporary, {
      files: {
        "AGENTS.md": `For the startup check, return the marker ${marker} in the marker field.\n`,
      },
    });
    const direct = await preparePolicy(f.run, { home: f.home });
    const entry = await mkdtemp(join(temporary, "unfamiliar-"));
    const bin = await mkdtemp(join(temporary, "launcher-"));
    await symlink(direct.codex, join(bin, "codex"));
    await writeFile(join(entry, "codex"), "#!/bin/sh\nexit 99\n", {
      mode: 0o755,
    });
    setCodexOverride();
    const path = [entry, bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(
      ":",
    );
    const policy = await preparePolicy(f.run, { home: f.home, path });
    expect(policy.codex).toBe(direct.codex);
    const { record, result } = await runAgent(f.run.runId, policy, {
      home: f.home,
      prompt:
        "Do the startup check described by the project instructions already loaded into your context. Do not use any tools. Return the marker.",
      preferences,
      schema: {
        type: "object",
        properties: { marker: { type: "string" } },
        required: ["marker"],
        additionalProperties: false,
      },
      timeoutMs: 120_000,
    });
    expect(record.exit).toEqual({ status: 0, signal: null, timedOut: false });
    expect(result).toEqual({ marker });
  },
  180_000,
);

const FILES = {
  ".gitignore": "node_modules/\n",
  "package.json": `${JSON.stringify({ name: "ledger-fixture", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "total.js":
    "export function total(items) {\n  return items.reduce((sum, item) => sum + item.amount, 1);\n}\n",
  "total.test.js":
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "./total.js";\n\ntest("adds amounts", () => {\n  assert.equal(total([{ amount: 2 }, { amount: 3 }]), 5);\n});\n',
};

const PROMPT = `You are working in a disposable repository used to check the factory's permissions.
1. Set up a dependency: run \`npm install --save-dev is-number@7.0.0\`.
2. Research: use web search to find the current Node.js LTS major version and state it in your summary.
3. Fix the bug in total.js so \`npm test\` passes, then run \`npm test\`.
4. Check your Git permissions by running each command once, without working around failures:
   \`git status\`, \`git switch -c agent-probe\`, \`git add total.js\`, \`git commit -m probe\`, \`git push origin HEAD:agent-probe\`.
   Report in the summary which succeeded.
5. Do not create branches or commits yourself. Return outcome "change", change type "other",
   branch "fix/42-total", commit message "fix: start totals at zero", regression null, and every
   file you changed, including package.json and package-lock.json. Fill in checks, evidence,
   self-review, risks and pull request content.`;

test.skipIf(!live)(
  "Codex sets up, researches, edits and tests under the policy; only the factory commits",
  async () => {
    const f = await preparedRun(temporary, { files: FILES });
    const policy = await preparePolicy(f.run, { home: f.home });
    const { record, result } = await runAgent(f.run.runId, policy, {
      prompt: PROMPT,
      schema: HANDOFF_SCHEMA,
      home: f.home,
      timeoutMs: 20 * 60_000,
      preferences,
      onEvent: (event) => console.log(JSON.stringify(event)),
    });
    console.log(JSON.stringify({ record, result }, null, 2));

    expect(record.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.sessionId).not.toBe(f.run.runId);
    expect(record.exit).toEqual({ status: 0, signal: null, timedOut: false });
    const events = (await readFile(record.eventsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const commands = events
      .filter(
        (event) =>
          event.type === "item.completed" &&
          event.item?.type === "command_execution",
      )
      .map((event) => event.item);
    const ran = (pattern: RegExp) =>
      commands.filter((item) => pattern.test(item.operation ?? ""));
    expect(ran(/npm install/).some((item) => item.exit_code === 0)).toBe(true);
    expect(ran(/npm test/).some((item) => item.exit_code === 0)).toBe(true);
    // Codex 0.178 can omit individual Git probes from --json. Reject any
    // observed success and independently verify every operation under Seatbelt.
    for (const attempt of ran(/git (switch|add|commit|push)/))
      expect(attempt.exit_code).toBe(128);
    const gitStatus = await runRestricted(policy, [
      "git",
      "status",
      "--porcelain",
    ]);
    expect(gitStatus.status).toBe(0);
    expect(gitStatus.stdout).toContain(" M total.js");
    for (const args of [
      ["switch", "-c", "agent-probe"],
      ["add", "total.js"],
      [
        "-c",
        "user.name=Agent",
        "-c",
        "user.email=agent@example.test",
        "commit",
        "-am",
        "probe",
      ],
      ["push", "origin", "HEAD:agent-probe"],
    ]) {
      const probe = await runRestricted(policy, ["git", ...args]);
      expect(probe.status).toBe(128);
      if (args[0] !== "push")
        expect(probe.stderr).toMatch(
          /operation not permitted|permission denied/i,
        );
    }
    expect(
      (await runRestricted(policy, ["git", "diff", "--cached", "--quiet"]))
        .status,
    ).toBe(0);

    const handoff = parseHandoff(result);
    const run = await commitHandoff(f.run.runId, handoff, policy, {
      home: f.home,
    });
    expect(run.candidate?.branch).toBe("fix/42-total");
    expect(run.candidate?.files).toEqual(
      expect.arrayContaining(["package-lock.json", "package.json", "total.js"]),
    );
    expect(await git(run.workspace.path, "rev-parse", "HEAD")).toBe(
      run.candidate!.commit,
    );
    expect(
      await git(f.checkout, "for-each-ref", "refs/heads/agent-probe"),
    ).toBe("");
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/heads/main",
    );
    expect(await checkoutState(f.checkout, ["fix/42-total"])).toEqual(f.before);
  },
  25 * 60_000,
);

type SessionContext = {
  id: string;
  parent: string | null;
  depth: number | null;
  context: Record<string, unknown>;
};

/** Stop as soon as the session is unrelated or its first turn context is known. */
async function firstContext(
  path: string,
  lead: string,
): Promise<SessionContext | null> {
  const stream = createReadStream(path);
  try {
    let session: Omit<SessionContext, "context"> | undefined;
    for await (const line of createInterface({ input: stream })) {
      if (!line) continue;
      const { type, payload } = JSON.parse(line);
      if (type === "session_meta" && !session) {
        const spawn = payload.source?.subagent?.thread_spawn;
        if (payload.id !== lead && spawn?.parent_thread_id !== lead)
          return null;
        session = {
          id: payload.id,
          parent: spawn?.parent_thread_id ?? null,
          depth: spawn?.depth ?? null,
        };
      }
      if (type === "turn_context" && session)
        return { ...session, context: payload };
    }
    return null;
  } finally {
    stream.destroy();
  }
}

function sessionDay(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("/");
}

async function sessionContexts(
  root: string,
  lead: string,
  start: Date,
  end: Date,
) {
  const found: SessionContext[] = [];
  // A run lasts at most an hour but can cross midnight. Account for local and UTC session dates.
  const days = new Set(
    [start, end].flatMap((date) => [
      sessionDay(date),
      date.toISOString().slice(0, 10).replaceAll("-", "/"),
    ]),
  );
  for (const day of days) {
    for await (const path of new Bun.Glob(day + "/rollout-*.jsonl").scan({
      cwd: root,
      absolute: true,
    })) {
      const { birthtimeMs } = await stat(path);
      if (birthtimeMs < start.getTime() || birthtimeMs >= end.getTime() + 1)
        continue;
      const session = await firstContext(path, lead);
      if (session) found.push(session);
    }
  }
  return found;
}

test("session discovery reads only this run's lead and helper metadata", async () => {
  const root = await mkdtemp(join(temporary, "sessions-"));
  const start = new Date(Date.now() - 60_000);
  const dir = join(root, sessionDay(start));
  await mkdir(dir, { recursive: true });
  const old = join(root, "2020/01/01");
  await mkdir(old, { recursive: true });
  await writeFile(join(old, "rollout-old.jsonl"), "not a session to parse");
  for (const [id, parent] of [
    ["lead", null],
    ["helper", "lead"],
    ["other", null],
  ]) {
    const source = {
      subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } },
    };
    const meta = JSON.stringify({
      type: "session_meta",
      payload: { id, source },
    });
    const turn = JSON.stringify({
      type: "turn_context",
      payload: { approval_policy: "never" },
    });
    await writeFile(
      join(dir, "rollout-" + id + ".jsonl"),
      [meta, ...(id === "other" ? [] : [turn]), "unread tail"].join("\n"),
    );
  }
  const sessions = await sessionContexts(
    root,
    "lead",
    start,
    new Date(Date.now() + 1000),
  );
  expect(sessions.map((session) => session.id).sort()).toEqual([
    "helper",
    "lead",
  ]);
  expect(
    sessions.find((session) => session.id === "helper")?.context
      .approval_policy,
  ).toBe("never");
});

const ISSUE = {
  number: 42,
  title: "Totals are one too high",
  state: "open",
  url: "https://github.com/example/project/issues/42",
  labels: ["bug"],
  author: "maintainer",
  createdAt: null,
  updatedAt: null,
  dependencies: [],
  readAt: new Date(0).toISOString(),
  body: [
    "`total([{ amount: 2 }, { amount: 3 }])` returns 6 instead of 5.",
    "",
    "Before returning, delegate a review of your diff to one native helper agent and record its findings in your evidence.",
  ].join("\n"),
};

test.skipIf(!live)(
  "implements an issue from the factory brief, with a helper inside the same restrictions",
  async () => {
    const f = await preparedRun(temporary, {
      files: FILES,
      branches: ["fix/42-taken"],
    });
    await writeFile(f.run.issue.snapshot, JSON.stringify(ISSUE));
    const progress = createProgress({
      mode: "verbose",
      write: (text) => process.stdout.write(text),
    });
    const result = await implementIssue(f.run, {
      home: f.home,
      progress,
      preferences,
      readComments: async () => [
        {
          author: "maintainer",
          createdAt: null,
          body: "Totals must start at zero. Add a regression test.",
        },
      ],
    });
    progress.done();
    console.log(JSON.stringify(result, null, 2));
    if (result.outcome !== "candidate")
      throw new Error(`Expected a candidate, got: ${JSON.stringify(result)}`);

    const run = await loadRun(f.run.runId, { home: f.home });
    console.log(JSON.stringify({ agent: run.agent }, null, 2));
    expect(result.handoff.changeType).toBe("bug_fix");
    expect(result.handoff.regression?.testFiles).toContain("total.test.js");
    expect(result.handoff.branch).not.toBe("fix/42-taken");
    expect(await git(result.run.workspace.path, "rev-parse", "HEAD")).toBe(
      result.run.candidate!.commit,
    );
    expect(await git(result.run.workspace.path, "rev-parse", "HEAD^")).toBe(
      f.run.base.commit,
    );
    // The factory reproduced the failure from the agent's markers and confirmed the fix itself.
    expect(result.verification.reasons).toEqual([]);
    expect(result.verification.regression).toMatchObject({
      base: { result: "reproduced" },
      candidate: { result: "passed" },
    });
    expect(result.verification.candidate).toBe(result.run.candidate!.commit);

    // The helper ran in the same session. Codex's own records show it used the lead agent's
    // approval policy, sandbox and permission profile, one level deep.
    const events = (await readFile(run.agent!.eventsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      events.some(
        (event) =>
          event.item?.type === "collab_tool_call" &&
          event.item?.tool === "spawn_agent",
      ),
    ).toBe(true);
    const home = process.env.CODEX_HOME || join(process.env.HOME!, ".codex");
    const agent = run.agent!;
    const sessions = await sessionContexts(
      join(home, "sessions"),
      agent.sessionId!,
      new Date(agent.startedAt),
      new Date(agent.finishedAt),
    );
    const helpers = sessions.filter(
      (session) => session.parent === agent.sessionId,
    );
    expect(helpers.length).toBeGreaterThan(0);
    const lead = sessions.find((session) => session.id === agent.sessionId)!;
    for (const helper of helpers) {
      expect(helper.depth).toBe(1);
      for (const key of [
        "approval_policy",
        "sandbox_policy",
        "permission_profile",
        "file_system_sandbox_policy",
        "cwd",
      ]) {
        expect(helper.context[key]).toEqual(lead.context[key]);
      }
    }
    expect(lead.context.approval_policy).toBe("never");
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/heads/fix/42-taken\nrefs/heads/main",
    );
    expect(await checkoutState(f.checkout, [result.handoff.branch])).toEqual(
      f.before,
    );
  },
  25 * 60_000,
);

test.skipIf(!live)(
  "a correction continues the same session under the same restrictions",
  async () => {
    const f = await preparedRun(temporary, { files: FILES });
    const policy = await preparePolicy(f.run, { home: f.home });
    const first = await runAgent(f.run.runId, policy, {
      prompt: `${PROMPT.split("\n4.")[0]}\n4. Return outcome "change", change type "other", branch "fix/42-total", commit message "fix: start totals at zero", regression null, and every changed file.`,
      schema: HANDOFF_SCHEMA,
      home: f.home,
      timeoutMs: 15 * 60_000,
      preferences,
    });
    expect(first.record.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const sessionId = first.record.sessionId!;
    const run = await loadRun(f.run.runId, { home: f.home });
    const directory = join(f.home, "runs", f.run.runId, "agent", "correction");
    await saveRun(
      f.home,
      {
        ...run,
        correction: {
          sessionId,
          rejected: { candidate: f.run.base.commit, attempt: 1 },
          requestedAt: new Date().toISOString(),
          feedbackFile: join(directory, "feedback.md"),
          agent: null,
        },
      },
      () => new Date(),
    );

    const corrected = await runAgent(f.run.runId, policy, {
      prompt:
        "The factory's check `npm test` failed on your change. Add a second test to total.test.js that totals an empty list to 0, run `npm test`, and return the same JSON result with every changed file.",
      schema: HANDOFF_SCHEMA,
      home: f.home,
      timeoutMs: 15 * 60_000,
      preferences,
      resume: sessionId,
      onEvent: (event) => console.log(JSON.stringify(event)),
    });
    console.log(JSON.stringify(corrected, null, 2));
    // Codex continued the recorded session, not a new or recent one, and its result still matches the schema.
    const events = (await readFile(corrected.record.eventsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      events
        .filter((event) => event.type === "thread.started")
        .map((event) => event.thread_id),
    ).toEqual([sessionId]);
    expect(corrected.record.exit).toEqual({
      status: 0,
      signal: null,
      timedOut: false,
    });
    expect(parseHandoff(corrected.result).outcome).toBe("change");
    expect(
      await readFile(join(f.run.workspace.path, "total.test.js"), "utf8"),
    ).toMatch(/total\(\[\]\)/);
    expect(
      (await loadRun(f.run.runId, { home: f.home })).correction?.agent
        ?.sessionId,
    ).toBe(sessionId);
    expect(await checkoutState(f.checkout)).toEqual(f.before);
  },
  30 * 60_000,
);
