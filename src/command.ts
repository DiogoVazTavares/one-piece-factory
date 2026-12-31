import { searchPath } from "./search-path.ts";
import { checkpoint, RunStopped, spawn } from "./supervisor.ts";

// Pass the caller's network configuration, but never checkout/repository overrides.
const ENVIRONMENT = [
  "HOME",
  "XDG_CONFIG_HOME",
  "GH_CONFIG_DIR",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "SYSTEMROOT",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SSH_AUTH_SOCK",
];

function failureReason(stderr: string, status: number): string {
  if (
    /x509:|certificate verify|certificate signed|SSL certificate problem/i.test(
      stderr,
    )
  )
    return "TLS certificate verification failed. Check your certificate configuration.";
  if (
    /proxyconnect|dial tcp|no such host|connection refused|network is unreachable|TLS handshake timeout|Could not resolve host|Connection timed out/i.test(
      stderr,
    )
  )
    return "Network connection failed. Check connectivity and proxy settings.";
  return `Command exited with status ${status}.`;
}

export type CommandOptions = {
  /** Working directory for the child; defaults to the factory's current directory. */
  cwd?: string;
  /** Local Git operations have no access to transport credentials or proxies. */
  localOnly?: boolean;
  /** Extra variables for the child, added to the allowlisted caller environment. */
  env?: Record<string, string>;
  fail: (message: string) => Error;
  /** Return a fixed diagnostic for known failures. Never include raw stderr. */
  classify: (stderr: string) => string | undefined;
};

export async function runCommand(
  command: string[],
  obstacle: string,
  timeoutMs: number,
  options: CommandOptions,
  stdin?: Uint8Array,
): Promise<string> {
  const { fail, classify } = options;
  const env: Record<string, string> = {
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of options.localOnly
    ? ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "SYSTEMROOT"]
    : ENVIRONMENT) {
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  }
  env.PATH = searchPath(process.env.PATH ?? "");
  Object.assign(env, options.env);
  let child;
  try {
    child = await spawn(command, {
      env,
      stdin: stdin ?? "ignore",
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
  } catch (error) {
    if (error instanceof RunStopped) throw error;
    const missing = (error as { code?: string }).code === "ENOENT";
    throw fail(
      `${obstacle} ${missing ? "Required executable is missing. Install Git and GitHub CLI and check PATH." : "Could not launch the required command."}`,
    );
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    checkpoint();
    if (timedOut)
      throw fail(
        `${obstacle} Command timed out after ${timeoutMs / 1000} seconds. Retry when connectivity is restored.`,
      );
    if (child.signalCode)
      throw fail(
        `${obstacle} Command terminated by signal ${child.signalCode}.`,
      );
    if (status !== 0)
      throw fail(
        `${obstacle} ${classify(stderr) ?? failureReason(stderr, status)}`,
      );
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}
