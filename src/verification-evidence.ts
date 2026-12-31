import type { Check } from "./handoff.ts";

export type TestResult =
  /** On the original code: the test ran and failed showing the defect. */
  | "reproduced"
  | "passed"
  | "failed"
  /** Failed without the expected failure, for example a missing dependency or setup error. */
  | "other-failure"
  | "skipped"
  /** The test marker never appeared: the test did not run. */
  | "not-run"
  /** Incomplete or conflicting evidence for the selected test. */
  | "ambiguous"
  | "timed-out"
  | "not-attempted";

export type Signs = {
  testMarker: boolean;
  failureMarker: boolean;
  skipped: boolean;
  noTests: boolean;
  noPasses: boolean;
  passed: boolean;
  failed: boolean;
  otherTest: boolean;
  incomplete: boolean;
};

const SKIP =
  /(?:^|[^a-z])(?:skip|skipped|todo|pending|xfail|xfailed|ignored)(?:[^a-z]|$)|#\s*(?:SKIP|TODO)\b/i;
const NO_TESTS =
  /\bno tests? (?:were )?(?:ran|run|found|collected|executed|matched)\b|\bcollected 0 items\b|^[^\w]*(?:tests)\s+0\s*$|\bRan 0 tests\b|^\s*Tests:(?!.*\b(?:passed|failed)\b).*\btotal\b/i;
const NO_PASSES =
  /^[^\w]*pass\s+0\s*$|^\s*0 pass(?:ed|ing)?\s*$|\bTests:\s+0 passed\b/i;
const MULTIPLE =
  /^(?:[#ℹ]\s*tests\s+|\s*Ran\s+|\s*collected\s+)(?:[2-9]|\d{2,})\b|^\s*Tests:.*\b(?:[2-9]|\d{2,}) total\b/i;
const PASS = /^\s*(?:ok \d+\b|[✓✔]|\(pass\))\s|(?:\sPASSED|\.\.\. ok)(?:\s|$)/;
const FAIL =
  /^\s*(?:not ok \d+\b|[✗✖×✕]|\(fail\))\s|(?:\sFAILED|\.\.\. FAIL)(?:\s|$)/;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One observer per command, shared by stdout and stderr. A single-test shell
 * script may announce "test: name" and use its own exit code as the result. */
export function observeTests(
  testMarker: string | null,
  failureMarker?: string,
) {
  const signs: Signs = {
    testMarker: false,
    failureMarker: false,
    skipped: false,
    noTests: false,
    noPasses: false,
    passed: false,
    failed: false,
    otherTest: false,
    incomplete: false,
  };
  const quoted =
    testMarker && new RegExp(`(["'\x60/])${escape(testMarker)}\\1`, "g");
  let announcements = 0;
  function line(text: string) {
    signs.noTests ||= NO_TESTS.test(text);
    signs.noPasses ||= NO_PASSES.test(text);
    signs.otherTest ||= MULTIPLE.test(text);
    if (failureMarker && text.includes(failureMarker))
      signs.failureMarker = true;
    const pass = PASS.test(text);
    const fail = FAIL.test(text) && !text.startsWith("✖ failing tests:");
    const announcement = /^test: /i.test(text);
    if (announcement && ++announcements > 1) signs.otherTest = true;
    if (
      !testMarker ||
      !quoted ||
      !text.replace(quoted, "").includes(testMarker)
    ) {
      if (pass || fail || announcement) signs.otherTest = true;
      return;
    }
    signs.skipped ||= SKIP.test(text.split(testMarker).join(" "));
    signs.testMarker ||= pass || fail || announcement || signs.skipped;
    signs.passed ||= pass;
    signs.failed ||= fail;
  }
  return { signs, line };
}

const MAX_LINE = 64 * 1024;
const TAIL = 8192;

/** Drain both pipes concurrently. Bound the partial line even if output never
 * contains a newline. An oversized line makes test evidence inconclusive. */
export function captureOutput(observer?: ReturnType<typeof observeTests>) {
  let truncated = false;
  async function read(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let tail = "";
    let partial = "";
    function consume(chunk: string) {
      const output = tail + chunk;
      truncated ||= output.length > TAIL;
      tail = output.slice(-TAIL);
      if (!observer || observer.signs.incomplete) return;
      const lines = (partial + chunk).split("\n");
      partial = lines.pop()!;
      if (
        partial.length > MAX_LINE ||
        lines.some((line) => line.length > MAX_LINE)
      ) {
        observer.signs.incomplete = true;
        partial = "";
        return;
      }
      for (const line of lines) observer.line(line.trimEnd());
    }
    for await (const chunk of stream)
      consume(decoder.decode(chunk, { stream: true }));
    consume(decoder.decode());
    if (partial) observer?.line(partial.trimEnd());
    return tail;
  }
  return {
    read,
    get truncated() {
      return truncated;
    },
  };
}

type Outcome = { status: number | null; timedOut: boolean };

/** On the original code the test must run and fail, showing the defect. */
export function classifyBase(outcome: Outcome, signs: Signs): TestResult {
  if (outcome.timedOut) return "timed-out";
  if (outcome.status === 0) return "passed";
  if (signs.skipped) return "skipped";
  if (
    outcome.status === null ||
    signs.incomplete ||
    signs.otherTest ||
    signs.passed
  )
    return "ambiguous";
  if (!signs.testMarker || signs.noTests) return "not-run";
  return signs.failureMarker ? "reproduced" : "other-failure";
}

/** On the candidate the same test must run and pass, without the defect's failure. */
export function classifyCandidate(outcome: Outcome, signs: Signs): TestResult {
  if (outcome.timedOut) return "timed-out";
  if (outcome.status !== 0) return "failed";
  if (signs.skipped) return "skipped";
  if (signs.incomplete) return "ambiguous";
  if (!signs.testMarker || signs.noTests || signs.noPasses) return "not-run";
  if (signs.otherTest || signs.failed) return "ambiguous";
  return signs.failureMarker ? "ambiguous" : "passed";
}

export const BASE_REASONS: Partial<Record<TestResult, string>> = {
  ambiguous:
    "did not show an unambiguous failure of the selected test on the original code",
  passed: "passed on the original code, so it does not demonstrate the defect",
  skipped: "was skipped on the original code",
  "not-run":
    "did not run on the original code: its marker never appeared or no tests ran",
  "other-failure":
    "failed on the original code without the expected failure text, for example because of a missing dependency or setup error",
  "timed-out": "timed out on the original code",
  "not-attempted": "could not run on the original code",
};
export const CANDIDATE_REASONS: Partial<Record<TestResult, string>> = {
  failed: "failed on the candidate",
  skipped: "was skipped on the candidate",
  "not-run":
    "did not run on the candidate: its marker never appeared or no tests ran",
  ambiguous: "gave ambiguous or incomplete results on the candidate",
  "timed-out": "timed out on the candidate",
  "not-attempted": "could not run on the candidate",
};

/** Words every runner prints for any failure. A marker made only of these shows no particular defect. */
const GENERIC = new Set([
  "fail",
  "failed",
  "failing",
  "failure",
  "failures",
  "error",
  "errors",
  "err",
  "err_assertion",
  "assert",
  "assertion",
  "assertionerror",
  "exception",
  "traceback",
  "panic",
  "fatal",
  "not",
  "ok",
  "expected",
  "received",
  "actual",
  "test",
  "tests",
  "typeerror",
  "referenceerror",
]);

/** True for failure text a test runner prints whatever went wrong, such as `(fail)`, `FAIL` or `1 failed`. */
export function genericMarker(marker: string) {
  if (
    /^\d+\s+(?:fail|failed|failing|failures?|errors?|tests? failed)$/i.test(
      marker.trim(),
    )
  )
    return true;
  const words = marker
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}_]+$/gu, ""))
    .filter(Boolean);
  return words.length === 0 || words.every((word) => GENERIC.has(word));
}

