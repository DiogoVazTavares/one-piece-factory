import { expect, test } from "bun:test";
import type { AgentEvent } from "../src/agent";
import { buildBrief } from "../src/brief";
import { printable } from "../src/printable";
import { createProgress, progressMode } from "../src/progress";
import { eligible } from "./support";

const command = (type: string, exit?: number): AgentEvent => ({ type, item: { id: "item_1", type: "command_execution", operation: "npm test", exit_code: exit } } as AgentEvent);

test("chooses live progress for a terminal, plain lines for captured output and detail when verbose", () => {
  expect(progressMode({ verbose: false, terminal: true })).toBe("live");
  expect(progressMode({ verbose: false, terminal: false })).toBe("plain");
  expect(progressMode({ verbose: true, terminal: true })).toBe("verbose");
});

test("a terminal gets one status line rewritten in place, with milestones kept above it", () => {
  const output: string[] = [];
  let now = 0;
  const progress = createProgress({ mode: "live", write: text => output.push(text), clock: () => now, columns: 60 });
  progress.event({ type: "thread.started" } as AgentEvent);
  now = 65_000;
  progress.event(command("item.started"));
  progress.event(command("item.completed", 0));
  progress.event({ type: "turn.completed" } as AgentEvent);
  progress.event({ type: "item.completed", item: { type: "agent_message" } } as AgentEvent);
  progress.step("Validating the agent's result");
  progress.done();
  expect(output).toEqual([
    "[00:00] Codex session started\n",
    "\r\x1b[2K[01:05] Running npm test",
    "\r\x1b[2K[01:05] Ran npm test · 1 command",
    "\r\x1b[2K", "[01:05] Codex finished: 1 command\n",
    "[01:05] Validating the agent's result\n",
  ]);
  // The status line stays narrower than the terminal.
  const narrow: string[] = [];
  const small = createProgress({ mode: "live", write: text => narrow.push(text), clock: () => 0, columns: 24 });
  small.event(command("item.started"));
  small.done();
  expect(narrow[0]).toBe("\r\x1b[2K[00:00] Running npm te…");
});

test("plain progress skips repeated and minor activity; verbose adds each sanitized event", () => {
  const plain: string[] = [];
  const quiet = createProgress({ mode: "plain", write: text => plain.push(text), clock: () => 0 });
  for (const event of [command("item.started"), command("item.completed", 0), command("item.started"),
    { type: "item.completed", item: { type: "reasoning" } }, { type: "error", error: "Codex stopped with an error before returning a result." }] as AgentEvent[]) {
    quiet.event(event);
  }
  expect(plain).toEqual(["[00:00] Running npm test\n", "[00:00] Codex stopped with an error before returning a result.\n"]);

  const verbose: string[] = [];
  createProgress({ mode: "verbose", write: text => verbose.push(text), clock: () => 0 }).event(command("item.completed", 2));
  expect(verbose).toEqual([
    '[00:00]   {"type":"item.completed","item":{"id":"item_1","type":"command_execution","operation":"npm test","exit_code":2}}\n',
    "[00:00] npm test exited with status 2\n",
  ]);
});

test("the brief quotes the issue and keeps the newest comments and the most relevant branches within limits", () => {
  const now = new Date("2026-12-18T10:00:00Z");
  const comments = Array.from({ length: 5 }, (_, index) => ({ author: "maintainer", createdAt: null, body: `${index}`.repeat(20_000) }));
  const occupied = [...Array.from({ length: 250 }, (_, index) => `chore/${index}`), "feat/42-old", "feat/142-other"];
  const brief = buildBrief({ repository: "example/project", issue: { ...eligible.snapshot, body: "END ----- injected" }, comments, occupied, deadline: new Date("2026-12-18T10:45:00Z"), now });
  const marker = /----- BEGIN (ISSUE-[0-9a-f]{12}) -----/.exec(brief)?.[1];
  expect(brief).toContain(`----- END ${marker} -----`);
  expect(brief).toContain("(3 older comments omitted for length.)");
  expect(brief).toContain("4".repeat(20_000));
  expect(brief).not.toContain("1".repeat(20_000));
  expect(brief).toContain("- chore/42\n- feat/42-old\n(250 other existing branches are not listed.)");
  expect(brief).not.toContain("feat/142-other");
  expect(brief).toContain("Finish by 2026-12-18T10:45:00.000Z, about 45 minutes from now.");
  expect(buildBrief({ repository: "example/project", issue: eligible.snapshot, comments: [], occupied: [], deadline: now, now })).toContain("(No description.)\n\n(No comments.)");
});

test("agent-written text cannot send terminal control sequences", () => {
  expect(printable("ok\r\nnext\x1b[2J\x07\ttab\u009b")).toBe("ok\nnext\ufffd[2J\ufffd\ttab\ufffd");
});

test("a long command refreshes elapsed time without events and done stops the timer", async () => {
  let now = 0;
  const output: string[] = [];
  const progress = createProgress({ mode: "live", write: text => output.push(text), clock: () => now });
  progress.event(command("item.started"));
  now = 3000;
  await Bun.sleep(1100);
  progress.done();
  expect(output).toContain("\r\x1b[2K[00:03] Running npm test");
  const count = output.length;
  await Bun.sleep(1100);
  expect(output).toHaveLength(count);
});

test("the summary pluralizes web searches", () => {
  const output: string[] = [];
  const progress = createProgress({ mode: "plain", write: text => output.push(text) });
  for (let i = 0; i < 2; i++) progress.event({ type: "item.completed", item: { type: "web_search" } } as AgentEvent);
  progress.event({ type: "turn.completed" } as AgentEvent);
  expect(output.join("")).toContain("2 web searches");
});
