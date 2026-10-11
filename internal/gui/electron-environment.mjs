export function electronSpawnEnvironment(source = process.env) {
  const env = { ...source };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export function electronWindowArguments(hostPath, options) {
  // Keep application options after Electron's switch boundary. Windows rejects
  // additional arguments following a URL before this boundary (CVE-2018-1000006).
  return [hostPath, "--", ...options];
}
