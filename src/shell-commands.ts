import { basename } from "node:path";

// Split simple shell commands, keeping quoted arguments and escaped spaces together.
// This preflight catches direct invocations. Seatbelt also covers scripts and expansions.
function* commands(line: string) {
  let args: string[] = [];
  let word = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === "\\" && quote !== "'") word += line[++i] ?? "";
    else if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (/[\s;&|()`<>]/.test(char)) {
      if (word) args.push(word);
      word = "";
      if (!/\s/.test(char) && args.length) {
        yield args;
        args = [];
      }
    } else word += char;
  }
  if (word) args.push(word);
  if (args.length) yield args;
}

function invocation(args: string[]) {
  let i = 0;
  while (i < args.length) {
    const word = args[i++]!;
    if (
      /^[A-Za-z_]\w*=/.test(word) ||
      ["!", "then", "do", "if", "else", "exec", "command", "time"].includes(
        word,
      )
    )
      continue;
    const name = basename(word);
    if (name === "env") {
      while (args[i]?.startsWith("-")) {
        const flag = args[i++];
        if (flag === "-u" || flag === "-C") i++;
      }
      continue;
    }
    return { name, args: args.slice(i) };
  }
  return null;
}

export function* invocations(
  line: string,
): Generator<{ name: string; args: string[]; words: string[] }> {
  for (const words of commands(line)) {
    const { name, args } = invocation(words) ?? { name: "", args: [] };
    yield { name, args, words };
    if (
      ["sh", "bash", "zsh", "dash"].includes(name) &&
      args[0] === "-c" &&
      args[1]
    ) {
      yield* invocations(args[1]);
    }
  }
}
