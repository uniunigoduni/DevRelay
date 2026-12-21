import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const bootstrapSource = path.resolve(here, "../Bootstrap-DevRelayGui.ps1");
const isWin = process.platform === "win32";

function run(file, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

async function isPortServing(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(500) });
    return response.status === 200;
  } catch {
    return false;
  }
}

async function guiAlreadyRunning() {
  return (await isPortServing("http://127.0.0.1:7318/api/state")) ||
    (await isPortServing("http://127.0.0.1:7319/api/progress"));
}

async function createFakeCheckout(dir, {
  launcherBody = "exit 0\r\n",
  setupStateBody = "process.exit(0);\r\n",
  setupWizardBody = "process.exit(0);\r\n",
  guiBody = "process.exit(1);\r\n",
  includeDistEntry = true,
  includeDependencies = true,
  skipFiles = []
} = {}) {
  const internal = path.join(dir, "internal");
  const files = {
    "gui/Bootstrap-DevRelayGui.ps1": null,
    "scripts/DevRelay-Launcher.ps1": launcherBody,
    "gui/devrelay-gui.mjs": guiBody,
    "gui/setup/setup-state.mjs": setupStateBody,
    "gui/setup/setup-wizard.mjs": setupWizardBody,
    "gui/electron-host.cjs": "// stub\n",
    "package.json": JSON.stringify({ name: "devrelay-test", dependencies: { electron: "^0.0.0" } }),
    "package-lock.json": "{}\n"
  };

  for (const [relative, content] of Object.entries(files)) {
    if (skipFiles.includes(relative)) continue;
    const target = path.join(internal, relative);
    await mkdir(path.dirname(target), { recursive: true });
    if (relative === "gui/Bootstrap-DevRelayGui.ps1") {
      await copyFile(bootstrapSource, target);
    } else {
      await writeFile(target, content, "utf8");
    }
  }

  if (includeDistEntry) {
    const entry = path.join(internal, "dist/src/main.js");
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, "// built\n", "utf8");
  }

  if (includeDependencies) {
    const electronDir = path.join(internal, "node_modules/electron");
    const fakeElectronBin = path.join(electronDir, "dist/electron.exe");
    await mkdir(path.dirname(fakeElectronBin), { recursive: true });
    await writeFile(fakeElectronBin, "stub", "utf8");
    await writeFile(path.join(electronDir, "package.json"), JSON.stringify({ name: "electron", main: "index.js" }), "utf8");
    await writeFile(path.join(electronDir, "index.js"), "const path = require('node:path'); module.exports = path.join(__dirname, 'dist', 'electron.exe');\n", "utf8");
  }

  return {
    internal,
    bootstrapPath: path.join(internal, "gui/Bootstrap-DevRelayGui.ps1"),
    launcherLog: path.join(internal, ".devrelay/launcher.log"),
    dialogLog: path.join(dir, "dialogs.ndjson")
  };
}

