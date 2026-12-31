import { SESSION } from "./support.ts";

// A shell project, so the factory's verification can run its checks in tests.
export const FILES = {
  "total.sh": "echo $(( $1 + $2 + 1 ))\n",
  "check.sh":
    'for t in tests/*.sh; do sh "$t" || exit 1; done\necho "all tests passed"\n',
  "tests/number.sh":
    'echo "test: prints a number"\ncase "$(sh total.sh 1 1)" in *[!0-9]*|"") exit 1;; esac\n',
};
export const FIXED = "echo $(( $1 + $2 ))\n";
const ZERO_TEST =
  'echo "test: totals start at zero"\ngot=$(sh total.sh 2 3)\n[ "$got" = 5 ] || { echo "Expected 5, received $got"; exit 1; }\n';
export const EDITS = { "total.sh": FIXED, "tests/zero.sh": ZERO_TEST };

export const change = {
  outcome: "change",
  summary: "Totals now start at zero.",
  question: null,
  change_type: "bug_fix",
  branch: "fix/42-zero-total",
  commit_message: "fix: start totals at zero\n\nCloses #42\n",
  changed_files: [
    { path: "total.sh", reason: "start the sum at zero" },
    { path: "tests/zero.sh", reason: "regression test" },
  ],
  setup: [],
  checks: [
    {
      command: "sh check.sh",
      purpose: "full test suite",
      kind: "repository",
      test_marker: null,
    },
  ],
  regression: {
    test: "tests/zero.sh",
    command: "sh tests/zero.sh",
    test_files: ["tests/zero.sh"],
    expected_failure: "Expected 5, received 6",
    test_marker: "test: totals start at zero",
    failure_marker: "Expected 5, received 6",
  },
  evidence: [{ command: "sh check.sh", observed: "all tests passed" }],
  self_review: "Only the initial value changed.",
  risks: ["Callers relying on the old offset change behavior."],
  pull_request: { title: "fix: start totals at zero", body: "Closes #42" },
};
export const question = {
  outcome: "question",
  summary: "The issue allows two rounding rules.",
  question: "Should totals round half up or half to even?",
  change_type: null,
  branch: null,
  commit_message: null,
  changed_files: [],
  setup: [],
  checks: [],
  regression: null,
  evidence: [
    { command: "rg rounding", observed: "No rounding rule is documented." },
  ],
  self_review: null,
  risks: ["Rounding could affect totals."],
  pull_request: null,
};

export const started = { type: "thread.started", thread_id: SESSION };
// A command the agent ran to inspect the repository, as Codex reports it.
export const inspected = {
  type: "item.completed",
  item: {
    id: "item_5",
    type: "command_execution",
    command: "rg rounding",
    aggregated_output: "",
    exit_code: 1,
    status: "completed",
  },
};
export const message = (result: unknown) => ({
  type: "item.completed",
  item: { id: "item_9", type: "agent_message", text: JSON.stringify(result) },
});
export const completed = {
  type: "turn.completed",
  usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 300 },
};
export const work = [
  started,
  { type: "turn.started" },
  {
    type: "item.started",
    item: {
      id: "item_1",
      type: "todo_list",
      items: [
        { text: "PRIVATE_PLAN_MARKER", completed: false },
        { text: "b", completed: false },
      ],
    },
  },
  {
    type: "item.started",
    item: {
      id: "item_2",
      type: "command_execution",
      command: "bun test PRIVATE_ARGUMENT_MARKER",
      status: "in_progress",
    },
  },
  {
    type: "item.completed",
    item: {
      id: "item_2",
      type: "command_execution",
      command: "bun test PRIVATE_ARGUMENT_MARKER",
      aggregated_output: "PRIVATE_OUTPUT_MARKER",
      exit_code: 1,
      status: "failed",
    },
  },
  {
    type: "item.started",
    item: {
      id: "item_3",
      type: "collab_tool_call",
      tool: "spawn_agent",
      prompt: "PRIVATE_PROMPT_MARKER",
      status: "in_progress",
    },
  },
  {
    type: "item.completed",
    item: {
      id: "item_4",
      type: "file_change",
      changes: [
        { path: "PRIVATE_PATH_MARKER", kind: "update" },
        { path: "b", kind: "add" },
      ],
      status: "completed",
    },
  },
  {
    type: "item.updated",
    item: {
      id: "item_1",
      type: "todo_list",
      items: [
        { text: "PRIVATE_PLAN_MARKER", completed: true },
        { text: "b", completed: false },
      ],
    },
  },
];

/** A first attempt whose fix leaves the defect in place, so its regression test still fails. */
export const STILL_OFF = "echo $(( $1 + $2 + 1 - 0 ))\n";
export const firstTurn = {
  edits: { ...EDITS, "total.sh": STILL_OFF },
  events: [...work, completed, message(change)],
};
export const correction = {
  ...change,
  commit_message: "fix: remove the remaining offset\n\nCloses #42\n",
  evidence: [
    {
      command: "sh tests/zero.sh",
      observed: "passes after removing the offset",
    },
  ],
};
export const resumed = (
  result: unknown,
  edits: Record<string, string | null> = { "total.sh": FIXED },
  events: unknown[] = [started, completed, message(result)],
) => ({ edits, events });
