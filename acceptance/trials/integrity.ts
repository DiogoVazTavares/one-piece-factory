export type Snapshot = {
  files: Record<string, string>;
  head: string;
  index: string;
  status: string;
  refs: string[];
  stash: string;
  config: string;
};

/** Differences outside what the factory may add: its private refs and branches it created for its runs. */
export function integrity(
  before: Snapshot,
  after: Snapshot,
  factoryBranches: string[],
) {
  const ours = (line: string) =>
    line.startsWith("refs/one-piece/") ||
    factoryBranches.some(
      (branch) =>
        line.startsWith(`refs/heads/${branch} `) ||
        line.startsWith(`refs/remotes/origin/${branch} `),
    );
  const differences: string[] = [];
  const names = new Set([
    ...Object.keys(before.files),
    ...Object.keys(after.files),
  ]);
  for (const name of names)
    if (before.files[name] !== after.files[name])
      differences.push(`file ${name} changed`);
  for (const key of ["head", "index", "status", "stash", "config"] as const)
    if (before[key] !== after[key]) differences.push(`${key} changed`);
  // A run may add its own refs. No run owns a ref that existed before submission.
  for (const line of before.refs)
    if (!after.refs.includes(line))
      differences.push(`ref changed or removed: ${line}`);
  const added = after.refs.filter((line) => !before.refs.includes(line));
  for (const line of added)
    if (!ours(line)) differences.push(`ref added: ${line}`);
  return {
    intact: differences.length === 0,
    differences,
    factoryRefsAdded: added.filter(ours),
  };
}
