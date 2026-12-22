// Linux and macOS counterpart of scripts/Update-DevRelayFromRelease.ps1, with the same policy: only the
// latest published GitHub Release is followed, and only a clean official checkout is fast-forwarded to it.
// DevRelay.sh runs this file before gui/prepare.mjs, so an update is installed and built before any window opens.
import { spawn } from "node:child_process";
import { constants, realpathSync } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guiIsRunning } from "./prepare.mjs";

export const OFFICIAL_ORIGINS = Object.freeze([
  "https://github.com/uniunigoduni/DevRelay.git",
  "https://github.com/uniunigoduni/DevRelay",
  "git@github.com:uniunigoduni/DevRelay.git",
  "git@github.com:uniunigoduni/DevRelay",
  "ssh://git@github.com/uniunigoduni/DevRelay.git",
  "ssh://git@github.com/uniunigoduni/DevRelay"
]);
export const LATEST_RELEASE_URL = "https://api.github.com/repos/uniunigoduni/DevRelay/releases/latest";

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tempRef = "refs/devrelay-update/latest";
// What `git rev-parse --local-env-vars` lists: variables that point git at another repository. A launch from
// a Git hook or another repository's shell must still inspect and update this checkout.
const repositoryEnv = ["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR"];

async function exists(filePath, mode) { try { await access(filePath, mode); return true; } catch { return false; } }

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of repositoryEnv) delete env[name];
  return env;
}

// No terminal (detached on POSIX, hidden on Windows), so neither git nor ssh can wait for input; a stuck command is stopped.
function run(file, args, { env, timeoutMs, allowFailure = false, label = [file, ...args].join(" ") }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 || (allowFailure && !timedOut)) { resolve({ code, stdout: stdout.trim() }); return; }
      const output = `${stdout} ${stderr}`.trim().replace(/\s+/g, " ");
      reject(new Error(timedOut ? `${label} did not finish within ${timeoutMs} ms.` : `${label} failed with exit code ${code}: ${output}`));
    });
  });
}

// macOS ships /usr/bin/git as a stub that opens an install dialog until the Command Line Tools are installed.
// That stub counts as missing Git, so a launch never raises the dialog just to check for an update.
async function gitIsMacStub(env, timeoutMs) {
  if (process.platform !== "darwin") return false;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !await exists(path.join(dir, "git"), constants.X_OK)) continue;
    if (path.join(dir, "git") !== "/usr/bin/git") return false;
    return (await run("xcode-select", ["-p"], { env, timeoutMs, allowFailure: true }).catch(() => ({ code: 1 }))).code !== 0;
  }
  return false;
}

// Same file and fields as Write-UpdateState in the PowerShell updater; the GUI shows it as an [Update] log line.
async function writeState(stateDir, status, message, { tag, fromCommit, toCommit, updated = false } = {}) {
  const state = { checkedAt: new Date().toISOString(), status, updated, message };
  if (tag) state.tag = tag;
  if (fromCommit) state.fromCommit = fromCommit;
  if (toCommit) state.toCommit = toCommit;
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(stateDir, "update-state.json"), `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {}
  return state;
}

// Never throws: every outcome, including failures, is returned and recorded so the launch can continue.
export async function updateFromRelease({ projectRoot = defaultProjectRoot, stateDir, dryRun = false, officialOrigins = OFFICIAL_ORIGINS, fetchImpl = globalThis.fetch, gitTimeoutMs = 60000 } = {}) {
  const finish = (status, message, details) => writeState(stateDir ?? path.join(projectRoot, "internal", ".devrelay"), status, message, details);
  const env = gitEnv();
  const git = (args, options = {}) => run("git", ["-C", projectRoot, ...args], { env, timeoutMs: gitTimeoutMs, label: `git ${args.join(" ")}`, ...options });
  const gitMissing = () => finish("skipped", "Git is not available; release update check skipped.");
  try {
    if (!await exists(path.join(projectRoot, ".git"))) return await finish("skipped", "Automatic release updates require a Git checkout.");
    if (await gitIsMacStub(env, gitTimeoutMs)) return await gitMissing();

    if (!officialOrigins.includes((await git(["remote", "get-url", "origin"])).stdout)) {
      return await finish("skipped", "Origin is not the official DevRelay repository; automatic update skipped.");
    }
    if ((await git(["status", "--porcelain"])).stdout) return await finish("skipped", "Working tree is not clean; automatic update skipped.");

    let release;
    try {
      const response = await fetchImpl(LATEST_RELEASE_URL, {
        headers: { "User-Agent": "DevRelay-Updater", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" },
        signal: AbortSignal.timeout(4000)
      });
      if (response.status === 404) return await finish("none", "No published GitHub Release is available yet; continuing without an update.");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      release = await response.json();
    } catch {
      return await finish("unavailable", "Latest release could not be checked; continuing without an update.");
    }

    const tag = typeof release?.tag_name === "string" ? release.tag_name.trim() : "";
    if (!tag) return await finish("unavailable", "Latest release did not provide a tag; continuing without an update.");
    if (release.draft || release.prerelease) return await finish("skipped", "Latest API result is not a published full release; update skipped.", { tag });
    if ((await git(["check-ref-format", `refs/tags/${tag}`], { allowFailure: true })).code !== 0) {
      return await finish("error", "Latest release tag is not a valid Git ref; update skipped safely.", { tag });
    }

    const head = (await git(["rev-parse", "HEAD"])).stdout;
    if (dryRun) return await finish("checked", "Latest published release found. Dry run did not fetch or modify refs.", { tag, fromCommit: head });

    const localTag = await git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], { allowFailure: true });
    if (localTag.code === 0 && localTag.stdout && localTag.stdout === head) {
      return await finish("current", "Already on the latest published release.", { tag, fromCommit: head, toCommit: head });
    }

    try {
      await git(["update-ref", "-d", tempRef], { allowFailure: true });
      await git(["fetch", "--quiet", "origin", `refs/tags/${tag}:${tempRef}`]);
      const releaseCommit = (await git(["rev-list", "-n", "1", tempRef])).stdout;
      if (!releaseCommit) throw new Error("Release tag did not resolve to a commit.");
      const commits = { tag, fromCommit: head, toCommit: releaseCommit };
      if (head === releaseCommit) return await finish("current", "Already on the latest published release.", commits);
      if ((await git(["merge-base", "--is-ancestor", head, releaseCommit], { allowFailure: true })).code !== 0) {
        return await finish("skipped", "Current checkout is ahead of or diverged from the latest release; no downgrade or non-fast-forward update was attempted.", commits);
      }
      await git(["merge", "--ff-only", releaseCommit]);
      return await finish("updated", "Updated to the latest published release.", { ...commits, updated: true });
    } finally {
      await git(["update-ref", "-d", tempRef], { allowFailure: true }).catch(() => {});
    }
  } catch (error) {
    if (error?.code === "ENOENT" && error.syscall === "spawn git") return await gitMissing();
    return await finish("error", `Release update failed safely: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Exit codes for DevRelay.sh: 0 checked (whatever the outcome), 3 a DevRelay window already owns this checkout.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (await guiIsRunning()) process.exit(3);
  const dryRun = process.argv.includes("--dry-run");
  const state = await updateFromRelease({ dryRun });
  console.log(dryRun ? JSON.stringify(state) : `Release update: ${state.status}: ${state.message}${state.tag ? ` (${state.tag})` : ""}`);
}
