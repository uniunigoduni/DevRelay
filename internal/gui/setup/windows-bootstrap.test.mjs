import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const launcherExeSource = path.join(repoRoot, "DevRelay.exe");
const bootstrapSource = path.resolve(here, "../Bootstrap-DevRelayGui.ps1");
const windowsBootstrapSource = path.resolve(here, "../windows-bootstrap.mjs");
const prepareSource = path.resolve(here, "../prepare.mjs");
const releaseUpdateSource = path.resolve(here, "../release-update.mjs");
const setupStateSource = path.resolve(here, "./setup-state.mjs");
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

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function startStubServer(pathname) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === pathname) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise((done) => server.close(() => done()))
      });
    });
  });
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
  const guiPort = extraEnv.DEVRELAY_BOOTSTRAP_GUI_PORT ?? String(await getFreePort());
  const setupPort = extraEnv.DEVRELAY_BOOTSTRAP_SETUP_PORT ?? String(await getFreePort());
  const result = await run(powershellExe, [
    "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", checkout.bootstrapPath
  ], {
    DEVRELAY_BOOTSTRAP_NO_DIALOG: "1",
    DEVRELAY_BOOTSTRAP_DIALOG_LOG: checkout.dialogLog,
    DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH: "1",
    DEVRELAY_BOOTSTRAP_GUI_PORT: guiPort,
    DEVRELAY_BOOTSTRAP_SETUP_PORT: setupPort,
    ...extraEnv
  });
  const dialogLines = await readFile(checkout.dialogLog, "utf8").catch(() => "");
  const dialogs = dialogLines.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const log = await readFile(checkout.launcherLog, "utf8").catch(() => "");
  return { result, dialogs, log, guiPort, setupPort };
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

test("already running GUI controller shows information dialog", { skip: !isWin }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-running-gui-"));
  const server = await startStubServer("/api/state");
  try {
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs, log } = await runBootstrap(checkout, {
      DEVRELAY_BOOTSTRAP_GUI_PORT: String(server.port)
    });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].icon, "Information");
    assert.match(dialogs[0].message, new RegExp(`DevRelay is already running on 127\\.0\\.0\\.1:${server.port}`));
    assert.match(log, new RegExp(`already running on 127\\.0\\.0\\.1:${server.port}`));
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("already running setup wizard shows information dialog", { skip: !isWin }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-bootstrap-running-setup-"));
  const server = await startStubServer("/api/progress");
  try {
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs, log } = await runBootstrap(checkout, {
      DEVRELAY_BOOTSTRAP_SETUP_PORT: String(server.port)
    });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].icon, "Information");
    assert.match(dialogs[0].message, new RegExp(`DevRelay Connection Setup is already running on 127\\.0\\.0\\.1:${server.port}`));
    assert.match(log, new RegExp(`Connection Setup is already running on 127\\.0\\.0\\.1:${server.port}`));
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing required application files shows error dialog and logs", { skip: !isWin }, async (t) => {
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

async function createFastPathCheckout(dir, {
  guiPort,
  includeDistEntry = true,
  includeDependencies = true,
  bootstrapPsSentinel = false
} = {}) {
  await copyFile(launcherExeSource, path.join(dir, "DevRelay.exe"));
  const internal = path.join(dir, "internal");
  await mkdir(path.join(internal, "gui", "setup"), { recursive: true });
  await mkdir(path.join(internal, "scripts"), { recursive: true });
  await mkdir(path.join(internal, ".devrelay"), { recursive: true });

  await Promise.all([
    bootstrapPsSentinel
      ? writeFile(path.join(internal, "gui", "Bootstrap-DevRelayGui.ps1"), "Write-Error 'UNEXPECTED_PS_FALLBACK'; exit 99\r\n", "utf8")
      : copyFile(bootstrapSource, path.join(internal, "gui", "Bootstrap-DevRelayGui.ps1")),
    copyFile(windowsBootstrapSource, path.join(internal, "gui", "windows-bootstrap.mjs")),
    copyFile(prepareSource, path.join(internal, "gui", "prepare.mjs")),
    copyFile(releaseUpdateSource, path.join(internal, "gui", "release-update.mjs")),
    copyFile(setupStateSource, path.join(internal, "gui", "setup", "setup-state.mjs")),
    writeFile(path.join(internal, "scripts", "DevRelay-Launcher.ps1"), "exit 0\r\n", "utf8"),
    writeFile(path.join(internal, "gui", "setup", "setup-wizard.mjs"), "process.exit(0);\n", "utf8"),
    writeFile(path.join(internal, "gui", "electron-host.cjs"), "// stub\n", "utf8"),
    writeFile(path.join(internal, "package.json"), JSON.stringify({ name: "devrelay-test", dependencies: { electron: "^0.0.0" } }), "utf8"),
    writeFile(path.join(internal, "tsconfig.json"), "{}\n", "utf8"),
    writeFile(path.join(internal, "package-lock.json"), "{}\n", "utf8"),
    writeFile(
      path.join(internal, ".devrelay", "setup.json"),
      JSON.stringify({ version: 1, completed: true, connection: { kind: "openai-secure-tunnel" } }),
      "utf8"
    )
  ]);

  const guiStub = `
import http from "node:http";
const port = ${Number(guiPort || 0)};
const server = http.createServer((req, res) => {
  if (req.url === "/api/state") { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); return; }
  if (req.url === "/shutdown") { res.writeHead(200, { connection: "close" }); res.end("bye", () => process.exit(0)); return; }
  res.writeHead(404); res.end();
});
server.listen(port, "127.0.0.1");
setTimeout(() => process.exit(0), 5000).unref();
`;
  await writeFile(path.join(internal, "gui", "devrelay-gui.mjs"), guiStub, "utf8");

  if (includeDistEntry) {
    const entry = path.join(internal, "dist", "src", "main.js");
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, "// built\n", "utf8");
  }

  if (includeDependencies) {
    const electronDir = path.join(internal, "node_modules", "electron");
    const fakeElectronBin = path.join(electronDir, "dist", "electron.exe");
    await mkdir(path.dirname(fakeElectronBin), { recursive: true });
    await writeFile(fakeElectronBin, "stub", "utf8");
    await writeFile(path.join(electronDir, "package.json"), JSON.stringify({ name: "electron", main: "index.js" }), "utf8");
    await writeFile(path.join(electronDir, "index.js"), "const path = require('node:path'); module.exports = path.join(__dirname, 'dist', 'electron.exe');\n", "utf8");
  }

  return {
    exePath: path.join(dir, "DevRelay.exe"),
    internal,
    launcherLog: path.join(internal, ".devrelay", "launcher.log"),
    dialogLog: path.join(dir, "dialogs.ndjson")
  };
}

