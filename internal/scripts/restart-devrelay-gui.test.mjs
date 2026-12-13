import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const internalRoot = path.resolve(scriptDir, "..");
const projectRoot = path.resolve(internalRoot, "..");
const restartScript = path.join(scriptDir, "restart-devrelay-gui.sh");

const isLinux = process.platform === "linux";

test("restart-devrelay-gui.sh prints usage with --help", { skip: !isLinux }, async () => {
  const { stdout } = await execFileAsync("bash", [restartScript, "--help"]);
  assert.match(stdout, /Usage: restart-devrelay-gui\.sh/);
  assert.match(stdout, /--dry-run/);
  assert.match(stdout, /--service <unit>/);
});

test("restart-devrelay-gui.sh --dry-run discovers checkout layout and defaults", { skip: !isLinux }, async () => {
  const { stdout } = await execFileAsync("bash", [restartScript, "--no-service", "--dry-run"]);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.projectRoot, projectRoot);
  assert.equal(result.internalRoot, internalRoot);
  assert.equal(result.serviceUnit, null);
  assert.equal(result.guiPort, 7318);
  assert.ok(result.handoffMethod === "systemd-run" || result.handoffMethod === "setsid");
  assert.equal(result.launcher, path.join(projectRoot, "DevRelay.sh"));
  assert.equal(result.logFile, path.join(internalRoot, ".devrelay", "restart-gui.log"));
});

test("restart-devrelay-gui.sh --dry-run honors custom port and log path", { skip: !isLinux }, async () => {
  const customLog = "/tmp/devrelay-restart-test-custom.log";
  const { stdout } = await execFileAsync("bash", [
    restartScript,
    "--no-service",
    "--port",
    "7450",
    "--delay-ms",
    "500",
    "--timeout",
    "15",
    "--log",
    customLog,
    "--dry-run"
  ]);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.guiPort, 7450);
  assert.equal(result.logFile, customLog);
});

test("restart-devrelay-gui.sh rejects invalid arguments and out-of-range numeric flags", { skip: !isLinux }, async () => {
  await assert.rejects(
    execFileAsync("bash", [restartScript, "--unknown-flag"]),
    (err) => err.code === 2
  );
  await assert.rejects(
    execFileAsync("bash", [restartScript, "--delay-ms", "10", "--dry-run"]),
    (err) => err.code === 2
  );
  await assert.rejects(
    execFileAsync("bash", [restartScript, "--timeout", "999", "--dry-run"]),
    (err) => err.code === 2
  );
  await assert.rejects(
    execFileAsync("bash", [restartScript, "--port", "70000", "--dry-run"]),
    (err) => err.code === 2
  );
});
