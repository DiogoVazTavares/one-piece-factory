import { expect, test } from "bun:test";
import {
  captureOutput,
  classifyBase,
  classifyCandidate,
  classifyCheck,
  compareFailure,
  genericMarker,
  observeTests,
} from "../src/verification-evidence";

function readSigns(output: string, marker: string, failure: string) {
  const observer = observeTests(marker, failure);
  for (const line of output.split("\n")) observer.line(line);
  return observer.signs;
}

test("reads test output by the agent's markers, not by exit status alone", () => {
  const signs = (output: string) =>
    readSigns(output, "test: leading blank line", "Unsupported CSV columns.");
  const failing = signs(
    "test: leading blank line\nunexpected: Unsupported CSV columns.\n",
  );
  expect(classifyBase({ status: 1, timedOut: false }, failing)).toBe(
    "reproduced",
  );
  expect(classifyBase({ status: 0, timedOut: false }, failing)).toBe("passed");
  expect(classifyBase({ status: 1, timedOut: true }, failing)).toBe(
    "timed-out",
  );
  expect(
    classifyBase(
      { status: 127, timedOut: false },
      signs("sh: tests/blank-line.sh: not found\n"),
    ),
  ).toBe("not-run");
  expect(
    classifyBase(
      { status: 1, timedOut: false },
      signs("test: leading blank line\nCannot find module 'csv'\n"),
    ),
  ).toBe("other-failure");
  for (const skip of [
    "ok 1 - test: leading blank line # SKIP",
    "(skip) test: leading blank line",
    "tests/x.py::test: leading blank line SKIPPED",
    "test: leading blank line ... skipped 'later'",
  ]) {
    expect(
      classifyCandidate({ status: 0, timedOut: false }, signs(`${skip}\n`)),
    ).toBe("skipped");
    expect(
      classifyBase(
        { status: 1, timedOut: false },
        signs(`${skip}\nUnsupported CSV columns.\n`),
      ),
    ).toBe("skipped");
  }
  // A test whose own name mentions skipping is not skipped.
  expect(
    readSigns("ok 1 - skips blank lines\n", "skips blank lines", "x").skipped,
  ).toBe(false);
  expect(
    classifyCandidate(
      { status: 0, timedOut: false },
      signs("test: leading blank line\n# tests 0\n# pass 0\n"),
    ),
  ).toBe("not-run");
  // Jest repeats the name filter in quotes even when nothing matched, and reports skipped suites without passes.
  const jest =
    'Tests:       3 skipped, 3 total\nRan all test suites with tests matching "test: leading blank line".\n';
  expect(signs(jest)).toMatchObject({ testMarker: false, noTests: true });
  expect(classifyCandidate({ status: 0, timedOut: false }, signs(jest))).toBe(
    "not-run",
  );
  expect(signs("> jest -t 'test: leading blank line'\n").testMarker).toBe(
    false,
  );
  expect(
    signs(
      "✓ test: leading blank line (3 ms)\nTests:       1 passed, 1 total\n",
    ),
  ).toMatchObject({ testMarker: true, noTests: false });
  // Node's spec reporter, when a name filter matches nothing.
  expect(
    classifyCandidate(
      { status: 0, timedOut: false },
      signs("test: leading blank line\nℹ tests 0\nℹ suites 0\nℹ pass 0\n"),
    ),
  ).toBe("not-run");
  expect(
    classifyCandidate(
      { status: 0, timedOut: false },
      signs(
        "✔ test: leading blank line (0.4ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n",
      ),
    ),
  ).toBe("passed");
  expect(
    classifyCandidate(
      { status: 0, timedOut: false },
      signs("test: leading blank line\nUnsupported CSV columns.\n"),
    ),
  ).toBe("ambiguous");
  expect(
    classifyCandidate(
      { status: 1, timedOut: false },
      signs("test: leading blank line\n"),
    ),
  ).toBe("failed");
  expect(
    classifyCandidate(
      { status: 0, timedOut: false },
      signs("ok 1 - test: leading blank line\n# pass 1\n"),
    ),
  ).toBe("passed");
});

test("treats a runner's generic failure words as no evidence of a particular defect", () => {
  for (const marker of [
    "(fail)",
    "FAIL",
    "1 fail",
    "2 failed",
    "not ok",
    "Error",
    "AssertionError [ERR_ASSERTION]",
    "✖ failing",
    "Traceback",
    "TypeError",
  ]) {
    expect(genericMarker(marker)).toBe(true);
  }
  for (const marker of [
    "Unsupported CSV columns.",
    "1 !== 0",
    "Expected 5, received 6",
    "TypeError: csv.parseLenient is not a function",
    "line 2 instead of 3",
  ]) {
    expect(genericMarker(marker)).toBe(false);
  }
});