test("DevRelay.exe uses Node fast-path without spawning PowerShell on warm startup", { skip: !isWin }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-fastpath-warm-"));
  const guiPort = await getFreePort();
  const setupPort = await getFreePort();
  try {
    const checkout = await createFastPathCheckout(dir, { guiPort, bootstrapPsSentinel: true });
    const result = await run(checkout.exePath, [], {
      DEVRELAY_BOOTSTRAP_NO_DIALOG: "1",
      DEVRELAY_BOOTSTRAP_DIALOG_LOG: checkout.dialogLog,
      DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH: "1",
      DEVRELAY_BOOTSTRAP_GUI_PORT: String(guiPort),
      DEVRELAY_BOOTSTRAP_SETUP_PORT: String(setupPort)
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const log = await readFile(checkout.launcherLog, "utf8");
    assert.match(log, /Node fast-path/);
    assert.match(log, new RegExp(`ready on 127\\.0\\.0\\.1:${guiPort}`));
  } finally {
    await fetch(`http://127.0.0.1:${guiPort}/shutdown`).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("DevRelay.exe fast-path reports already running GUI without spawning PowerShell", { skip: !isWin }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-fastpath-running-"));
  const server = await startStubServer("/api/state");
  const setupPort = await getFreePort();
  try {
    const checkout = await createFastPathCheckout(dir, { guiPort: server.port, bootstrapPsSentinel: true });
    const result = await run(checkout.exePath, [], {
      DEVRELAY_BOOTSTRAP_NO_DIALOG: "1",
      DEVRELAY_BOOTSTRAP_DIALOG_LOG: checkout.dialogLog,
      DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH: "1",
      DEVRELAY_BOOTSTRAP_GUI_PORT: String(server.port),
      DEVRELAY_BOOTSTRAP_SETUP_PORT: String(setupPort)
    });
    assert.equal(result.code, 0);
    const dialogLines = (await readFile(checkout.dialogLog, "utf8")).trim().split(/\r?\n/).filter(Boolean);
    assert.equal(dialogLines.length, 1);
    const dialog = JSON.parse(dialogLines[0]);
    assert.equal(dialog.icon, "Information");
    assert.match(dialog.message, new RegExp(`DevRelay is already running on 127\\.0\\.0\\.1:${server.port}`));
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("DevRelay.exe falls back to PowerShell bootstrap when node.exe is missing", { skip: !isWin }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-fastpath-nonode-"));
  const emptyBin = path.join(dir, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  const guiPort = await getFreePort();
  const setupPort = await getFreePort();
  try {
    const checkout = await createFastPathCheckout(dir, { guiPort });
    const result = await run(checkout.exePath, [], {
      PATH: emptyBin,
      Path: emptyBin,
      DEVRELAY_BOOTSTRAP_NO_DIALOG: "1",
      DEVRELAY_BOOTSTRAP_DIALOG_LOG: checkout.dialogLog,
      DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH: "1",
      DEVRELAY_BOOTSTRAP_GUI_PORT: String(guiPort),
      DEVRELAY_BOOTSTRAP_SETUP_PORT: String(setupPort)
    });
    assert.equal(result.code, 0);
    const dialogLines = (await readFile(checkout.dialogLog, "utf8")).trim().split(/\r?\n/).filter(Boolean);
    assert.equal(dialogLines.length, 1);
    const dialog = JSON.parse(dialogLines[0]);
    assert.match(dialog.title, /Missing Dependency/i);
    assert.match(dialog.message, /Node\.js 20 or newer was not found/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DevRelay.exe falls back to PowerShell bootstrap when runtime dependencies are damaged", { skip: !isWin }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-fastpath-damaged-"));
  const guiPort = await getFreePort();
  const setupPort = await getFreePort();
  try {
    const checkout = await createFastPathCheckout(dir, { guiPort, includeDistEntry: false, includeDependencies: false });
    const result = await run(checkout.exePath, [], {
      DEVRELAY_BOOTSTRAP_NO_DIALOG: "1",
      DEVRELAY_BOOTSTRAP_DIALOG_LOG: checkout.dialogLog,
      DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH: "1",
      DEVRELAY_BOOTSTRAP_GUI_PORT: String(guiPort),
      DEVRELAY_BOOTSTRAP_SETUP_PORT: String(setupPort)
    });
    assert.equal(result.code, 0);
    const dialogLines = (await readFile(checkout.dialogLog, "utf8")).trim().split(/\r?\n/).filter(Boolean);
    assert.equal(dialogLines.length, 1);
    const dialog = JSON.parse(dialogLines[0]);
    assert.match(dialog.title, /Damaged Dependencies/i);
    assert.match(dialog.message, /dist\\src\\main\.js/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