async function runBootstrap(checkout, extraEnv = {}) {
  const windir = process.env.WINDIR || "C:\\Windows";
  const powershellExe = path.join(windir, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const result = await run(powershellExe, [
    "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", checkout.bootstrapPath
  ], {
    DEVRELAY_BOOTSTRAP_NO_DIALOG: "1",
    DEVRELAY_BOOTSTRAP_DIALOG_LOG: checkout.dialogLog,
    DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH: "1",
    ...extraEnv
  });
  const dialogLines = await readFile(checkout.dialogLog, "utf8").catch(() => "");
  const dialogs = dialogLines.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const log = await readFile(checkout.launcherLog, "utf8").catch(() => "");
  return { result, dialogs, log };
}

async function findCsc() {
  const windir = process.env.WINDIR || "C:\\Windows";
  const candidates = [
    path.join(windir, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    path.join(windir, "Microsoft.NET/Framework/v4.0.30319/csc.exe")
  ];
  for (const candidate of candidates) {
    try {
      await readFile(candidate);
      return candidate;
    } catch {}
  }
  return null;
}

async function buildStubNodeExe(dir, outputVersion) {
  const csc = await findCsc();
  if (!csc) return null;
  const csPath = path.join(dir, "node-stub.cs");
  const exePath = path.join(dir, "node.exe");
  await writeFile(csPath, `using System; class Program { static int Main(string[] args) { Console.WriteLine(${JSON.stringify(outputVersion)}); return 0; } }\n`, "utf8");
  const built = await run(csc, ["/nologo", "/target:exe", `/out:${exePath}`, csPath]);
  assert.equal(built.code, 0, built.stdout + built.stderr);
  return exePath;
}

test("missing required application files shows error dialog and logs", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-files-"));
  try {
    const checkout = await createFakeCheckout(dir, { skipFiles: ["gui/devrelay-gui.mjs", "package-lock.json"] });
    const { result, dialogs, log } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /required application files are missing/i);
    assert.match(dialogs[0].message, /internal\\gui\\devrelay-gui\.mjs/i);
    assert.match(dialogs[0].message, /internal\\package-lock\.json/i);
    assert.match(log, /devrelay-gui\.mjs/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing node.exe shows missing dependency dialog", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-nonode-"));
  const emptyBin = path.join(dir, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  try {
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs } = await runBootstrap(checkout, { PATH: emptyBin, Path: emptyBin });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].title, /Missing Dependency/i);
    assert.match(dialogs[0].message, /Node\.js 20 or newer was not found/i);
    assert.match(dialogs[0].message, /https:\/\/nodejs\.org\/en\/download/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("outdated node.exe (<20) shows version error dialog", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-oldnode-"));
  const stubDir = path.join(dir, "bin");
  await mkdir(stubDir, { recursive: true });
  try {
    const stub = await buildStubNodeExe(stubDir, "18.20.4");
    if (!stub) return t.skip("csc.exe unavailable");
    await writeFile(path.join(stubDir, "npm.cmd"), "@echo off\r\nexit /b 0\r\n", "utf8");
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs } = await runBootstrap(checkout, { PATH: stubDir, Path: stubDir });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /18\.20\.4/);
    assert.match(dialogs[0].message, /requires Node\.js 20 or newer/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("node.exe without npm.cmd shows missing npm dialog", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-nonpm-"));
  const stubDir = path.join(dir, "bin");
  await mkdir(stubDir, { recursive: true });
  try {
    const stub = await buildStubNodeExe(stubDir, "22.24.0");
    if (!stub) return t.skip("csc.exe unavailable");
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs } = await runBootstrap(checkout, { PATH: stubDir, Path: stubDir });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /npm \(npm\.cmd\) is missing/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dependency setup failure surfaces stderr and exit code in dialog", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-setupfail-"));
  try {
    const checkout = await createFakeCheckout(dir, {
      launcherBody: "[Console]::Error.WriteLine('npm ERR! simulated network error')\r\nexit 17\r\n"
    });
    const { result, dialogs, log } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /exit code 17/i);
    assert.match(dialogs[0].message, /simulated network error/i);
    assert.match(log, /simulated network error/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("damaged runtime dependencies (missing dist and electron) shows repair dialog", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-damaged-"));
  try {
    const checkout = await createFakeCheckout(dir, {
      includeDistEntry: false,
      includeDependencies: false
    });
    const { result, dialogs } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].title, /Damaged Dependencies/i);
    assert.match(dialogs[0].message, /dist\\src\\main\.js/i);
    assert.match(dialogs[0].message, /electron/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup-state.mjs failure shows error dialog with stderr", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-statefail-"));
  try {
    const checkout = await createFakeCheckout(dir, {
      setupStateBody: "console.error('corrupt setup-state boom'); process.exit(2);\n"
    });
    const { result, dialogs } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /setup-state check failed \(exit code 2\)/i);
    assert.match(dialogs[0].message, /corrupt setup-state boom/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup-wizard.mjs failure shows error dialog with stderr", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-wizardfail-"));
  try {
    const checkout = await createFakeCheckout(dir, {
      setupStateBody: "process.exit(10);\n",
      setupWizardBody: "console.error('electron launch blocked'); process.exit(3);\n"
    });
    const { result, dialogs } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /Connection Setup failed to run \(exit code 3\)/i);
    assert.match(dialogs[0].message, /electron launch blocked/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("devrelay-gui.mjs early exit shows error dialog with startup stderr", { skip: !isWin }, async (t) => {
  if (await guiAlreadyRunning()) return t.skip("DevRelay GUI is already listening on 7318/7319");
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-guifail-"));
  try {
    const checkout = await createFakeCheckout(dir, {
      guiBody: "console.error('ERR_MODULE_NOT_FOUND missing-dep'); process.exit(1);\n"
    });
    const { result, dialogs, log } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /exited before its window became ready \(exit code 1\)/i);
    assert.match(dialogs[0].message, /ERR_MODULE_NOT_FOUND missing-dep/i);
    assert.match(log, /ERR_MODULE_NOT_FOUND missing-dep/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
