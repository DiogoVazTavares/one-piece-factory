// Deciding whether an earlier run is still working on an issue, on Bun and Node.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { currentOwner, ownerAlive, parseElapsed } from "../src/liveness.ts";
import { isActive } from "../src/run-store.ts";
import {
  ExistingWorkError,
  loadRun,
  prepareWorkspace,
} from "../src/workspace.ts";
import { checkoutFixture, checkoutState, eligible } from "./checkout.ts";

const temporary = await mkdtemp(join(tmpdir(), "one-piece-detection-"));
after(() => rm(temporary, { recursive: true, force: true }));
const TIMEOUT = { timeout: 60_000 };

void test(
  "a run survives until its factory process is killed, and only then can be restarted",
  TIMEOUT,
  async () => {
    const f = await checkoutFixture(temporary);
    const before = await checkoutState(f.checkout);
    const options = { cwd: f.checkout, home: f.home };
    const workspace = fileURLToPath(
      new URL(`../src/workspace${extname(import.meta.url)}`, import.meta.url),
    );
    const factory = spawn(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(workspace)}).then(async ({ prepareWorkspace }) => {
          const run = await prepareWorkspace(${JSON.stringify(eligible)}, ${JSON.stringify(options)});
          console.log(run.runId);
          setInterval(() => {}, 1000);
        })`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = new Promise((resolve) => factory.once("exit", resolve));
    try {
      const runId = await new Promise<string>((resolve, reject) => {
        factory.stdout.once("data", (data) => resolve(String(data).trim()));
        factory.once("exit", () => reject(new Error("The factory exited.")));
      });
      const active = await loadRun(runId, { home: f.home });
      assert.equal(active.owner?.pid, factory.pid);
      assert.equal(await isActive(active), true);
      await assert.rejects(
        prepareWorkspace(eligible, { ...options, restart: true }),
        (error) =>
          error instanceof ExistingWorkError &&
          error.message.includes("a restart cannot replace an active run"),
      );

      factory.kill("SIGKILL");
      await exited;
      assert.equal(await isActive(active), false);
      const fresh = await prepareWorkspace(eligible, {
        ...options,
        restart: true,
      });
      assert.equal(fresh.restartOf, runId);
      // The interrupted attempt is kept as it was.
      const kept = await loadRun(runId, { home: f.home });
      assert.equal(kept.state, "ready");
      assert.equal(
        await readFile(join(kept.workspace.path, "app.txt"), "utf8"),
        "version 1\n",
      );
      assert.deepEqual(await checkoutState(f.checkout), before);
    } finally {
      factory.kill("SIGKILL");
    }
  },
);

void test(
  "liveness distinguishes a running owner from a stopped or reused process ID",
  TIMEOUT,
  async () => {
    assert.equal(parseElapsed("00:05"), 5_000);
    assert.equal(parseElapsed(" 01:02:03"), 3_723_000);
    assert.equal(parseElapsed("2-00:00:01"), 172_801_000);
    assert.equal(parseElapsed("soon"), null);
    const owner = currentOwner();
    assert.equal(await ownerAlive(owner), true);
    const stopped = spawnSync("true").pid;
    assert.equal(await ownerAlive({ ...owner, pid: stopped }), false);
    // The same process ID with another start time belongs to a different process.
    const startedAt = new Date(
      Date.parse(owner.startedAt) - 3_600_000,
    ).toISOString();
    assert.equal(await ownerAlive({ ...owner, startedAt }), false);
  },
);

void test(
  "missing and uninspectable owners stay active until the deadline plus grace",
  TIMEOUT,
  async () => {
    const f = await checkoutFixture(temporary);
    const run = await prepareWorkspace(eligible, {
      cwd: f.checkout,
      home: f.home,
    });
    const failing = { ps: "/usr/bin/false" };
    assert.equal(await ownerAlive(run.owner!, undefined, failing), null);
    for (const attempt of [run, { ...run, owner: null }]) {
      for (const offset of [-1000, 0, 1000]) {
        const now = () =>
          new Date(Date.parse(run.createdAt) + 65 * 60_000 + offset);
        assert.equal(await isActive(attempt, now, failing), offset < 0);
      }
    }
    const record = join(f.home, "runs", run.runId, "run.json");
    await writeFile(
      record,
      JSON.stringify({ ...run, owner: null, createdAt: "invalid" }),
    );
    await assert.rejects(
      loadRun(run.runId, { home: f.home }),
      /valid run record/,
    );
  },
);

void test(
  "timing out while inspecting a live owner gives an unknown result",
  TIMEOUT,
  async () => {
    const ps = join(temporary, "slow-ps");
    await writeFile(ps, "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
    const started = Date.now();
    assert.equal(
      await ownerAlive(currentOwner(), undefined, { ps, timeoutMs: 200 }),
      null,
    );
    assert.ok(Date.now() - started < 5_000);
  },
);
