// Fast-path Windows desktop bootstrapper invoked directly by DevRelay.exe when node.exe is available.
// Avoids spawning PowerShell 5.1 for the normal warm-start path while preserving single-instance checks,
// release updates, build/integrity verification, setup-state checks, and launcher logging.
// Exit codes:
//   0  - DevRelay GUI controller is ready (or setup wizard closed before completion)
//   20 - Handled via test dialog log (DEVRELAY_BOOTSTRAP_NO_DIALOG=1)
//   21 - Fall back to Bootstrap-DevRelayGui.ps1 (missing/old Node/npm, missing files, damaged deps, errors)
//   22 - GUI controller is already running (DevRelay.exe shows Information dialog)
//   23 - Setup wizard is already running (DevRelay.exe shows Information dialog)
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { appendFile, access, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBuild } from "./prepare.mjs";
import { updateFromRelease } from "./release-update.mjs";
import { ensureSetupState } from "./setup/setup-state.mjs";

const DIALOG_HANDLED_EXIT_CODE = 20;
const FALLBACK_TO_POWERSHELL_EXIT_CODE = 21;
const ALREADY_RUNNING_GUI_EXIT_CODE = 22;
const ALREADY_RUNNING_SETUP_EXIT_CODE = 23;
const MIN_NODE_MAJOR = 20;

const guiDir = path.dirname(fileURLToPath(import.meta.url));
const internalRoot = path.resolve(guiDir, "..");
const projectRoot = path.resolve(internalRoot, "..");
const stateDir = path.join(internalRoot, ".devrelay");
const logPath = path.join(stateDir, "launcher.log");
const fallbackLogPath = path.join(os.tmpdir(), "devrelay-launcher.log");
const guiScript = path.join(guiDir, "devrelay-gui.mjs");
const setupWizardScript = path.join(guiDir, "setup", "setup-wizard.mjs");
const updateScriptPath = path.join(internalRoot, "scripts", "Update-DevRelayFromRelease.ps1");

const guiPort = /^\d+$/.test(process.env.DEVRELAY_BOOTSTRAP_GUI_PORT ?? "")
  ? Number(process.env.DEVRELAY_BOOTSTRAP_GUI_PORT)
  : 7318;
const setupPort = /^\d+$/.test(process.env.DEVRELAY_BOOTSTRAP_SETUP_PORT ?? "")
  ? Number(process.env.DEVRELAY_BOOTSTRAP_SETUP_PORT)
  : 7319;

let activeLogPath = logPath;

function closeStartupSplash() {
  const signalFile = process.env.DEVRELAY_SPLASH_CLOSE_FILE;
  if (!signalFile) return;
  try { writeFileSync(signalFile, "close\n", "utf8"); } catch {}
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function ensureStateDir() {
  try {
    await mkdir(stateDir, { recursive: true });
    activeLogPath = logPath;
    return true;
  } catch {
    activeLogPath = fallbackLogPath;
    return false;
  }
}

async function writeBootstrapLog(level, message) {
  const line = `${new Date().toISOString()} [${String(level).toUpperCase()}] ${message}\r\n`;
  const targets = activeLogPath === fallbackLogPath ? [fallbackLogPath] : [activeLogPath, fallbackLogPath];
  for (const target of targets) {
    try {
      await mkdir(path.dirname(target), { recursive: true });
      const info = await stat(target).catch(() => null);
      if (info && info.size > 1048576) {
        const backup = `${target}.1`;
        await rm(backup, { force: true }).catch(() => {});
        await rename(target, backup).catch(() => {});
      }
      await appendFile(target, line, "utf8");
      activeLogPath = target;
      return;
    } catch {}
  }
}

async function isPortListening(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", (error) => resolve(error?.code === "EADDRINUSE"));
    probe.once("listening", () => { probe.close(() => resolve(false)); });
    probe.listen(port, "127.0.0.1");
  });
}

async function testLocalHttpOk(port, pathname) {
  if (!(await isPortListening(port))) return false;
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.once("error", () => resolve(false));
    req.once("timeout", () => { req.destroy(); resolve(false); });
  });
}

async function recordNoDialogEntry({ title, buttons, icon, message }) {
  const dialogLog = process.env.DEVRELAY_BOOTSTRAP_DIALOG_LOG;
  if (!dialogLog) return;
  try {
    const entry = JSON.stringify({
      at: new Date().toISOString(),
      title,
      buttons,
      icon,
      message
    });
    await appendFile(dialogLog, `${entry}\r\n`, "utf8");
  } catch {}
}

