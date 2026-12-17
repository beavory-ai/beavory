// Only what shells and common tools need to start; secrets stay with the host.
const BASE_VARIABLES = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR"];

/** The host variables a local sandbox passes to every command. */
export function baseEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of BASE_VARIABLES)
    if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}
