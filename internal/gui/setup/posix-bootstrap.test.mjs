import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const launcherSource = path.resolve(here, "../../../DevRelay.sh");
const isPosix = process.platform !== "win32";

function run(file, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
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
  prepareBody = "process.exit(0);\n",
  setupStateBody = "process.exit(0);\n",
  setupWizardBody = "process.exit(0);\n",
  guiBody = "process.exit(1);\n",
  includeDistEntry = true,
  includeDependencies = true,
  skipFiles = []
} = {}) {
  const launcherPath = path.join(dir, "DevRelay.sh");
  await copyFile(launcherSource, launcherPath);
  await chmod(launcherPath, 0o755);

  const internal = path.join(dir, "internal");
  const files = {
    "gui/prepare.mjs": prepareBody,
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
    await writeFile(target, content, "utf8");
  }

  if (includeDistEntry) {
    const entry = path.join(internal, "dist/src/main.js");
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, "// built\n", "utf8");
  }

  if (includeDependencies) {
    const electronDir = path.join(internal, "node_modules/electron");
    const fakeElectronBin = path.join(electronDir, "dist/electron");
    await mkdir(path.dirname(fakeElectronBin), { recursive: true });
    await writeFile(fakeElectronBin, "stub", "utf8");
    await chmod(fakeElectronBin, 0o755);
    await writeFile(path.join(electronDir, "package.json"), JSON.stringify({ name: "electron", main: "index.js" }), "utf8");
    await writeFile(path.join(electronDir, "index.js"), "const path = require('node:path'); module.exports = path.join(__dirname, 'dist', 'electron');\n", "utf8");
  }

  return {
    internal,
    launcherPath,
    launcherLog: path.join(internal, ".devrelay/launcher.log"),
    dialogLog: path.join(dir, "dialogs.ndjson")
  };
}

async function runBootstrap(checkout, extraEnv = {}) {
  const guiPort = extraEnv.DEVRELAY_BOOTSTRAP_GUI_PORT ?? String(await getFreePort());
  const setupPort = extraEnv.DEVRELAY_BOOTSTRAP_SETUP_PORT ?? String(await getFreePort());
  const result = await run("/bin/sh", [checkout.launcherPath], {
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
  return { result, dialogs, log, guiPort };
}

async function createMinimalBinDir(dir, includeTools = ["awk", "cat", "chmod", "date", "dirname", "mkdir", "mv", "rm", "sed", "sleep", "tr", "uname", "wc"]) {
  const binDir = path.join(dir, "min-bin");
  await mkdir(binDir, { recursive: true });
  const searchDirs = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  for (const tool of includeTools) {
    for (const srcDir of searchDirs) {
      const candidate = path.join(srcDir, tool);
      try {
        await readFile(candidate);
        await writeFile(path.join(binDir, tool), `#!/bin/sh\nexec "${candidate}" "$@"\n`, "utf8");
        await chmod(path.join(binDir, tool), 0o755);
        break;
      } catch {}
    }
  }
  return binDir;
}

test("already running GUI controller shows information dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-running-gui-"));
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

test("already running setup wizard shows information dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-running-setup-"));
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

test("missing required application files shows error dialog and logs", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-files-"));
  try {
    const checkout = await createFakeCheckout(dir, { skipFiles: ["gui/devrelay-gui.mjs", "package-lock.json"] });
    const { result, dialogs, log } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /required application files are missing/i);
    assert.match(dialogs[0].message, /internal\/gui\/devrelay-gui\.mjs/i);
    assert.match(dialogs[0].message, /internal\/package-lock\.json/i);
    assert.match(log, /devrelay-gui\.mjs/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing node shows missing dependency dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-nonode-"));
  try {
    const binDir = await createMinimalBinDir(dir);
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs } = await runBootstrap(checkout, { PATH: binDir });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].title, /Missing Dependency/i);
    assert.match(dialogs[0].message, /Node\.js 20 or newer was not found/i);
    assert.match(dialogs[0].message, /https:\/\/nodejs\.org\/en\/download/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("outdated node (<20) shows version error dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-oldnode-"));
  try {
    const binDir = await createMinimalBinDir(dir);
    await writeFile(path.join(binDir, "node"), "#!/bin/sh\necho 18.20.4\n", "utf8");
    await chmod(path.join(binDir, "node"), 0o755);
    await writeFile(path.join(binDir, "npm"), "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(path.join(binDir, "npm"), 0o755);
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs } = await runBootstrap(checkout, { PATH: binDir });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /18\.20\.4/);
    assert.match(dialogs[0].message, /requires Node\.js 20 or newer/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("node without npm shows missing npm dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-nonpm-"));
  try {
    const binDir = await createMinimalBinDir(dir);
    await writeFile(path.join(binDir, "node"), "#!/bin/sh\necho 22.24.0\n", "utf8");
    await chmod(path.join(binDir, "node"), 0o755);
    const checkout = await createFakeCheckout(dir);
    const { result, dialogs } = await runBootstrap(checkout, { PATH: binDir });
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].message, /npm is missing/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dependency preparation failure surfaces stderr and exit code in dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-prepfail-"));
  try {
    const checkout = await createFakeCheckout(dir, {
      prepareBody: "console.error('npm ERR! simulated network error'); process.exit(17);\n"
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

test("damaged runtime dependencies (missing dist and electron) shows repair dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-damaged-"));
  try {
    const checkout = await createFakeCheckout(dir, {
      includeDistEntry: false,
      includeDependencies: false
    });
    const { result, dialogs } = await runBootstrap(checkout);
    assert.equal(result.code, 20);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].title, /Damaged Dependencies/i);
    assert.match(dialogs[0].message, /dist\/src\/main\.js/i);
    assert.match(dialogs[0].message, /electron/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("setup-state.mjs failure shows error dialog with stderr", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-statefail-"));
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

test("setup-wizard.mjs failure shows error dialog with stderr", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-wizardfail-"));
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

test("devrelay-gui.mjs early exit shows error dialog with startup stderr", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-guifail-"));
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

test("devrelay-gui.mjs healthy startup succeeds without error dialog", { skip: !isPosix }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-posix-guiok-"));
  const port = await getFreePort();
  const pidFile = path.join(dir, "gui.pid");
  try {
    const checkout = await createFakeCheckout(dir, {
      guiBody: `
import http from "node:http";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const s = http.createServer((req, res) => {
  if (req.url === "/api/state") { res.writeHead(200); res.end("{}"); return; }
  res.writeHead(404); res.end();
});
s.listen(${port}, "127.0.0.1");
setTimeout(() => { s.close(); process.exit(0); }, 10000);
`
    });
    const { result, dialogs, log } = await runBootstrap(checkout, { DEVRELAY_BOOTSTRAP_GUI_PORT: String(port) });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(dialogs.length, 0);
    assert.match(log, new RegExp(`ready on 127\\.0\\.0\\.1:${port}`));
  } finally {
    const pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
    if (pid > 0) { try { process.kill(pid); } catch {} }
    await rm(dir, { recursive: true, force: true });
  }
});
