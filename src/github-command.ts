export class EligibilityError extends Error {}

// Pass the caller's network configuration, but never checkout/repository overrides.
const ENVIRONMENT = [
  "PATH", "HOME", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "SYSTEMROOT", "TMPDIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "SSH_AUTH_SOCK",
];

function failureReason(stderr: string, status: number): string {
  // Match known categories; never interpolate subprocess text, URLs or credentials.
  if (/rate limit|rate_limit|secondary rate/i.test(stderr)) return "GitHub rate limit reached. Retry after the limit resets.";
  if (/HTTP 401\b|Bad credentials|authentication required|gh auth login/i.test(stderr)) return "GitHub authentication failed. Run gh auth status.";
  if (/HTTP 404\b/.test(stderr)) return "Resource unavailable: it does not exist or your account cannot access it.";
  if (/HTTP 403\b/.test(stderr)) return "GitHub denied access. Check repository permissions with gh auth status.";
  if (/x509:|certificate verify|certificate signed|SSL certificate problem/i.test(stderr)) return "TLS certificate verification failed. Check your certificate configuration.";
  if (/proxyconnect|dial tcp|no such host|connection refused|network is unreachable|TLS handshake timeout|Could not resolve host|Connection timed out/i.test(stderr)) return "Network connection failed. Check connectivity and proxy settings.";
  if (/could not read Username|Authentication failed|Permission denied \(publickey/i.test(stderr)) return "Git authentication failed. Check the remote's credentials.";
  if (/Repository not found|does not appear to be a git repository|repository .* does not exist/i.test(stderr)) return "Git remote unavailable: it does not exist or your account cannot access it.";
  return `Command exited with status ${status}.`;
}

export type CommandOptions = {
  /** Working directory for the child; defaults to the factory's current directory. */
  cwd?: string;
  /** Extra variables for the child, added to the allowlisted caller environment. */
  env?: Record<string, string>;
  /** Builds the error thrown on failure. Messages never contain subprocess output. */
  fail?: (message: string) => Error;
};

export async function readCommand(command: string[], obstacle: string, timeoutMs = 30_000, options: CommandOptions = {}): Promise<string> {
  const fail = options.fail ?? (message => new EligibilityError(message));
  const env: Record<string, string> = { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ENVIRONMENT) {
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  }
  Object.assign(env, options.env);
  let child;
  try {
    child = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", ...(options.cwd ? { cwd: options.cwd } : {}) });
  } catch (error) {
    const missing = (error as { code?: string }).code === "ENOENT";
    throw fail(`${obstacle} ${missing ? "Required executable is missing. Install Git and GitHub CLI and check PATH." : "Could not launch the required command."}`);
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (timedOut) throw fail(`${obstacle} Command timed out after ${timeoutMs / 1000} seconds. Retry when connectivity is restored.`);
    if (child.signalCode) throw fail(`${obstacle} Command terminated by signal ${child.signalCode}.`);
    if (status !== 0) throw fail(`${obstacle} ${failureReason(stderr, status)}`);
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}
