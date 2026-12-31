import { delimiter, isAbsolute } from "node:path";

const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The absolute directories in `path`. Node resolves a relative or empty entry against the
 * child's working directory, where repository-controlled code could stand in for a command.
 */
export function searchDirectories(path = process.env.PATH ?? ""): string[] {
  return path.split(delimiter).filter(isAbsolute);
}

/** `path` with only its absolute directories, or the system's when it has none. */
export function searchPath(path?: string): string {
  return searchDirectories(path).join(delimiter) || SYSTEM_PATH;
}
