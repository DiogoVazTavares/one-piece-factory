import assert from "node:assert/strict";
import { spawn as launch } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runCommand } from "../src/command.ts";
import {
  follow,
  identify,
  launchMembers,
  signalGroup,
  signalProcess,
} from "../src/descendants.ts";
import {
  checkpoint,
  createSupervisor,
  RunStopped,
  spawn,
  supervise,
  type Subprocess,
} from "../src/supervisor.ts";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-supervisor-")),
);
/** Unrelated work, in its own session, that no cleanup below may touch. */
const sentinel = launch("/bin/sleep", ["600"], {
  detached: true,
  stdio: "ignore",
});
after(async () => {
  sentinel.kill("SIGKILL");
  await rm(temporary, { recursive: true, force: true });
});

const TIMEOUT = { timeout: 20_000 };
const later = (ms = 60_000) => new Date(Date.now() + ms);
const text = (stream: ReadableStream<Uint8Array>) =>
  new Response(stream).text();
const plain = {
  fail: (message: string) => new Error(message),
  classify: () => undefined,
};

/** Whether the process is running. In a container an orphan can stay a zombie. */
const alive = (pid: number) => identify(pid) !== undefined;

async function until(condition: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
}

const recorded = (path: string) =>
  existsSync(path) && readFileSync(path, "utf8").trim() !== "";

async function pid(path: string) {
  await until(() => recorded(path));
  return Number(readFileSync(path, "utf8"));
}

/** Waits without running timers, so the supervisor cannot sample the launch meanwhile. */
function blockUntil(condition: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    Atomics.wait(cell, 0, 0, 10);
  }
}

function sentinelSurvives() {
  assert.ok(alive(sentinel.pid!), "unrelated work was terminated");
}

/**
 * A child that starts a grandchild in its process group and a great-grandchild that leaves the
 * group in a new session, then waits. Each records its process ID.
 */
function family(directory: string) {
  const escapee = `require("node:child_process").spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" }).pid`;
  const script = [
    `sleep 300 & echo $! > ${directory}/grandchild.pid`,
    `"${process.execPath}" -e 'require("node:fs").writeFileSync("${directory}/escapee.pid", String(${escapee})); setInterval(() => {}, 1000)' &`,
    "wait",
  ].join("\n");
  return spawn(["/bin/sh", "-c", script], { stdin: "ignore" });
}

/** Runs a launcher that starts a detached daemon and exits at once, then runs `rest`. */
function daemonized(
  directory: string,
  pipes: boolean,
  rest: string,
  daemon = ["/bin/sleep", "30"],
) {
  const [file, ...args] = daemon;
  const launcher = `const child = require("node:child_process").spawn(${JSON.stringify(file)}, ${JSON.stringify(args)}, {
    detached: true, stdio: ${pipes ? '["ignore", 1, 2]' : '"ignore"'}
  }); child.unref(); require("node:fs").writeFileSync("daemon.pid", String(child.pid)); process.exit(0)`;
  return spawn(
    [
      "/bin/sh",
      "-c",
      `"$1" -e "$2"; touch done; ${rest}`,
      "sh",
      process.execPath,
      launcher,
    ],
    { cwd: directory, stdin: "ignore" },
  );
}

void test(
  "stopping a run kills the child and every descendant, including one that left its process group",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "tree-"));
    const supervisor = createSupervisor({ deadline: later() });
    await supervise(supervisor, async () => {
      const child = await family(directory);
      const pids = [
        child.pid,
        await pid(join(directory, "grandchild.pid")),
        await pid(join(directory, "escapee.pid")),
      ];
      assert.ok(pids.every(alive));

      supervisor.stop("interrupted");
      assert.notEqual(await child.exited, 0);
      await until(() => !pids.some(alive));
      assert.equal(supervisor.stopped, "interrupted");
      // Nothing new starts once the run has stopped.
      await assert.rejects(
        spawn(["/bin/echo"], { stdin: "ignore" }),
        RunStopped,
      );
      assert.throws(() => checkpoint(), /The run was interrupted\./);
      sentinelSurvives();
    });
  },
);

