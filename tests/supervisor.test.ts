import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/command";
import {
  checkpoint,
  createSupervisor,
  RunStopped,
  spawn,
  supervise,
} from "../src/supervisor";

const temporary = await realpath(
  await mkdtemp(join(tmpdir(), "one-piece-supervisor-")),
);
afterAll(() => rm(temporary, { recursive: true, force: true }));

const later = (ms = 60_000) => new Date(Date.now() + ms);

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

async function pid(path: string) {
  await until(() => existsSync(path));
  let text = "";
  await until(
    () => (text = require("node:fs").readFileSync(path, "utf8").trim()) !== "",
  );
  return Number(text);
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

test("stopping a run kills the child and every descendant, including one that left its process group", async () => {
  const directory = await mkdtemp(join(temporary, "tree-"));
  const supervisor = createSupervisor({ deadline: later() });
  await supervise(supervisor, async () => {
    const child = family(directory);
    const pids = [
      child.pid,
      await pid(join(directory, "grandchild.pid")),
      await pid(join(directory, "escapee.pid")),
    ];
    expect(pids.every(alive)).toBe(true);

    supervisor.stop("interrupted");
    expect(await child.exited).not.toBe(0);
    await until(() => !pids.some(alive));
    expect(supervisor.stopped).toBe("interrupted");
    // Nothing new starts once the run has stopped.
    expect(() => spawn(["/bin/echo"], { stdin: "ignore" })).toThrow(RunStopped);
    expect(() => checkpoint()).toThrow("The run was interrupted.");
  });
});

test("the deadline stops running processes and later steps", async () => {
  const directory = await mkdtemp(join(temporary, "deadline-"));
  const supervisor = createSupervisor({ deadline: later(1_000) });
  const started = Date.now();
  await supervise(supervisor, async () => {
    const child = family(directory);
    const grandchild = await pid(join(directory, "grandchild.pid"));
    const escapee = await pid(join(directory, "escapee.pid"));
    await child.exited;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(supervisor.stopped).toBe("deadline");
    await until(() => !alive(grandchild) && !alive(escapee));
    expect(() => checkpoint()).toThrow("The run's deadline passed.");
  });
});

test("a process that exits normally leaves nothing running in its process group", async () => {
  const directory = await mkdtemp(join(temporary, "leftover-"));
  const child = spawn(
    ["/bin/sh", "-c", `sleep 300 & echo $! > ${directory}/grandchild.pid`],
    { stdin: "ignore" },
  );
  expect(await child.exited).toBe(0);
  const grandchild = Number(
    (await readFile(join(directory, "grandchild.pid"), "utf8")).trim(),
  );
  await until(() => !alive(grandchild));
});

test("a factory command interrupted mid-run reports the stop, not the signal that ended it", async () => {
  const supervisor = createSupervisor({ deadline: later() });
  setTimeout(() => supervisor.stop("interrupted"), 200);
  const failure = await supervise(supervisor, () =>
    runCommand(["/bin/sleep", "30"], "Cannot wait.", 60_000, {
      fail: (message) => new Error(message),
      classify: () => undefined,
    }),
  ).catch((error) => error);
  expect(failure).toBeInstanceOf(RunStopped);
  expect(failure.reason).toBe("interrupted");
});

test("remote effects that had not confirmed when the run stopped are reported as uncertain", async () => {
  const supervisor = createSupervisor({ deadline: later() });
  await supervise(supervisor, async () => {
    await supervisor.remoteEffect("pushed nothing", async () => undefined);
    await expect(
      supervisor.remoteEffect("failed before stopping", async () => {
        throw new Error("rejected");
      }),
    ).rejects.toThrow("rejected");
    const push = supervisor.remoteEffect("push branch fix/42 to origin", () =>
      runCommand(["/bin/sleep", "30"], "Cannot push.", 60_000, {
        fail: (message) => new Error(message),
        classify: () => undefined,
      }),
    );
    expect(supervisor.uncertainRemoteEffects).toEqual([]);
    await Bun.sleep(100);
    supervisor.stop("interrupted");
    await expect(push).rejects.toThrow(RunStopped);
  });
  expect(supervisor.uncertainRemoteEffects).toEqual([
    "push branch fix/42 to origin",
  ]);
});

for (const pipes of [true, false]) {
  test(`stops a reparented session after its launcher exits (pipes: ${pipes})`, async () => {
    const directory = await mkdtemp(join(temporary, "adopted-"));
    const supervisor = createSupervisor({ deadline: later() });
    const launcher = `const child = require("node:child_process").spawn("/bin/sleep", ["30"], {
      detached: true, stdio: ${pipes ? '["ignore",1,2]' : '"ignore"'}
    }); child.unref(); require("node:fs").writeFileSync("daemon.pid", String(child.pid)); process.exit(0)`;
    await supervise(supervisor, async () => {
      const root = spawn(
        [
          "/bin/sh",
          "-c",
          '"$1" --no-env-file -e "$2"; touch done; exec sleep 30',
          "sh",
          process.execPath,
          launcher,
        ],
        { cwd: directory, stdin: "ignore" },
      );
      const daemon = await pid(join(directory, "daemon.pid"));
      try {
        await until(() => existsSync(join(directory, "done")));
        expect(alive(daemon)).toBe(true);
        supervisor.stop("interrupted");
        await until(() => !alive(daemon), 1500);
        await Promise.all([
          root.exited,
          new Response(root.stdout).text(),
          new Response(root.stderr).text(),
        ]);
      } finally {
        supervisor.stop("interrupted");
        if (alive(daemon)) process.kill(daemon, "SIGKILL");
      }
    });
  });
}

test("a stopped supervisor refuses remote actions even outside its async context", async () => {
  const supervisor = createSupervisor({ deadline: later() });
  supervisor.stop("interrupted");
  let called = false;
  await expect(
    supervisor.remoteEffect("push", async () => {
      called = true;
    }),
  ).rejects.toThrow(RunStopped);
  expect(called).toBe(false);
  expect(supervisor.uncertainRemoteEffects).toEqual([]);
});

test.skipIf(process.platform !== "darwin")(
  "a normally exiting launcher leaves no detached child holding its pipes",
  async () => {
    const directory = await mkdtemp(join(temporary, "exit-"));
    const child = spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
    const daemon = require("node:child_process").spawn("/bin/sleep", ["30"], { detached: true, stdio: ["ignore", 1, 2] });
    require("node:fs").writeFileSync("daemon.pid", String(daemon.pid));
    daemon.unref();
    process.exit(0);
  `,
      ],
      { cwd: directory, stdin: "ignore" },
    );
    const daemon = await pid(join(directory, "daemon.pid"));
    try {
      expect(await child.exited).toBe(0);
      await until(() => !alive(daemon), 1500);
      expect(await new Response(child.stdout).text()).toBe("");
    } finally {
      if (alive(daemon)) process.kill(daemon, "SIGKILL");
    }
  },
);
