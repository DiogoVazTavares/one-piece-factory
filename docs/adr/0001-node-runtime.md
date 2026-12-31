# 0001. Node.js runtime and TypeScript execution

Use **Node.js 26 LTS (Lithium)** and **pnpm 12** for the factory migration.
The reproducible baseline is Node **26.15.1**, pnpm **12.30.1**, and
TypeScript **5.9.3**. Node 26 matches the major used by the initial probe in
[#51](https://github.com/DiogoVazTavares/one-piece-factory/issues/51). It provides
native TypeScript type stripping and the built-in test runner, and lets the
migration keep the Node 26 declarations already used by the Bun typecheck.
The `packageManager` field pins pnpm. Development and CI can use
`pnpm install --frozen-lockfile` with the checked-in `pnpm-lock.yaml` for
repeatable installs. The current `bun.lock` serves the Bun checks through
the cutover in #51.
[Node.js release archive](https://nodejs.org/en/download/archive/v26.15.1)

Use the official binaries on supported macOS 13.5+ (arm64 or x64) and
glibc-based Linux (arm64 or x64, kernel 4.18+, glibc 2.28+, libstdc++
with `GLIBCXX_3.4.25`, and the `libatomic` runtime). macOS remains the platform
for Seatbelt enforcement. Linux CI exercises the portable paths. Installing the
locked dependencies requires no native add-on build, compiler or node-gyp. Darwin
descendant tracking loads a prebuilt add-on, described below.
[Node.js supported platforms](https://github.com/nodejs/node/blob/v26.x/BUILDING.md#platform-list)

Use ESM with `"type": "module"` and TypeScript's `NodeNext` resolution for the
Node path. Write explicit `.ts` extensions for relative TypeScript imports,
`node:` specifiers for built-ins, and `import type` or inline `type` for
type-only imports. Use erasable syntax, enforced by `erasableSyntaxOnly` and
`verbatimModuleSyntax` in the strict smoke typecheck, which covers all of `src`
with Node types only, so a Bun API there fails the check. Import JSON with
`with { type: "json" }`. Use
`import.meta.dirname` for Bun's `import.meta.dir` when migrating fixtures.
[Node.js TypeScript rules](https://nodejs.org/api/typescript.html)

Development and CI run source tests with `node --test` and check types with
`tsc --noEmit` in a separate step. For the installed CLI, emit JavaScript ESM
from the same sources using `rewriteRelativeImportExtensions`. Point the
launcher at the emitted JavaScript and keep paths relative to the installed
package. Node's default type stripping rejects TypeScript under `node_modules`.
[#51](https://github.com/DiogoVazTavares/one-piece-factory/issues/51) will
wire the build into packaging and exercise the installed launcher from a
different working directory.
[Node.js TypeScript in dependencies](https://nodejs.org/api/typescript.html#type-stripping-in-dependencies)

## Darwin process identity

The factory must recognize its own detached processes and never signal a process that
reused one of their PIDs. Darwin's `libproc` provides what this needs. Every process has a
unique ID that the kernel never reuses, and it keeps the unique ID of its original parent
after launchd adopts it. `ps` reports neither, and its start times only resolve to a second.

Node has no public API for `libproc`, so `src/descendants.ts` calls it through
[Koffi](https://koffi.dev/), pinned to **3.5.0** as a runtime dependency.

- Koffi installs a prebuilt Node-API binary for each supported platform as an optional
  package. `pnpm-workspace.yaml` disables its install script, which would only compile from
  source. Installs must not omit optional dependencies.
- It runs on Node and on Bun 1.3, which still launches the factory until #51. Bun aborts when
  Koffi finalizes a collected library handle, so the module keeps the handle.
- Only macOS loads it. Linux reads the same facts from `/proc`: PID, parent, group and start
  time from one read of `stat`, and the inherited launch marker from `environ`.

`node:ffi` would avoid the dependency, but it is experimental in Node 26, needs
`--experimental-ffi` and does not exist in Bun. Reconsider it when it is stable. A C helper
or a custom add-on would need a compiler at install time or prebuilt binaries of our own.

## Codex settings and session records

`src/agent.ts` reads the model and effort from the user's `config.toml`. Node has no TOML
parser, so [smol-toml](https://github.com/squirrelchat/smol-toml) is pinned to **1.9.1** as a
runtime dependency. It has no dependencies or install script and implements TOML 1.x, including
the dates that Bun 1.3 rejects. It also rejects unquoted strings, which Bun accepted and Codex
does not. The factory asks for big integers only when needed, so an unrelated 64-bit setting
does not stop a run.

Everything else uses Node built-ins: `readdir` and `createReadStream` find and stream session
records, `node:timers/promises` paces publication retries, and `process.argv` supplies the
arguments. A glob package would add nothing to one fixed file name pattern.

## Executable lookup

Node resolves an empty or relative `PATH` entry against the child's working directory, which can
be the agent's worktree. `src/search-path.ts` keeps only absolute entries, for the factory's own
Git and GitHub commands as well as the sandbox, and falls back to the system directories.

See the [runtime baseline](../node-runtime-baseline.md) for reproduction and
the remaining Bun dependencies.