async function handleAlreadyRunning(kind, port) {
  const headline = kind === "setup"
    ? `DevRelay Connection Setup is already running on 127.0.0.1:${port}.`
    : `DevRelay is already running on 127.0.0.1:${port}.`;
  const message = [
    headline,
    "",
    "If you do not see the window, it may be minimized, on another desktop, or running in another session (such as a background or SSH session). Close the existing DevRelay process and try again.",
    "",
    `Log: ${activeLogPath}`
  ].join("\r\n");
  await writeBootstrapLog("INFO", headline);
  if (process.env.DEVRELAY_BOOTSTRAP_NO_DIALOG === "1") {
    await writeBootstrapLog("DIALOG", `DevRelay (OK/Information): ${message.replace(/\r?\n/g, " | ")}`);
    await recordNoDialogEntry({ title: "DevRelay", buttons: "OK", icon: "Information", message });
    process.exit(DIALOG_HANDLED_EXIT_CODE);
  }
  process.exit(kind === "setup" ? ALREADY_RUNNING_SETUP_EXIT_CODE : ALREADY_RUNNING_GUI_EXIT_CODE);
}

async function findNpmCmd() {
  const pathEnv = process.env.PATH || process.env.Path || "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = path.join(dir, "npm.cmd");
    if (await exists(candidate)) return candidate;
  }
  return null;
}

async function hasAllRequiredFiles() {
  const required = [
    "scripts/DevRelay-Launcher.ps1",
    "gui/devrelay-gui.mjs",
    "gui/setup/setup-state.mjs",
    "gui/setup/setup-wizard.mjs",
    "gui/electron-host.cjs",
    "package.json",
    "package-lock.json"
  ];
  const results = await Promise.all(required.map((rel) => exists(path.join(internalRoot, rel))));
  return results.every(Boolean);
}

async function checkRuntimeIntegrity() {
  if (!(await exists(path.join(internalRoot, "dist", "src", "main.js")))) return false;
  let pkg;
  try {
    pkg = JSON.parse(await readFile(path.join(internalRoot, "package.json"), "utf8"));
  } catch {
    return false;
  }
  const deps = Object.keys(pkg.dependencies || {});
  const depChecks = await Promise.all(
    deps.map((name) => exists(path.join(internalRoot, "node_modules", ...name.split("/"), "package.json")))
  );
  if (!depChecks.every(Boolean)) return false;
  try {
    const req = createRequire(path.join(internalRoot, "package.json"));
    const electronPath = req("electron");
    if (typeof electronPath !== "string" || !electronPath || !(await exists(electronPath))) return false;
  } catch {
    return false;
  }
  return true;
}

function runNpm(npmCmd, args) {
  return new Promise((resolve, reject) => {
    const comspec = process.env.ComSpec || "cmd.exe";
    const child = spawn(comspec, ["/d", "/s", "/c", `"${npmCmd}" ${args.join(" ")}`], {
      cwd: internalRoot,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`npm ${args.join(" ")} exited with code ${code}: ${output.trim()}`));
    });
  });
}

function runNodeScript(scriptPath, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: internalRoot,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code: code ?? 1, output }));
  });
}

