import { homedir } from "node:os";

// Redact string values before serialization so JSON escaping cannot hide credentials
// and the Markdown report is built from exactly the same public evidence.
export function publicEvidence<T>(value: T, root: string): T {
  const clean = (text: string) =>
    text
      .split(root)
      .join("<trial-root>")
      .split(homedir())
      .join("~")
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
        "[redacted]",
      )
      .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
      .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/g, "[redacted]")
      .replace(/\b(Bearer|Basic)\s+[\w./+=-]+/gi, "$1 [redacted]")
      .replace(
        /(\b[\w-]*(?:token|password|secret|api[_-]?key)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
        "$1[redacted]",
      );
  return JSON.parse(
    JSON.stringify(value, (key, item) => {
      if (
        /(?:^|[_-])(?:authorization|token|password|secret|api[_-]?key)$/i.test(
          key,
        )
      )
        return "[redacted]";
      return typeof item === "string" ? clean(item) : item;
    }),
  );
}
