import { onTestFinished } from "bun:test";

/** Scope discovery to the fixture, even when the caller has selected an installation. */
export function setCodexOverride(path?: string) {
  const previous = process.env.ONE_PIECE_CODEX_PATH;
  function set(value: string | undefined) {
    if (value === undefined) delete process.env.ONE_PIECE_CODEX_PATH;
    else process.env.ONE_PIECE_CODEX_PATH = value;
  }
  onTestFinished(() => set(previous));
  set(path);
}
