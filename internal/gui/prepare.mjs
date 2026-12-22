// Prepares a Linux or macOS checkout: npm dependencies, the TypeScript build, and Electron's binary.
// posix-runtime.mjs calls ensureBuild() on Start; DevRelay.sh runs this file before any window exists.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const guiDir = path.dirname(fileURLToPath(import.meta.url));
const internalRoot = path.resolve(guiDir, "..");
const stateDir = path.join(internalRoot, ".devrelay");

async function exists(filePath) { try { await access(filePath); return true; } catch { return false; } }

async function sourceFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const current = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(current));
    else if (entry.isFile() && current.endsWith(".ts")) files.push(current);
  }
  return files;
}

// The GUI runs Electron from node_modules, and `npm ci` deletes it. Adopt an existing install
// until a lockfile hash has been recorded; a later lockfile change still reinstalls.
export function shouldInstall({ hasNodeModules, recordedHash, lockHash }) {
  return !hasNodeModules || (recordedHash ?? lockHash) !== lockHash;
}

export async function ensureStartupSplash({
  platform = process.platform,
  root = internalRoot,
  state = stateDir,
  log = () => {}
} = {}) {
  if (platform !== "darwin" && platform !== "linux") return false;
  const sourcePath = path.join(root, "gui", "splash", platform === "darwin" ? "macos-splash.m" : "linux-splash.c");
  const binDir = path.join(state, "bin");
  const outPath = path.join(binDir, "devrelay-splash");
  const [srcStat, outStat] = await Promise.all([
    stat(sourcePath).catch(() => null),
    stat(outPath).catch(() => null)
  ]);
  if (!srcStat) return false;
  if (outStat && outStat.mtimeMs >= srcStat.mtimeMs) return true;
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  const compiler = platform === "darwin" ? "clang" : "cc";
  const args = platform === "darwin"
    ? ["-Os", "-fobjc-arc", "-framework", "Cocoa", sourcePath, "-o", outPath]
    : ["-Os", sourcePath, "-o", outPath, "-ldl"];
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(compiler, args, { cwd: root, stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${compiler} exited with code ${code}`)));
    });
    return true;
  } catch {
    log("Skipping native startup splash build (compiler unavailable).");
    return false;
  }
}

export async function ensureBuild({ log, run, force = false }) {
  const entryPath = path.join(internalRoot, "dist", "src", "main.js");
  const statePath = path.join(stateDir, "launcher-state.json");
  const lockPath = path.join(internalRoot, "package-lock.json");
  const [stateRaw, hasNodeModules, lockStat, entryStat] = await Promise.all([
    readFile(statePath, "utf8").catch(() => null),
    exists(path.join(internalRoot, "node_modules")),
    stat(lockPath).catch(() => null),
    stat(entryPath).catch(() => null)
  ]);
  let state = {};
  if (stateRaw) { try { state = JSON.parse(stateRaw) ?? {}; } catch {} }

  const lockUnchanged = Boolean(
    lockStat &&
    typeof state.packageLockHash === "string" &&
    state.packageLockHash &&
    state.packageLockSize === lockStat.size &&
    state.packageLockMtimeMs === lockStat.mtimeMs
  );
  let lockHash = "missing";
  if (lockUnchanged) {
    lockHash = state.packageLockHash;
  } else if (lockStat) {
    try { lockHash = createHash("sha256").update(await readFile(lockPath)).digest("hex"); } catch {}
  }

  let didInstallOrBuild = false;
  if (force || shouldInstall({ hasNodeModules, recordedHash: state.packageLockHash, lockHash })) {
    log("Installing npm dependencies...");
    await run("npm", ["ci"]);
    didInstallOrBuild = true;
  }
  const inputs = [path.join(internalRoot, "package.json"), path.join(internalRoot, "tsconfig.json"), ...await sourceFiles(path.join(internalRoot, "src"))];
  let stale = force || !entryStat;
  if (!stale) {
    const stats = await Promise.all(inputs.map((file) => stat(file).catch(() => null)));
    stale = stats.some((inputStat) => inputStat && inputStat.mtimeMs > entryStat.mtimeMs);
  }
  if (stale) {
    log("Building DevRelay...");
    await run("npm", ["run", "build"]);
    didInstallOrBuild = true;
  }
  if (didInstallOrBuild || !lockUnchanged || state.packageLockHash !== lockHash) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const nextState = {
      packageLockHash: lockHash,
      ...(lockStat ? { packageLockSize: lockStat.size, packageLockMtimeMs: lockStat.mtimeMs } : {}),
      lastPreparedAt: new Date().toISOString()
    };
    await writeFile(statePath, `${JSON.stringify(nextState, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  }
  await ensureStartupSplash({ log });
}

export async function guiIsRunning() {
  if (process.env.DEVRELAY_SKIP_RUNNING_CHECK === "1") return false;
  for (const url of ["http://127.0.0.1:7318/api/state", "http://127.0.0.1:7319/api/progress"]) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(700) })).ok) return true;
    } catch {}
  }
  return false;
}

function notify(message) {
  const [file, args] = process.platform === "darwin"
    ? ["osascript", ["-e", `display notification ${JSON.stringify(message)} with title "DevRelay"`]]
    : ["notify-send", ["DevRelay", message]];
  const child = spawn(file, args, { stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

function runInherited(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: internalRoot, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${file} ${args.join(" ")} exited with code ${code}.`)));
  });
}

// Exit codes for DevRelay.sh: 0 ready, 3 a DevRelay window already owns node_modules, 1 failed.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    if (await guiIsRunning()) process.exit(3);
    let notified = false;
    const log = (message) => {
      console.log(message);
      if (!notified) { notified = true; notify("Preparing DevRelay. The first start can take a few minutes."); }
    };
    await ensureBuild({ log, run: runInherited, force: process.env.DEVRELAY_FORCE_PREPARE === "1" });
    if (!await exists(path.join(internalRoot, "node_modules", "electron", "dist"))) log("Downloading Electron...");
    // Electron downloads its binary on first require; do it here instead of while a window is expected.
    createRequire(import.meta.url)("electron");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
