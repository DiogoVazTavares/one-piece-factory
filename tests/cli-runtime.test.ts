// `one-piece run` end to end on the runtime that runs these tests, Bun or Node, with a scripted
// Codex and GitHub CLI. Bun is never on the CLI's PATH unless a test puts a stand-in there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentError, readPreferences } from "../src/agent.ts";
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
      head: { sha: string };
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
    assert.equal(r.pulls.length, 1);
    assert.equal(r.pulls[0]!.draft, true);
    assert.equal(
      r.pulls[0]!.head.sha,
      await git(r.remote, "rev-parse", "refs/heads/fix/42-zero-total"),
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
    const { args, env } = r.execs[0]!;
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
  "a correction resumes the recorded session with the original settings",
  SLOW,
  async () => {
    const r = await submit(
      { ...firstTurn, resume: resumed(correction) },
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
    assert.equal(r.pulls.length, 1);
  },
);

void test(
  "a failure before the session starts keeps sanitized diagnostics",
  SLOW,
  async () => {
    const r = await submit({
      exit: 1,
      stderr: "OPENAI_API_KEY=PRIVATE_KEY\nError: Address already in use\n",
    });
    assert.equal(r.status, 1);
    includes(r.stderr, "Codex stopped with an error");
    const file = r.run.agent!.diagnosticsFile!;
    includes(r.stderr, `Diagnostics: ${file}\n`);
    assert.equal(
      await readFile(file, "utf8"),
      "[redacted]\nError: Address already in use\n",
    );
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
