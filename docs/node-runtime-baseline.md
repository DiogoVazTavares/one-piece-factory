# Node migration baseline

## Node smoke from a clean checkout

Put Node.js 26.15.1 and pnpm 12.30.1 on a PATH that excludes Bun. Run from a
fresh checkout with no dependency directory. pnpm is available as a standalone
binary for macOS and Linux. [pnpm installation](https://pnpm.io/installation)

```sh
export PATH="/absolute/path/to/node-v26.15.1/bin:/absolute/path/to/pnpm/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if command -v bun >/dev/null 2>&1; then exit 1; fi
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm run typecheck:node-smoke
pnpm run test:node-smoke
pnpm exec tsc -p tsconfig.node-smoke.json --noEmit false --outDir dist/node-smoke
node --test dist/node-smoke/tests/*.test.js
```

`.github/workflows/checks.yml` runs the install, typecheck and tests on Linux and macOS
with Bun absent. These test files run on both Bun and Node:

- `tests/supervisor.test.ts` covers launches, streams, stops and descendant cleanup.
- `tests/restart-detection.test.ts` covers owner liveness and restarting after the
  factory process is killed.
- `tests/verification-commands.test.ts` covers the command classifier.
- `tests/cli-runtime.test.ts` runs the whole CLI with a scripted Codex and GitHub CLI: a normal
  turn, a resumed correction, startup failure, quota, publication retries, Codex settings, and
  target projects with and without Bun.
- `tests/github-command.test.ts` covers launch failures, timeouts and executable lookup.

The two cases in `tests/verification-commands.test.ts` run on Bun and Node.
Under Node they exercise the verification command classifier, its relative
import of the shell tokenizer, and the tokenizer's `node:path` import.
The smoke typecheck covers these tests and all of `src` with Node types only.
The emitted test runs against the same code with `.js` import specifiers.
To exercise the install layout, put the emitted tree and the ESM package
manifest under a temporary consumer's `node_modules` and run the test from
that consumer directory.

```sh
consumer=$(mktemp -d)
package="$consumer/node_modules/one-piece-factory"
mkdir -p "$package"
cp -R dist/node-smoke/. "$package/"
cp package.json "$package/"
(cd "$consumer" && node node_modules/one-piece-factory/tests/verification-commands.test.js)
```

## Existing checks and discovery

In a separate checkout with Bun 1.3.10 and Node available for developer tools,
run the same TypeScript checks as `.github/workflows/checks.yml`.
Keep live Codex tests off for this baseline.

```sh
bun install --frozen-lockfile
env -u ONE_PIECE_LIVE_CODEX bun run check
git ls-files 'tests/*.test.ts' 'acceptance/trials/*.test.ts' 'acceptance/tests/test_*.py'
```

- `bun run check` runs TypeScript type checking, Prettier, ESLint and Bun test
  discovery. Discovery covers 22 factory test files and
  `acceptance/trials/trials.test.ts` (9 offline harness cases).
- `tests/live-codex.test.ts` contains one offline case and four live cases.
  Run the latter with
  `ONE_PIECE_LIVE_CODEX=1 bun test tests/live-codex.test.ts` on macOS with a
  resolvable, signed-in native Codex CLI. `ONE_PIECE_LIVE_MODEL` optionally
  overrides the model.
- Two cases require Darwin (`bun-probe` and `supervisor`). Another 12 require
  Darwin with a resolvable native Codex CLI (`bun-probe`, `execution-policy`,
  `handoff`, and `verify`). Linux normally skips these 14 and the four live
  cases. macOS with native Codex and live tests disabled skips four.
- `.github/workflows/acceptance.yml` runs the Python 3.12 fixture baseline below.
  The one harness case in `acceptance/tests/test_setup.py` invokes the Python
  ledger suite in disposable clones of `acceptance/template`.

```sh
python3.12 -m pip install ruff==0.17.8
python3.12 -m ruff check acceptance
python3.12 -m ruff format --check acceptance
python3.12 -m unittest discover -s acceptance/tests -v
```

## Bun dependency inventory

| Area                             | Factory dependency to migrate                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process supervision and liveness | Ported in #61. `src/supervisor.ts` and `src/liveness.ts` use `node:child_process`. `src/descendants.ts` calls Darwin `libproc` through Koffi.                                                                                                                                                                                                                                     |
| Factory CLI and agent            | Ported in #62. `src` has no Bun API left. Settings are parsed with smol-toml and the rest uses Node built-ins. The launcher still starts the CLI with Bun until #51.                                                                                                                                                                                                              |
| Factory tests and support        | The other 17 factory test files import `bun:test`. The scripted Codex and GitHub CLI in `tests/support.ts` run on either runtime. Fixtures use its assertions, hooks and spies, plus Bun spawning, sleeps, file reads and writes, globbing, executable lookup and `import.meta.dir`. Some use `process.execPath` with Bun flags in shebangs or inline scripts that call Bun APIs. |
| Controlled trials                | `acceptance/trials` uses Bun subprocesses, a `FileSink`, synchronous sleeps, file reads, argv and `import.meta.dir`. The harness and tests launch TypeScript through Bun, including the generated shell shims.                                                                                                                                                                    |
| Launch and checks                | `bin/one-piece` resolves package-manager symlinks before running `bun --no-env-file`. `package.json`, `bun.lock`, the main `tsconfig.json` and `.github/workflows/checks.yml` define the current Bun engine, install, types and checks.                                                                                                                                           |

`src/bun-probe.ts` deliberately runs Bun inside **target repositories** that
declare it. Its probe tests include real Bun invocations, including sites
that currently obtain the Bun binary from the test runner's `process.execPath`.
Preserve the target probe and resolve Bun explicitly when porting those cases.
Bun command strings in handoffs, verification and evidence tests are target data.
`src/verification-commands.ts` recognizes Bun test commands and
`src/verification-evidence.ts` normalizes their timing output as target support.
The Python acceptance template is a separate target fixture.