async function main() {
  await ensureStateDir();

  // Check single-instance first (identical to Bootstrap-DevRelayGui.ps1).
  if (await testLocalHttpOk(guiPort, "/api/state")) {
    await handleAlreadyRunning("gui", guiPort);
  }
  if (await testLocalHttpOk(setupPort, "/api/progress")) {
    await handleAlreadyRunning("setup", setupPort);
  }

  // Verify Node version and npm availability; fall back to PowerShell for winget/missing-dependency UI.
  const major = Number(String(process.versions.node || "").split(".")[0]);
  const npmCmd = await findNpmCmd();
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR || !npmCmd) {
    process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
  }

  if (!(await hasAllRequiredFiles())) {
    process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
  }

  await writeBootstrapLog("INFO", "Starting DevRelay desktop bootstrap (Node fast-path).");

  // Follow the latest published GitHub Release in a clean official checkout (same policy as Update-DevRelayFromRelease.ps1).
  if (await exists(updateScriptPath)) {
    try {
      const updateState = await updateFromRelease({ projectRoot, stateDir });
      if (updateState?.status === "error") {
        await writeBootstrapLog("WARN", `Release updater reported error: ${updateState.message}`);
      } else if (updateState?.message) {
        await writeBootstrapLog("INFO", `Release updater: ${updateState.status}: ${updateState.message}${updateState.tag ? ` (${updateState.tag})` : ""}`);
      }
    } catch (error) {
      await writeBootstrapLog("WARN", `Release updater failed to run: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Ensure dependencies and build are current; fall back to PowerShell if setup/repair UI is needed.
  try {
    await ensureBuild({
      log: (msg) => { void writeBootstrapLog("INFO", msg); },
      run: (_file, args) => runNpm(npmCmd, args)
    });
  } catch (error) {
    await writeBootstrapLog("WARN", `Fast-path dependency setup failed; falling back to PowerShell bootstrap: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
  }

  if (!(await checkRuntimeIntegrity())) {
    await writeBootstrapLog("WARN", "Post-setup runtime integrity check failed; falling back to PowerShell bootstrap for repair prompt.");
    process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
  }

  // Ensure connection setup is complete.
  let setupState;
  try {
    setupState = await ensureSetupState(internalRoot);
  } catch {
    process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
  }
  if (!setupState.completed) {
    await writeBootstrapLog("INFO", "Connection setup is incomplete; launching setup wizard.");
    const wizard = await runNodeScript(setupWizardScript);
    if (wizard.code !== 0) {
      await writeBootstrapLog("WARN", `Setup wizard exited with code ${wizard.code}; falling back to PowerShell bootstrap.`);
      process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
    }
    setupState = await ensureSetupState(internalRoot);
    if (!setupState.completed) {
      closeStartupSplash();
      await writeBootstrapLog("INFO", "Setup wizard closed before completion; exiting.");
      process.exit(0);
    }
  }

  // Launch the GUI controller detached with stdout/stderr logs.
  await writeBootstrapLog("INFO", "Launching DevRelay GUI controller.");
  const runtimeLogDir = path.dirname(activeLogPath);
  const guiOutPath = path.join(runtimeLogDir, "gui-startup.out.log");
  const guiErrPath = path.join(runtimeLogDir, "gui-startup.err.log");
  const [outHandle, errHandle] = await Promise.all([
    open(guiOutPath, "w"),
    open(guiErrPath, "w")
  ]);

  let guiExited = false;
  let guiExitCode = null;
  let guiProc;
  try {
    guiProc = spawn(process.execPath, [guiScript], {
      cwd: internalRoot,
      windowsHide: true,
      detached: true,
      stdio: ["ignore", outHandle.fd, errHandle.fd]
    });
    guiProc.once("exit", (code) => {
      guiExited = true;
      guiExitCode = code;
    });
  } finally {
    await Promise.all([outHandle.close().catch(() => {}), errHandle.close().catch(() => {})]);
  }

  const deadline = Date.now() + 15_000;
  let guiReady = false;
  while (Date.now() < deadline) {
    if (await testLocalHttpOk(guiPort, "/api/state")) {
      guiReady = true;
      break;
    }
    if (guiExited) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  if (guiReady) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (guiExited && (guiExitCode !== 0 || !(await testLocalHttpOk(guiPort, "/api/state")))) {
      await writeBootstrapLog("ERROR", `DevRelay closed immediately after starting (exit code ${guiExitCode ?? "?"}).`);
      process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
    }
    guiProc.unref();
    await writeBootstrapLog("INFO", `DevRelay GUI controller is ready on 127.0.0.1:${guiPort}.`);
    process.exit(0);
  }

  if (guiExited) {
    if (await testLocalHttpOk(guiPort, "/api/state")) {
      await handleAlreadyRunning("gui", guiPort);
    }
    await writeBootstrapLog("ERROR", `DevRelay exited before its window became ready (exit code ${guiExitCode ?? "?"}).`);
    process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
  }

  guiProc.unref();
  await writeBootstrapLog("WARN", `DevRelay GUI process (PID ${guiProc.pid}) did not answer on 127.0.0.1:${guiPort} within 15 seconds; leaving it running.`);
  process.exit(0);
}

main().catch(async (error) => {
  await writeBootstrapLog("WARN", `Node fast-path bootstrap encountered an unexpected error; falling back to PowerShell: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(FALLBACK_TO_POWERSHELL_EXIT_CODE);
});