void test(
  "the deadline stops running processes and later steps",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "deadline-"));
    const supervisor = createSupervisor({ deadline: later(1_000) });
    const started = Date.now();
    await supervise(supervisor, async () => {
      const child = await family(directory);
      const grandchild = await pid(join(directory, "grandchild.pid"));
      const escapee = await pid(join(directory, "escapee.pid"));
      await child.exited;
      assert.ok(Date.now() - started < 10_000);
      assert.equal(supervisor.stopped, "deadline");
      await until(() => !alive(grandchild) && !alive(escapee));
      assert.throws(() => checkpoint(), /The run's deadline passed\./);
      sentinelSurvives();
    });
  },
);

void test(
  "a process that exits normally leaves nothing running in its process group",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "leftover-"));
    const child = await spawn(
      ["/bin/sh", "-c", `sleep 300 & echo $! > ${directory}/grandchild.pid`],
      { stdin: "ignore" },
    );
    assert.equal(await child.exited, 0);
    const grandchild = await pid(join(directory, "grandchild.pid"));
    await until(() => !alive(grandchild));
    sentinelSurvives();
  },
);

void test(
  "a factory that exits early takes its subprocesses with it",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "early-"));
    const module = fileURLToPath(
      new URL(`../src/supervisor${extname(import.meta.url)}`, import.meta.url),
    );
    const factory = launch(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(module)}).then(async ({ spawn }) => {
          const child = await spawn(["/bin/sleep", "300"], { stdin: "ignore" });
          require("node:fs").writeFileSync("child.pid", String(child.pid));
          process.exit(0);
        })`,
      ],
      { cwd: directory, stdio: "ignore" },
    );
    const child = await pid(join(directory, "child.pid"));
    await until(() => factory.exitCode === 0 && !alive(child));
    sentinelSurvives();
  },
);

void test(
  "a factory command interrupted mid-run reports the stop, not the signal that ended it",
  TIMEOUT,
  async () => {
    const supervisor = createSupervisor({ deadline: later() });
    setTimeout(() => supervisor.stop("interrupted"), 200);
    await assert.rejects(
      supervise(supervisor, () =>
        runCommand(["/bin/sleep", "30"], "Cannot wait.", 60_000, plain),
      ),
      (error) => error instanceof RunStopped && error.reason === "interrupted",
    );
  },
);

void test(
  "quota exhaustion during output ends the stream and reports the quota",
  TIMEOUT,
  async () => {
    const supervisor = createSupervisor({ deadline: later() });
    await supervise(supervisor, async () => {
      const child = await spawn(["/usr/bin/yes"], { stdin: "ignore" });
      let received = 0;
      for await (const chunk of child.stdout) {
        received += chunk.byteLength;
        if (received > 1_000_000) supervisor.stop("quota");
      }
      assert.equal(await child.exited, 137);
      assert.equal(child.signalCode, "SIGKILL");
      assert.throws(
        () => checkpoint(),
        (error) => error instanceof RunStopped && error.reason === "quota",
      );
      assert.ok(!alive(child.pid));
      sentinelSurvives();
    });
  },
);

void test(
  "remote effects that had not confirmed when the run stopped are reported as uncertain",
  TIMEOUT,
  async () => {
    const supervisor = createSupervisor({ deadline: later() });
    await supervise(supervisor, async () => {
      await supervisor.remoteEffect("pushed nothing", async () => undefined);
      await assert.rejects(
        supervisor.remoteEffect("failed before stopping", async () => {
          throw new Error("rejected");
        }),
        /rejected/,
      );
      const push = supervisor.remoteEffect("push branch fix/42 to origin", () =>
        runCommand(["/bin/sleep", "30"], "Cannot push.", 60_000, plain),
      );
      assert.deepEqual(supervisor.uncertainRemoteEffects, []);
      setTimeout(() => supervisor.stop("interrupted"), 100);
      await assert.rejects(push, RunStopped);
    });
    assert.deepEqual(supervisor.uncertainRemoteEffects, [
      "push branch fix/42 to origin",
    ]);
  },
);

for (const pipes of [true, false]) {
  void test(
    `stops a reparented session after its launcher exits (pipes: ${pipes})`,
    TIMEOUT,
    async () => {
      const directory = await mkdtemp(join(temporary, "adopted-"));
      const supervisor = createSupervisor({ deadline: later() });
      await supervise(supervisor, async () => {
        const root = await daemonized(directory, pipes, "exec sleep 30");
        // A launcher missed between samples is still found through the pipes it passed on.
        if (pipes) blockUntil(() => existsSync(join(directory, "done")));
        const daemon = await pid(join(directory, "daemon.pid"));
        try {
          await until(() => existsSync(join(directory, "done")));
          assert.ok(alive(daemon));
          supervisor.stop("interrupted");
          await until(() => !alive(daemon), 1500);
          await Promise.all([
            root.exited,
            text(root.stdout),
            text(root.stderr),
          ]);
          sentinelSurvives();
        } finally {
          supervisor.stop("interrupted");
          if (alive(daemon)) process.kill(daemon, "SIGKILL");
        }
      });
    },
  );
}

void test(
  "a stopped supervisor refuses remote actions even outside its async context",
  TIMEOUT,
  async () => {
    const supervisor = createSupervisor({ deadline: later() });
    supervisor.stop("interrupted");
    let called = false;
    await assert.rejects(
      supervisor.remoteEffect("push", async () => {
        called = true;
      }),
      RunStopped,
    );
    assert.equal(called, false);
    assert.deepEqual(supervisor.uncertainRemoteEffects, []);
  },
);

// Bun's node:test ignores the `skip` option.
void (process.platform === "darwin" ? test : test.skip)(
  "a normally exiting launcher leaves no detached child holding its pipes",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "exit-"));
    const child = await daemonized(directory, true, "exit 0");
    const daemon = await pid(join(directory, "daemon.pid"));
    try {
      assert.equal(await child.exited, 0);
      await until(() => !alive(daemon), 1500);
      assert.equal(await text(child.stdout), "");
      sentinelSurvives();
    } finally {
      if (alive(daemon)) process.kill(daemon, "SIGKILL");
    }
  },
);

void test(
  "a pipe held by a missed descendant is cut off and reported as uncertain cleanup",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "held-"));
    const reports: string[] = [];
    const report = console.error;
    console.error = (message: string) => void reports.push(message);
    let daemon: number | undefined;
    try {
      const child = await daemonized(
        directory,
        true,
        "echo last words; exit 0",
      );
      // The launcher starts and exits unseen, so nothing links the daemon to this launch.
      blockUntil(() => existsSync(join(directory, "done")));
      daemon = await pid(join(directory, "daemon.pid"));
      const reader = child.stdout.getReader();
      const { value } = await reader.read();
      assert.equal(new TextDecoder().decode(value), "last words\n");
      assert.equal(await child.exited, 0);
      const exited = Date.now();
      await assert.rejects(
        reader.read(),
        /Process cleanup could not be confirmed/,
      );
      assert.ok(Date.now() - exited < 5_000);
      await assert.rejects(text(child.stderr), /remained open/);
      assert.equal(reports.length, 2);
      assert.ok(alive(daemon), "the fixture daemon should have been missed");
    } finally {
      console.error = report;
      if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL");
    }
  },
);

void test(
  "a failed launch rejects with the system's error",
  TIMEOUT,
  async () => {
    const script = join(temporary, "not-executable");
    await writeFile(script, "#!/bin/sh\n", { mode: 0o600 });
    const stdin = "ignore";
    const code = (expected: string) => (error: unknown) =>
      (error as NodeJS.ErrnoException).code === expected;
    await assert.rejects(
      spawn([join(temporary, "missing")], { stdin }),
      code("ENOENT"),
    );
    await assert.rejects(spawn([script], { stdin }), code("EACCES"));
    await assert.rejects(
      spawn(["/bin/echo"], { stdin, cwd: join(temporary, "missing") }),
      code("ENOENT"),
    );
    await assert.rejects(
      runCommand(["one-piece-missing"], "Cannot start.", 1_000, plain),
      /Cannot start\. Required executable is missing\./,
    );
    await assert.rejects(
      runCommand([script], "Cannot start.", 1_000, plain),
      /Cannot start\. Could not launch the required command\./,
    );
  },
);

void test(
  "a child gets its directory, environment and input, and its outputs stay separate",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "io-"));
    process.env.ONE_PIECE_SUPERVISOR_SECRET = "leaked";
    // Node hands this one to every child unless the launch says otherwise.
    const coverage = process.env.NODE_V8_COVERAGE;
    process.env.NODE_V8_COVERAGE = join(directory, "coverage");
    try {
      const child = await spawn(
        ["/bin/sh", "-c", "pwd; /usr/bin/env >&2; cat; exit 3"],
        {
          cwd: directory,
          env: { PATH: "/usr/bin:/bin", GIVEN: "yes" },
          stdin: new TextEncoder().encode("input"),
        },
      );
      const [stdout, stderr, status] = await Promise.all([
        text(child.stdout),
        text(child.stderr),
        child.exited,
      ]);
      assert.equal(stdout, `${directory}\ninput`);
      assert.match(stderr, /^GIVEN=yes$/m);
      assert.doesNotMatch(stderr, /ONE_PIECE_SUPERVISOR_SECRET|leaked/);
      assert.doesNotMatch(stderr, /NODE_V8_COVERAGE/);
      assert.equal(status, 3);
      assert.equal(child.signalCode, null);
      assert.equal(child.stdin, null);
    } finally {
      delete process.env.ONE_PIECE_SUPERVISOR_SECRET;
      if (coverage === undefined) delete process.env.NODE_V8_COVERAGE;
      else process.env.NODE_V8_COVERAGE = coverage;
    }

    const piped = await spawn(["/bin/cat"], { stdin: "pipe" });
    piped.stdin.write("first ");
    piped.stdin.end("second");
    assert.equal(await text(piped.stdout), "first second");

    const ignored = await spawn(["/bin/cat"], { stdin: "ignore" });
    assert.equal(await text(ignored.stdout), "");

    const signalled = await spawn(["/bin/sh", "-c", "kill -TERM $$"], {
      stdin: "ignore",
    });
    assert.equal(await signalled.exited, 143);
    assert.equal(signalled.signalCode, "SIGTERM");
  },
);

void test(
  "input larger than the pipe arrives whole, and a child may exit without reading it",
  TIMEOUT,
  async () => {
    const input = new Uint8Array(4_000_000).fill(97);
    const reader = await spawn(["/usr/bin/wc", "-c"], { stdin: input });
    assert.equal(Number(await text(reader.stdout)), input.byteLength);

    for (const stdin of [input, "pipe"] as const) {
      const child: Subprocess = await spawn(["/bin/sh", "-c", "exit 4"], {
        stdin,
      });
      child.stdin?.end(input);
      assert.equal(await child.exited, 4);
      assert.equal(await text(child.stdout), "");
    }
  },
);

void test(
  "output still unread at exit is kept, even for a consumer slower than the drain limit",
  TIMEOUT,
  async () => {
    const child = await spawn(
      ["/bin/sh", "-c", "printf early; printf diagnostics >&2"],
      { stdin: "ignore" },
    );
    const large = await spawn(["/usr/bin/head", "-c", "60000", "/dev/zero"], {
      stdin: "ignore",
    });
    await Promise.all([child.exited, large.exited]);
    await sleep(2_000);
    assert.equal(await text(child.stdout), "early");
    assert.equal(await text(child.stderr), "diagnostics");
    assert.equal((await text(large.stdout)).length, 60_000);
  },
);

void test(
  "stopping a run cuts off a held pipe nobody is reading, within the drain limit",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "paused-"));
    const reports: string[] = [];
    const report = console.error;
    console.error = (message: string) => void reports.push(message);
    const supervisor = createSupervisor({ deadline: later() });
    let daemon: number | undefined;
    try {
      const child = await supervise(supervisor, () =>
        daemonized(directory, true, "echo last words; exit 0"),
      );
      blockUntil(() => existsSync(join(directory, "done")));
      daemon = await pid(join(directory, "daemon.pid"));
      assert.equal(await child.exited, 0);
      supervisor.stop("interrupted");
      // Nothing reads either output, so only the stop can end the wait.
      await until(() => reports.length === 2, 4_000);
      await assert.rejects(text(child.stdout), /remained open/);
      await assert.rejects(text(child.stderr), /remained open/);
    } finally {
      console.error = report;
      supervisor.close();
      if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL");
    }
  },
);

void test(
  "stopping a run keeps the unread output of a process that had already finished",
  TIMEOUT,
  async () => {
    const reports: string[] = [];
    const report = console.error;
    console.error = (message: string) => void reports.push(message);
    const supervisor = createSupervisor({ deadline: later() });
    try {
      const [small, large] = await supervise(supervisor, () =>
        Promise.all([
          spawn(["/bin/echo", "kept"], { stdin: "ignore" }),
          spawn(["/usr/bin/head", "-c", "60000", "/dev/zero"], {
            stdin: "ignore",
          }),
        ]),
      );
      await Promise.all([small.exited, large.exited]);
      await sleep(300);
      supervisor.stop("interrupted");
      await sleep(2_000);
      assert.equal(await text(small.stdout), "kept\n");
      assert.equal(await text(small.stderr), "");
      assert.equal((await text(large.stdout)).length, 60_000);
      assert.deepEqual(reports, []);
    } finally {
      console.error = report;
      supervisor.close();
    }
  },
);

void test(
  "killing a launch stops waiting for a missed descendant that keeps writing",
  TIMEOUT,
  async () => {
    const directory = await mkdtemp(join(temporary, "writer-"));
    const reports: string[] = [];
    const report = console.error;
    console.error = (message: string) => void reports.push(message);
    let daemon: number | undefined;
    try {
      const child = await daemonized(directory, true, "exit 0", [
        "/bin/sh",
        "-c",
        "for i in $(seq 40); do echo x; sleep 0.3; done",
      ]);
      blockUntil(() => existsSync(join(directory, "done")));
      daemon = await pid(join(directory, "daemon.pid"));
      assert.equal(await child.exited, 0);
      const output = text(child.stdout);
      // Each line arrives well inside the drain limit, so the pipe never looks silent
      // during the twelve seconds the daemon keeps writing.
      await sleep(2_500);
      const killed = Date.now();
      child.kill();
      assert.match(await output, /^(x\n)+$/);
      assert.ok(Date.now() - killed < 2_500);
      assert.ok(reports.some((message) => /remained open/.test(message)));
      assert.ok(alive(daemon), "the fixture daemon should have been missed");
    } finally {
      console.error = report;
      if (daemon && alive(daemon)) process.kill(daemon, "SIGKILL");
    }
  },
);

void test(
  "an unread child waits for its consumer instead of filling the factory's memory",
  TIMEOUT,
  async () => {
    const size = 20_000_000;
    const child = await spawn(
      ["/usr/bin/head", "-c", String(size), "/dev/zero"],
      { stdin: "ignore" },
    );
    await sleep(500);
    // Bun reads ahead of its consumer without limit, so only Node holds the child back.
    if (!process.versions.bun)
      assert.ok(alive(child.pid), "the child wrote it all without a reader");
    let received = 0;
    for await (const chunk of child.stdout) received += chunk.byteLength;
    assert.equal(received, size);
    assert.equal(await child.exited, 0);
  },
);

void test(
  "a reused process ID is never mistaken for the launch it once belonged to",
  TIMEOUT,
  async () => {
    // Reuse cannot be forced, so pretend the sentinel took over the ID of a finished launch.
    const root = sentinel.pid!;
    const id = identify(root)!;
    const tracker = { ...follow(root, "unused"), rootId: id - 1n };
    tracker.close();
    const stranger = { pid: root, ppid: 1, pgid: root, id };
    const orphan = { pid: 999_999, ppid: 1, pgid: root, id: id + 1n };
    const unmatched = { ...tracker, matches: () => false };
    assert.deepEqual(launchMembers([stranger, orphan], unmatched), []);
    assert.deepEqual(
      launchMembers([stranger, orphan], { ...unmatched, rootId: id }),
      [stranger, orphan],
    );
    // A launch that was never identified is still cleaned up, by its PID, but only while
    // it keeps that PID reserved.
    const unidentified = { ...unmatched, rootId: undefined };
    assert.deepEqual(launchMembers([stranger, orphan], unidentified), [
      stranger,
      orphan,
    ]);
    const reaped = { ...unidentified, reaped: true };
    assert.deepEqual(launchMembers([stranger, orphan], reaped), []);
    assert.deepEqual(launchMembers([orphan], reaped), []);

    signalGroup(tracker, "SIGKILL");
    signalProcess({ pid: root, id: id - 1n }, "SIGKILL");
    const reports: string[] = [];
    const report = console.error;
    console.error = (message: string) => void reports.push(message);
    try {
      signalGroup(reaped, "SIGKILL");
    } finally {
      console.error = report;
    }
    assert.deepEqual(reports, [
      "A subprocess could not be identified. Process cleanup could not be confirmed.",
    ]);
    await sleep(200);
    assert.equal(identify(root), id);

    // Control: the same calls reach a process whose identity still matches.
    const victim = launch("/bin/sleep", ["300"], { stdio: "ignore" });
    signalProcess({ pid: victim.pid!, id: identify(victim.pid!)! }, "SIGKILL");
    await until(() => victim.signalCode === "SIGKILL");
  },
);
