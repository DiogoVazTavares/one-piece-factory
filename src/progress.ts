// Progress for a foreground run. Every line comes from the factory's own steps or from the
// sanitized Codex events, using their types, counts and recognized operation names. Nothing asks
// a model to summarize, and nothing shows commands, paths, messages or output from the session.
import { printableLine } from "./printable.ts";
import type { AgentEvent } from "./agent.ts";

/**
 * live: one status line rewritten in place, for a terminal.
 * plain: one line per change of activity, for captured output.
 * verbose: plain lines plus every sanitized event.
 */
export type ProgressMode = "live" | "plain" | "verbose";

export type Progress = {
  /** A factory milestone, always kept as its own line. */
  step(message: string): void;
  event(event: AgentEvent): void;
  /** Clears the live status line before final output. */
  done(): void;
};

export function progressMode(options: {
  verbose: boolean;
  terminal: boolean;
}): ProgressMode {
  return options.verbose ? "verbose" : options.terminal ? "live" : "plain";
}

export type ProgressOptions = {
  write: (text: string) => void;
  mode: ProgressMode;
  clock?: () => number;
  /** Terminal width for the live line. */
  columns?: number;
};

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  const [h, m, s] = [
    Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ];
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

const plural = (count: number, noun: string, multiple = noun + "s") =>
  `${count} ${count === 1 ? noun : multiple}`;

type Activity = { text: string; quiet?: boolean };

export function createProgress(options: ProgressOptions): Progress {
  const { write, mode } = options;
  const clock = options.clock ?? Date.now;
  const started = clock();
  const counts = { commands: 0, failed: 0, files: 0, searches: 0, helpers: 0 };
  let plan: { completed: number; total: number } | null = null;
  let tokens: { input: number; output: number } | null = null;
  let status = "";
  let lastLine = "";
  let finished = false;

  const stamp = () => `[${elapsed(clock() - started)}]`;
  function clearStatus() {
    if (ticker) clearInterval(ticker);
    ticker = null;
    if (status) write("\r\x1b[2K");
    status = "";
  }
  const line = (text: string) => {
    clearStatus();
    write(`${stamp()} ${printableLine(text)}\n`);
    lastLine = text;
  };
  const totals = () =>
    [
      counts.commands ? plural(counts.commands, "command") : "",
      counts.failed ? `${counts.failed} failed` : "",
      counts.files ? `${plural(counts.files, "file")} edited` : "",
      plan ? `plan ${plan.completed}/${plan.total}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  // Keeps the elapsed time moving in a terminal while a long command runs.
  let ticker: ReturnType<typeof setInterval> | null = null;
  const draw = (text: string) => {
    status = text;
    if (mode === "live" && !ticker) {
      ticker = setInterval(() => {
        if (status) draw(status);
      }, 1000);
      ticker.unref?.();
    }
    const full = [`${stamp()} ${text}`, totals()].filter(Boolean).join(" · ");
    const width = Math.max(20, (options.columns ?? 100) - 1);
    write(
      `\r\x1b[2K${full.length > width ? `${full.slice(0, width - 1)}…` : full}`,
    );
  };

  function describe(event: AgentEvent): Activity | null {
    const item = event.item;
    const operation = item?.operation;
    if (item?.plan) plan = item.plan;
    switch (`${event.type}:${item?.type ?? ""}`) {
      case "item.started:command_execution":
        return { text: `Running ${operation ?? "a command"}` };
      case "item.completed:command_execution": {
        counts.commands++;
        const code = item?.exit_code;
        if (typeof code === "number" && code !== 0) {
          counts.failed++;
          return {
            text: `${operation ?? "A command"} exited with status ${code}`,
          };
        }
        return { text: `Ran ${operation ?? "a command"}`, quiet: true };
      }
      case "item.started:file_change":
        return { text: "Editing files", quiet: true };
      case "item.completed:file_change":
        counts.files += item?.changedFiles ?? 0;
        return { text: `Edited ${plural(item?.changedFiles ?? 0, "file")}` };
      case "item.started:web_search":
        return { text: "Searching the web" };
      case "item.completed:web_search":
        counts.searches++;
        return null;
      case "item.started:sub_agent_activity":
        return { text: "Helper agent working", quiet: true };
      case "item.started:collab_tool_call":
        if (item?.tool === "spawn_agent") {
          counts.helpers++;
          return { text: "Starting a helper agent" };
        }
        return {
          text: item?.tool?.startsWith("wait")
            ? "Waiting for helper agents"
            : "Coordinating helper agents",
        };
      case "item.started:todo_list":
      case "item.updated:todo_list":
      case "item.completed:todo_list":
        return plan
          ? {
              text: `Plan: ${plan.completed} of ${plural(plan.total, "step")} done`,
            }
          : null;
      case "item.started:reasoning":
      case "item.completed:reasoning":
        return { text: "Thinking", quiet: true };
      case "item.completed:agent_message":
        return { text: "Writing a message", quiet: true };
    }
    return null;
  }

  return {
    step: line,
    event(event) {
      if (mode === "verbose") write(`${stamp()}   ${JSON.stringify(event)}\n`);
      // Codex can send the final agent_message after turn.completed.
      if (finished) return;
      finished =
        event.type === "turn.completed" || event.type === "turn.failed";
      if (event.type === "thread.started") return line("Codex session started");
      if (event.type === "turn.completed") {
        if (event.usage)
          tokens = {
            input: event.usage.inputTokens,
            output: event.usage.outputTokens,
          };
        const summary = [
          plural(counts.commands, "command"),
          counts.failed ? `${counts.failed} failed` : "",
          // Codex may edit through shell commands, which report no file changes.
          counts.files ? `${plural(counts.files, "file")} edited` : "",
          counts.searches
            ? plural(counts.searches, "web search", "web searches")
            : "",
          counts.helpers ? plural(counts.helpers, "helper") : "",
          tokens
            ? `${tokens.input.toLocaleString("en-US")} input and ${tokens.output.toLocaleString("en-US")} output tokens`
            : "",
        ];
        return line(`Codex finished: ${summary.filter(Boolean).join(", ")}`);
      }
      if (event.error) return line(event.error);
      const activity = describe(event);
      if (!activity) return;
      if (mode === "live") draw(activity.text);
      else if (!activity.quiet && activity.text !== lastLine)
        line(activity.text);
    },
    done: clearStatus,
  };
}
