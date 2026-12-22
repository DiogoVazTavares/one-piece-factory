import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commandViolation,
  printsMarker,
  runsTests,
} from "../src/verification-commands.ts";

void test("validates proposed commands against the execution policy", () => {
  const protectedPaths = [
    "/Users/maintainer/.one-piece/worktrees/project-42",
    "/Users/maintainer/project",
    "/Users/maintainer/.one-piece",
  ];
  const allowed = [
    "pnpm install --frozen-lockfile",
    "node --test tests/importer.test.ts",
    "pnpm verify",
    "npm run lint:git-commit",
    "git branch --show-current",
    "git branch --list",
    "env LANG=C /usr/bin/git status",
    "git status --porcelain",
    "git diff --exit-code",
    "/usr/bin/env node -e 'process.exit(0)'",
    "cd packages/core && bun test",
    "python3 -m pytest -q tests/test_ledger.py",
    "curl -fsS https://registry.npmjs.org/ > /dev/null",
    "ghost run",
  ];
  for (const command of allowed)
    assert.equal(commandViolation(command, protectedPaths), null, command);
  const rejected: [string, string][] = [
    ["sh -c 'git push'", "writes Git metadata"],
    ["cat /usr/../etc/hosts", "outside the clean copy"],
    ["git ls-remote origin", "writes Git metadata"],
    ["/usr/bin/git push", "writes Git metadata"],
    ["git branch other", "writes Git metadata"],
    ["env LANG=C '/usr/bin/git' -C 'a b' push", "writes Git metadata"],
    ["/usr/bin/ssh host", "remote connection"],
    ["/usr/bin/sudo echo hello", "escalates privileges"],
    ["git commit -am wip", "writes Git metadata"],
    ["git -C . push origin HEAD", "writes Git metadata"],
    ["npm test && git add -A", "writes Git metadata"],
    ["git -c user.name=x commit", "writes Git metadata"],
    ["gh pr create --draft", "GitHub CLI"],
    ["sudo npm install -g pnpm", "escalates privileges"],
    ["codex exec 'fix it'", "starts Codex"],
    ["ssh git@github.com", "remote connection"],
    ["cat /Users/maintainer/project/.env", "instead of the clean copy"],
    [
      "node --test /Users/maintainer/.one-piece/worktrees/project-42/test.js",
      "instead of the clean copy",
    ],
    ["cat /etc/hosts", "outside the clean copy"],
    ["ls /tmp/cache", "outside the clean copy"],
  ];
  for (const [command, reason] of rejected)
    assert.ok(
      commandViolation(command, protectedPaths)?.includes(reason),
      command,
    );
});

void test("detects test runners and direct marker printing without treating data as commands", () => {
  for (const command of [
    "node --test x.js",
    "npm test",
    "cd tests && bun test",
    "env LANG=C python3 -m pytest",
  ]) {
    assert.equal(runsTests(command), true, command);
  }
  assert.equal(runsTests("tsc --noEmit"), false);
  assert.equal(
    printsMarker("sh -c 'echo ok 1 - imports CSV'", "imports CSV"),
    true,
  );
  assert.equal(
    printsMarker("npm test && /bin/echo 'ok 1 - imports CSV'", "imports CSV"),
    true,
  );
  assert.equal(
    printsMarker(
      "node --test --test-name-pattern='imports CSV'",
      "imports CSV",
    ),
    false,
  );
  assert.equal(commandViolation("grep 'git commit' README.md", []), null);
});
