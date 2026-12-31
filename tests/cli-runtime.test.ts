// `one-piece run` end to end on the runtime that runs these tests, Bun or Node, with a scripted
// Codex and GitHub CLI. Bun is never on the CLI's PATH unless a test puts a stand-in there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AgentError,
  effectiveSettings,
  readPreferences,
} from "../src/agent.ts";
import { loadRun } from "../src/run-store.ts";
import {
  change,
  completed,
  correction,
  EDITS,
  FILES,
  firstTurn,
  message,
  question,
  inspected,
  resumed,
  started,
  work,
} from "./implementation-fixtures.ts";
import {
  checkoutFixture,
  checkoutState,
  fakeGitHub,
  git,
  installFakeCodex,
  RUNTIME_FLAGS,
  SESSION,
  UNRELATED_RECORDS,
  url,
} from "./support.ts";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-cli-runtime-")),
);
after(() => rm(temporary, { recursive: true, force: true }));
const SLOW = { timeout: 120_000 };
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const cli = fileURLToPath(
  new URL(`../src/cli${extname(import.meta.url)}`, import.meta.url),
);

async function execute(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) {
  const child = spawn(process.execPath, [...RUNTIME_FLAGS, ...args], {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
  const [status] = (await once(child, "close")) as [number | null];
  return { status, stdout, stderr };
}

type Options = {
  args?: string[];
  files?: Record<string, string>;
  firstDraft?: "lose" | "reject";
  /** Replaces the user's config.toml, or removes it when null. */
  config?: string | null;
  /** Another directory on the CLI's PATH. */
  path?: string;
};

/** Submits issue 42 from a dirty checkout and reads back everything the run left. */
async function submit(
  scenario: Record<string, unknown>,
  options: Options = {},
) {
  const f = await checkoutFixture(temporary, {
    files: { ...FILES, ...options.files },
  });
  const codex = await installFakeCodex(f.root, scenario);
  const config = join(codex.codexHome, "config.toml");
  if (options.config === null) await rm(config);
  else if (options.config !== undefined)
    await writeFile(config, options.config);
  const github = join(f.root, "gh-bin");
  await fakeGitHub(
    github,
    options.firstDraft ? { firstDraft: options.firstDraft } : {},
  );
  const before = await checkoutState(f.checkout);
  const script = `import(${JSON.stringify(cli)}).then(async ({ main }) => {
    process.exitCode = await main(${JSON.stringify(["run", "42", ...(options.args ?? [])])}, { codex: ${JSON.stringify(codex.codex)} });
  })`;
  const result = await execute(["-e", script], {
    cwd: f.checkout,
    env: {
      ...process.env,
      PATH: [codex.bin, github, options.path, SYSTEM_PATH]
        .filter(Boolean)
        .join(":"),
      ONE_PIECE_HOME: f.home,
      CODEX_HOME: codex.codexHome,
      OPENAI_API_KEY: "PRIVATE_KEY",
    },
  });
  // The maintainer's checkout is never touched, whatever happened.
  assert.deepEqual(
    await checkoutState(f.checkout, ["fix/42-zero-total"]),
    before,
  );
  const calls = await codex.calls();
  const read = async (file: string) =>
    readFile(join(github, file), "utf8").catch(() => "");
  const [id] = await readdir(join(f.home, "runs"));
  return {
    ...f,
    ...result,
    calls,
    execs: calls.filter((call) => call.args[0] === "exec"),
    run: await loadRun(id!, { home: f.home }),
    pulls: JSON.parse((await read("pulls.json")) || "[]") as {
      draft: boolean;
      title: string;
      body: string;
      head: { ref: string; sha: string };
      base: { ref: string };
    }[],
    draftRequests: (await read("drafts.log")).split("\n").length - 1,
    github: (await read("calls.jsonl"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; at: number }),
  };
}

const success = {
  edits: EDITS,
  events: [...work, completed, message(change)],
};
const asked = { events: [started, inspected, completed, message(question)] };

function includes(text: string, part: string) {
  assert.ok(
    text.includes(part),
    `Expected ${JSON.stringify(part)} in:\n${text}`,
  );
}
function excludes(text: string, part: string) {
  assert.ok(!text.includes(part), `Unexpected ${JSON.stringify(part)}`);
}

/** The commit the CLI reports as its verified candidate. */
function candidate(stdout: string) {
  const match =
    /^Candidate: ([0-9a-f]{40}) on branch fix\/42-zero-total \(committed locally by the factory\)$/m.exec(
      stdout,
    );
  assert.ok(match, `No candidate in:\n${stdout}`);
  return match[1]!;
}

void test(
  "the CLI entry point reads its arguments from any directory and through a symlink",
  SLOW,
  async () => {
    const link = join(temporary, `linked-cli${extname(cli)}`);
    await symlink(cli, link);
    const options = {
      cwd: temporary,
      env: { ...process.env, PATH: SYSTEM_PATH },
    };
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    for (const entry of [cli, link]) {
      assert.deepEqual(await execute([entry, "--version"], options), {
        status: 0,
        stdout: `${manifest.version}\n`,
        stderr: "",
      });
      const invalid = await execute([entry, "run", "42", "--model="], options);
      assert.equal(invalid.status, 2);
      includes(invalid.stderr, "Option '--model' requires a value.");
    }
    const outside = await execute([cli, "run", "42"], options);
    assert.equal(outside.status, 1);
    includes(outside.stderr, "Git checkout");
    const missing = await execute([cli, "run", "42"], {
      ...options,
      env: { ...process.env, PATH: temporary },
    });
    assert.equal(missing.status, 1);
    includes(missing.stderr, "Required executable is missing.");
  },
);

void test(
  "a normal turn publishes one draft with overridden settings, a private environment and sanitized events",
  SLOW,
  async () => {
    const r = await submit(success, {
      args: ["--effort", "low", "--verbose"],
      files: {
        "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
      },
    });
    assert.equal(r.status, 0, r.stderr);
    const commit = candidate(r.stdout);
    for (const text of [
      "Files (2): tests/zero.sh, total.sh",
      "Change type: bug fix",
      "  - [repository] sh check.sh\n    full test suite",
      "Regression test: tests/zero.sh",
      "Shows the defect: Expected 5, received 6",
      "Expected failure on the base:\n    Expected 5, received 6",
      `Independent verification (run by the factory) of ${commit} against base `,
      "    Original code with the test changes: reproduced (exit 1)",
      "    Candidate: passed (exit 0)",
      "  Passed [repository] sh check.sh: exit 0",
      "  Result: verified. Only this exact commit is eligible for publication.",
      "risks above",
      "Agent's report (its own account, separate from the factory's verification):",
      "  Evidence (as the agent reports it):",
      "  Commands the factory observed during this attempt: 1",
      "  - Callers relying on the old offset change behavior.",
      "Suggested pull request: fix: start totals at zero",
      `Draft pull request: ${url}/pull/1\n`,
      `  Commit ${commit} on branch fix/42-zero-total\n`,
      "  Base: main at ",
      "  Local verification: verified by the factory: the regression test failed as expected on the original code and passed on the candidate; 1 of 1 check passed\n",
      "  Linked to the issue: yes\n",
      "  CI: pending (1 of 1 still running). The factory does not wait for CI.\n",
      "  Footer: names the factory and the run ID\n",
      "  Elapsed: ",
      "  Cleanup: removed ",
      "The factory never merges.",
    ])
      includes(r.stdout, text);
    // Exactly one draft, for the exact verified commit, which is what the remote branch holds.
    assert.equal(r.pulls.length, 1);
    const [pull] = r.pulls;
    assert.equal(pull!.draft, true);
    assert.equal(pull!.title, "fix: start totals at zero");
    assert.equal(pull!.head.ref, "fix/42-zero-total");
    assert.equal(pull!.head.sha, commit);
    assert.equal(pull!.base.ref, "main");
    includes(pull!.body, "Closes #42");
    includes(pull!.body, "<sub>Opened by One Piece Factory");
    assert.equal(
      await git(r.remote, "rev-parse", "refs/heads/fix/42-zero-total"),
      commit,
    );
    // The model comes from config.toml, and the flag wins over its effort.
    assert.deepEqual(r.run.agent?.requested, {
      model: "gpt-preferred",
      effort: "low",
    });
    assert.deepEqual(r.run.agent?.effective, {
      model: "gpt-effective",
      effort: "high",
    });
    assert.equal(r.execs.length, 1);
    const { args, env, stdin } = r.execs[0]!;
    includes(stdin, "Choose initial value");
    includes(stdin, "Use zero as the initial value.");
    assert.equal(args[args.indexOf("-m") + 1], "gpt-preferred");
    assert.ok(args.includes('model_reasoning_effort="low"'));
    assert.notEqual(env.HOME, process.env.HOME);
    includes(env.HOME!, r.home);
    excludes(JSON.stringify(r.calls.map((call) => call.env)), "PRIVATE_KEY");
    // A project that does not use Bun reaches the isolation probes and gets no Bun probe.
    const sandboxed = r.calls
      .filter((call) => call.args[0] === "sandbox")
      .map((call) => call.args.join("\n"));
    assert.ok(sandboxed.some((command) => command.includes("can_write()")));
    assert.ok(!sandboxed.some((command) => command.includes("bun-available")));
    const events = await readFile(r.run.agent!.eventsFile, "utf8");
    includes(events, '"operation":"bun test"');
    excludes(events + r.stdout + r.stderr, "PRIVATE_");
  },
);

void test(
  "a correction resumes the recorded session with the original settings and reports both verifications",
  SLOW,
  async () => {
    const corrected = {
      ...correction,
      pull_request: { ...change.pull_request, title: "fix: corrected total" },
    };
    const r = await submit(
      { ...firstTurn, resume: resumed(corrected) },
      { args: ["--model=run-model"] },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.execs.length, 2);
    const [first, second] = r.execs.map((call) => call.args);
    assert.ok(!first!.includes("resume"));
    assert.deepEqual(second!.slice(second!.indexOf("resume")), [
      "resume",
      SESSION,
      "-",
    ]);
    assert.equal(second![second!.indexOf("-m") + 1], "run-model");
    assert.equal(r.run.correction?.agent?.sessionId, SESSION);

    const commit = candidate(r.stdout);
    // The first attempt ran one command. The correction claimed evidence but ran none.
    includes(r.stdout, "passes after removing the offset");
    includes(
      r.stdout,
      "  Commands the factory observed during this attempt: 0",
    );
    const before = r.stdout.indexOf(
      "First verification, before the correction (run by the factory) of ",
    );
    const after = r.stdout.indexOf(
      `Verification of the corrected candidate (run by the factory) of ${commit} against base `,
    );
    assert.ok(before > -1 && after > before);
    includes(r.stdout.slice(before, after), "  Result: rejected.");
    includes(
      r.stdout.slice(after),
      "  Result: verified. Only this exact commit is eligible for publication.",
    );
    includes(
      r.stdout,
      `Correction: the rejection went back to Codex session ${SESSION}; the factory committed its edits as ${commit}`,
    );
    assert.equal(r.pulls.length, 1);
    assert.equal(r.pulls[0]!.title, "fix: corrected total");
    assert.equal(r.pulls[0]!.head.sha, commit);

    // Captured output gets plain progress lines without terminal control sequences.
    assert.match(r.stderr, /^\[00:0\d\] Checking issue eligibility$/m);
    for (const step of [
      "Codex session started",
      "bun test exited with status 1",
      "Pushing the verified commit to fix/42-zero-total",
      `Draft pull request ready: ${url}/pull/1`,
    ])
      includes(r.stderr, `] ${step}\n`);
    for (const text of ["\r", "\x1b", "PRIVATE_"]) excludes(r.stderr, text);
  },
);

void test(
  "a correction without configured settings reuses those of its own session record",
  SLOW,
  async () => {
    const r = await submit(
      { ...firstTurn, resume: resumed(correction) },
      { config: null },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.execs.length, 2);
    const [first, second] = r.execs.map((call) => call.args);
    assert.ok(!first!.includes("-m"));
    assert.equal(second![second!.indexOf("-m") + 1], "gpt-effective");
    assert.ok(second!.includes('model_reasoning_effort="high"'));
  },
);

void test(
  "a failure before the session starts keeps private, bounded and sanitized diagnostics",
  SLOW,
  async () => {
    const r = await submit(
      {
        exit: 1,
        stderr: [
          "Authorization: Bearer " + "PRIVATE_".repeat(3000),
          "OPENAI_API_KEY=PRIVATE_KEY",
          '  "access_token": "PRIVATE_TOKEN",',
          "Cookie: session=PRIVATE_COOKIE",
          "https://user:PRIVATE_PASSWORD@example.org/?key=PRIVATE_QUERY",
          "sk-proj-PRIVATE_CREDENTIAL",
          "-----BEGIN PRIVATE KEY-----",
          "PRIVATE_MATERIAL",
          "-----END PRIVATE KEY-----",
          "\x1b[31mError: Failed to initialize network proxy\x1b[0m",
          "Caused by: Address already in use (os error 48)",
        ].join("\n"),
      },
      { args: ["--verbose"] },
    );
    assert.equal(r.status, 1);
    includes(r.stderr, "Codex stopped with an error");
    const agent = r.run.agent!;
    const file = join(r.home, "runs", r.run.runId, "agent", "diagnostics.log");
    assert.equal(agent.diagnosticsFile, file);
    assert.equal(agent.sessionId, null);
    assert.equal(agent.exit.status, 1);
    includes(r.stderr, `Diagnostics: ${file}\n`);
    const log = await readFile(file, "utf8");
    includes(log, "Failed to initialize network proxy");
    includes(log, "Address already in use (os error 48)");
    excludes(log, "\x1b");
    excludes(log, "PRIVATE_");
    assert.ok(Buffer.byteLength(log) <= 16_384);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const visible = r.stdout + r.stderr + JSON.stringify(r.run);
    excludes(visible, "PRIVATE_");
    excludes(visible, "Failed to initialize network proxy");
    assert.equal(await readFile(agent.eventsFile, "utf8"), "");
    assert.equal(r.draftRequests, 0);
  },
);

void test(
  "exhausted quota stops the session at once and nothing retries",
  SLOW,
  async () => {
    const limit = {
      type: "error",
      message: "You've hit your usage limit. PRIVATE_DIAGNOSTIC",
    };
    const r = await submit({ hang: true, events: [started, limit] });
    assert.equal(r.status, 1);
    includes(r.stderr, "] Codex usage limit reached: stopping every process");
    assert.equal(r.run.state, "failed");
    assert.equal(
      r.run.state === "failed" ? r.run.failure.stoppedBy : null,
      "quota",
    );
    assert.equal(r.run.agent?.exit.signal, "SIGKILL");
    assert.equal(r.execs.length, 1);
    excludes(r.stdout + r.stderr, "PRIVATE_");
  },
);

void test(
  "a lost response is reconciled with the draft GitHub already created",
  SLOW,
  async () => {
    const r = await submit(success, { firstDraft: "lose" });
    assert.equal(r.status, 0, r.stderr);
    includes(r.stdout, "found the existing draft for this commit");
    assert.equal(r.draftRequests, 1);
    assert.equal(r.pulls.length, 1);
  },
);

void test(
  "a refused draft is retried once, after looking for it with a pause between looks",
  SLOW,
  async () => {
    const r = await submit(success, { firstDraft: "reject" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.draftRequests, 2);
    assert.equal(r.pulls.length, 1);
    const requests = r.github.flatMap((call, index) =>
      call.args.includes("--input") ? [index] : [],
    );
    const looks = r.github.slice(requests[0]! + 1, requests[1]);
    assert.equal(looks.length, 3);
    for (const look of looks)
      assert.ok(look.args.some((arg) => arg.includes("/pulls?")));
    // Each pause is 2 seconds. Allow for the time each call takes to start.
    for (const [index, look] of looks.slice(1).entries())
      assert.ok(look.at - looks[index]!.at > 1_500);
  },
);

void test(
  "missing settings use Codex's defaults and malformed ones stop before the session",
  SLOW,
  async () => {
    const missing = await submit(asked, { config: null });
    assert.deepEqual(missing.run.agent?.requested, {
      model: null,
      effort: null,
    });
    assert.ok(!missing.execs[0]!.args.includes("-m"));

    const malformed = await submit(asked, { config: "model = [PRIVATE_" });
    assert.equal(malformed.status, 1);
    includes(malformed.stderr, "Cannot read the Codex configuration.");
    excludes(malformed.stderr, "PRIVATE_");
    assert.equal(malformed.execs.length, 0);
  },
);

void test("settings are read from the TOML that Codex accepts", async () => {
  const home = await mkdtemp(join(temporary, "codex-home-"));
  const read = async (config: string) => {
    await writeFile(join(home, "config.toml"), config);
    return readPreferences(home);
  };
  const settings = `model = 'gpt-x' # comment\r\nmodel_reasoning_effort = """high"""\r\n`;
  // Unrelated dates and 64-bit integers must not stop a run.
  for (const rest of [
    "",
    "seen = 2026-12-18T00:00:00Z\n",
    "limit = 9223372036854775807\n",
    '[projects."/a/b"]\ntrust_level = "trusted"\n',
  ])
    assert.deepEqual(await read(settings + rest), {
      model: "gpt-x",
      effort: "high",
    });
  assert.deepEqual(await read('[profiles.other]\nmodel = "gpt-y"\n'), {
    model: null,
    effort: null,
  });
  for (const invalid of ["model = gpt-x\n", 'model = "a"\nmodel = "b"\n'])
    await assert.rejects(read(invalid), AgentError);
});

void test("effective settings come only from the session's own record", async () => {
  const sessions = async () => {
    const home = await mkdtemp(join(temporary, "sessions-"));
    const write = async (path: string, model: string) => {
      const target = join(home, "sessions", path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(
        target,
        `${JSON.stringify({ type: "turn_context", payload: { model, effort: "high" } })}\n`,
      );
      return target;
    };
    return { home, write };
  };
  const name = `rollout-2026-12-18T00-00-00-${SESSION}.jsonl`;
  for (const path of [...UNRELATED_RECORDS, `2026/12/17/${name}/file.jsonl`]) {
    const { home, write } = await sessions();
    await write(path, "gpt-unrelated");
    assert.equal(await effectiveSettings(home, SESSION), null, path);
    await write(`2026/12/18/${name}`, "gpt-effective");
    assert.deepEqual(await effectiveSettings(home, SESSION), {
      model: "gpt-effective",
      effort: "high",
    });
  }

  const { home, write } = await sessions();
  const outside = await write("../outside/record.jsonl", "gpt-unrelated");
  await mkdir(join(home, "sessions"));
  await symlink(outside, join(home, "sessions", name));
  assert.equal(await effectiveSettings(home, SESSION), null);
});

void test(
  "a Bun project gets the Bun probe, with and without Bun on the sandbox's PATH",
  SLOW,
  async () => {
    const files = { "bun.lock": "{}\n" };
    const absent = await submit(asked, { files });
    assert.equal(absent.status, 1);
    includes(absent.stderr, "Bun is not on the sandbox's PATH");
    assert.equal(absent.execs.length, 0);

    const bin = await mkdtemp(join(temporary, "bun-bin-"));
    const log = join(bin, "calls.log");
    await writeFile(
      join(bin, "bun"),
      `#!/bin/sh\necho "$*" >> '${log}'\ncase $* in *"run --silent probe") echo one-piece-bun-script-ok;; esac\n`,
      { mode: 0o755 },
    );
    const present = await submit(asked, { files, path: bin });
    includes(present.stdout, "Question for the maintainer:");
    assert.equal(present.execs.length, 1);
    assert.equal(
      await readFile(log, "utf8"),
      [
        "--config=./bunfig.toml ./environment.js",
        "--config=./bunfig.toml test ./temporary.test.js",
        "--config=./bunfig.toml run --silent probe",
        "",
      ].join("\n"),
    );
  },
);
