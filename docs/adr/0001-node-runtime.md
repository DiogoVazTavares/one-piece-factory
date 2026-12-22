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
for Seatbelt enforcement. Linux CI exercises the portable paths. The current
dependency lockfile requires no native add-on build, compiler or node-gyp at install
time. Darwin descendant tracking currently uses Bun FFI and the system
`libproc`. [#61](https://github.com/DiogoVazTavares/one-piece-factory/issues/61)
owns the replacement and its packaging requirements.
[Node.js supported platforms](https://github.com/nodejs/node/blob/v26.x/BUILDING.md#platform-list)

Use ESM with `"type": "module"` and TypeScript's `NodeNext` resolution for the
Node path. Write explicit `.ts` extensions for relative TypeScript imports,
`node:` specifiers for built-ins, and `import type` or inline `type` for
type-only imports. Use erasable syntax, enforced by `erasableSyntaxOnly` and
`verbatimModuleSyntax` in the strict smoke typecheck. In the remaining port,
replace constructor parameter properties in `supervisor.ts`, `run-store.ts`,
`implement.ts`, and `publish.ts` with fields and assignments. Use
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

See the [runtime baseline](../node-runtime-baseline.md) for reproduction and
the remaining Bun dependencies.