export type CheckResult =
  "passed" | "failed" | "inconclusive" | "timed-out" | "not-attempted";

export function classifyCheck(
  check: Check,
  outcome: Outcome,
  signs: Signs,
): CheckResult {
  if (outcome.timedOut) return "timed-out";
  if (outcome.status !== 0) return "failed";
  if (check.kind === "repository") return "passed";
  if (signs.noTests || signs.noPasses || signs.incomplete)
    return "inconclusive";
  if (check.testMarker)
    return signs.passed && !signs.failed && !signs.skipped
      ? "passed"
      : "inconclusive";
  // A test report needs a named pass even if the agent called it a non-test check.
  return signs.otherTest ? "inconclusive" : "passed";
}

export type Comparison =
  "passed" | "same-failure" | "different-failure" | "inconclusive";
type Observation = Outcome & { output: string };

const MKDTEMP_ERROR =
  /^([ \t]*[A-Z]+: [^\n]*, mkdtemp )(["'])((?:\/(?:private\/)?tmp|\/(?:private\/)?var\/folders\/[A-Za-z0-9_]{2}\/[A-Za-z0-9_-]+\/T|<private-tmp>)\/[A-Za-z0-9][A-Za-z0-9._-]*[-_.])([A-Za-z0-9]{6})\2$/gm;
const PATH_FIELD = /^([ \t]*path: )(["'])([^"'\n]+)\2(,?)$/gm;
const BUN_TIMING =
  /^(Ran \d+ tests? across \d+ files?\. |\((?:pass|fail)\) .+ )\[\d+(?:\.\d+)?(?:ms|s)\]$/gm;

function comparableOutput(output: string) {
  // Only an explicit mkdtemp error establishes a generated name. Preserve
  // distinct directories and match their path fields without rewriting assertions.
  const directories = new Map<string, string>();
  return output
    .replace(
      MKDTEMP_ERROR,
      (_, error: string, quote: string, prefix: string, suffix: string) => {
        const path = prefix + suffix;
        // Sanitized logs cannot contain NUL, so placeholders cannot collide with literals.
        const normalized =
          directories.get(path) ?? prefix + "\0" + directories.size;
        directories.set(path, normalized);
        return error + quote + normalized + quote;
      },
    )
    .replace(
      PATH_FIELD,
      (_, field: string, quote: string, path: string, comma: string) =>
        field + quote + (directories.get(path) ?? path) + quote + comma,
    )
    .replace(BUN_TIMING, "$1[\0]");
}

const insufficientOutput = (output: string) =>
  !output.trim() || output.startsWith("…");

export function compareFailure(
  candidate: Observation,
  base: Observation,
  result: CheckResult,
): Comparison {
  if (result === "passed") return "passed";
  if (
    result !== "failed" ||
    candidate.timedOut ||
    base.timedOut ||
    candidate.status === null ||
    base.status === null ||
    insufficientOutput(candidate.output) ||
    insufficientOutput(base.output)
  )
    return "inconclusive";
  if (
    candidate.status !== base.status ||
    comparableOutput(candidate.output) !== comparableOutput(base.output)
  )
    return "different-failure";
  return "same-failure";
}

export const comparisonText: Record<Comparison, string> = {
  passed: "It passes on the original code.",
  "same-failure":
    "It fails on the original code too: a pre-existing failure, which still blocks publication.",
  "different-failure": "The original code produced a different failure.",
  inconclusive: "The comparison with the original code was inconclusive.",
};