test("only a single failing result can establish the expected defect", () => {
  const base = (output: string) =>
    classifyBase(
      { status: 1, timedOut: false },
      readSigns(output, "imports CSV", "1 !== 0"),
    );
  expect(
    base(
      "✖ imports CSV (1ms)\nℹ tests 1\nℹ pass 0\n✖ failing tests:\n✖ imports CSV (1ms)\n1 !== 0",
    ),
  ).toBe("reproduced");
  expect(base("not ok 1 - imports CSV\n1 !== 0\n# tests 1\n# pass 0")).toBe(
    "reproduced",
  );
  for (const output of [
    "✔ imports CSV\n✖ unrelated\n1 !== 0",
    "ok 1 - imports CSV\nnot ok 2 - unrelated\n1 !== 0",
    "(pass) imports CSV\n(fail) unrelated\n1 !== 0",
    "✓ imports CSV\nTests: 1 failed, 1 passed, 2 total\n1 !== 0",
    "test: imports CSV\ntest: unrelated\n1 !== 0",
    "test: imports CSV\n# tests 0\n1 !== 0",
    "imports CSV\n1 !== 0",
  ])
    expect(base(output)).not.toBe("reproduced");
});

test("acceptance needs a positive result for its selected test, while compilation can be silent", () => {
  const check = {
    kind: "acceptance" as const,
    command: "node --test",
    purpose: "CSV",
    testMarker: "imports CSV",
  };
  const exit = { status: 0, timedOut: false };
  const result = (output: string) =>
    classifyCheck(check, exit, readSigns(output, "imports CSV", "failure"));
  expect(result("✔ imports CSV (0.25ms)")).toBe("passed");
  for (const output of [
    "",
    "✔ unrelated",
    "imports CSV",
    "﹣ imports CSV # SKIP\n✔ unrelated",
    "ok 1 - imports CSV # SKIP",
    "ℹ pass 0",
  ]) {
    expect(result(output)).toBe("inconclusive");
  }
  expect(
    classifyCheck(
      { ...check, command: "tsc", testMarker: null },
      exit,
      observeTests(null).signs,
    ),
  ).toBe("passed");
});

test("timeouts, signals and partial diagnostics cannot establish a pre-existing failure", () => {
  const candidate = { status: 1, timedOut: false, output: "broken" };
  const timeout = { status: null, timedOut: true, output: "" };
  const check = {
    kind: "repository" as const,
    command: "lint",
    purpose: "lint",
    testMarker: null,
  };
  expect(
    compareFailure(
      candidate,
      timeout,
      classifyCheck(check, timeout, observeTests(null).signs),
    ),
  ).toBe("inconclusive");
  expect(
    compareFailure(candidate, { ...candidate, status: null }, "failed"),
  ).toBe("inconclusive");
  expect(
    compareFailure(candidate, { ...candidate, output: "unrelated" }, "failed"),
  ).toBe("different-failure");
  for (const output of ["", "…common tail"]) {
    const observation = { ...candidate, output };
    expect(compareFailure(observation, observation, "failed")).toBe(
      "inconclusive",
    );
  }
});

test("bounded capture reads split UTF-8 markers, scans past the tail and drains oversized lines", async () => {
  const observer = observeTests("imports café", "1 !== 0");
  const read = captureOutput(observer);
  const bytes = new TextEncoder().encode("✖ imports café\n1 !== 0\n");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      const noise = new TextEncoder().encode("normal output\n".repeat(1024));
      for (let n = 0; n < 128; n++) controller.enqueue(noise);
      controller.close();
    },
  });
  const tail = await read(stream);
  expect(tail.length).toBeLessThanOrEqual(8192);
  expect(tail).not.toContain("imports café");
  expect(classifyBase({ status: 1, timedOut: false }, observer.signs)).toBe(
    "reproduced",
  );
  const long = await read(new Blob(["x".repeat(1_000_000), "\ndone"]).stream());
  expect(long.endsWith("done")).toBe(true);
  expect(long.length).toBeLessThanOrEqual(8192);
  expect(classifyBase({ status: 1, timedOut: false }, observer.signs)).toBe(
    "ambiguous",
  );
});
