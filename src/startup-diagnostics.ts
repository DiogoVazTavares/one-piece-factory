import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { printable } from "./printable.ts";

export const TAIL_LIMIT = 16_384;
const omitted = "[earlier stderr omitted]\n";

// Drop credential-bearing lines as a whole, including quoted values with spaces.
const sensitive =
  /authorization|cookie|bearer\s|password|passwd|secret|credential|(?:api|private)[ _-]?key|token|\b(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]+/i;

function redactLine(line: string) {
  const text = line.replace(/\b[\w+.-]+:\/\/\S+/g, "[url]");
  if (sensitive.test(text) || /\b[A-Z_][A-Z_0-9]*=/.test(text))
    return "[redacted]";
  return text.replace(/[\w+/=-]{32,}/g, "[redacted]");
}

export function sanitizeStartupDiagnostics(stderr: string, user: string) {
  if (!stderr.trim()) return "Codex wrote no diagnostics to stderr.\n";

  // The cut may be in the middle of a credential, after its identifying prefix.
  const truncated = stderr.length > TAIL_LIMIT;
  let text = printable(stripVTControlCharacters(stderr));
  if (truncated) text = text.replace(/^[^\n]*/, "");
  const clean = text
    .replace(
      /-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g,
      "[redacted]",
    )
    .replace(/^[\s\S]*?-----END [^-]+-----/, "[redacted]")
    .replaceAll(user, "~")
    .split("\n")
    .map(redactLine)
    .join("\n")
    .trim();

  // Bound the file in bytes as well as the decoded input in characters.
  const bytes = Buffer.from(clean + "\n");
  if (bytes.length > TAIL_LIMIT - omitted.length) {
    const tail = bytes.subarray(omitted.length - TAIL_LIMIT);
    return omitted + tail.subarray(tail.indexOf(10) + 1).toString();
  }
  return (truncated ? omitted : "") + bytes.toString();
}

export async function saveStartupDiagnostics(
  directory: string,
  stderr: string,
  user: string,
) {
  const path = join(directory, "diagnostics.log");
  await writeFile(path, sanitizeStartupDiagnostics(stderr, user), {
    flag: "wx",
    mode: 0o600,
  });
  return path;
}
