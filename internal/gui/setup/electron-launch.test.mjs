import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { electronSpawnEnvironment, electronWindowArguments } from "../electron-environment.mjs";

const require = createRequire(import.meta.url);

test("Windows Electron accepts GUI options after a URL and preserves their values", {
  skip: process.platform !== "win32",
  timeout: 30_000
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "devrelay-electron-"));
  try {
    const hostPath = path.join(root, "probe.cjs");
    await writeFile(hostPath, `
const { app } = require("electron");
const fs = require("node:fs");
app.whenReady().then(() => {
  fs.writeFileSync(process.env.DEVRELAY_ELECTRON_PROBE, JSON.stringify(process.argv));
  app.quit();
});
`, "utf8");
    for (const mode of ["main", "setup"]) {
      const outputPath = path.join(root, `${mode}.json`);
      const options = [
        "--devrelay-url", "http://127.0.0.1:7318/",
        "--devrelay-mode", mode,
        "--devrelay-title", "DevRelay 日本語 Setup",
        "--devrelay-user-data", path.join(root, "保存先 with spaces"),
        "--devrelay-width", "780"
      ];
      const result = await new Promise((resolve, reject) => {
        const child = spawn(require("electron"), electronWindowArguments(hostPath, options), {
          env: electronSpawnEnvironment({ ...process.env, DEVRELAY_ELECTRON_PROBE: outputPath }),
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stderr = "";
        child.stdout.resume();
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        const timer = setTimeout(() => { child.kill(); }, 10_000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
      });
      assert.equal(result.code, 0, JSON.stringify(result));
      const argv = JSON.parse(await readFile(outputPath, "utf8"));
      for (let index = 0; index < options.length; index += 2) {
        assert.equal(argv[argv.indexOf(options[index]) + 1], options[index + 1]);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
