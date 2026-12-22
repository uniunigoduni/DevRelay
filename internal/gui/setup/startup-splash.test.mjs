import test from "node:test";
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureStartupSplash } from "../prepare.mjs";

const setupDir = path.dirname(fileURLToPath(import.meta.url));
const internalRoot = path.resolve(setupDir, "..", "..");
const repoRoot = path.resolve(internalRoot, "..");
const launcherSource = path.join(repoRoot, "DevRelay.sh");
const isPosix = process.platform === "darwin" || process.platform === "linux";

test("ensureStartupSplash compiles native helper and caches it on POSIX", { skip: !isPosix }, async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "devrelay-splash-build-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  const built = await ensureStartupSplash({ root: internalRoot, state: tempDir });
  assert.equal(built, true);

  const binPath = path.join(tempDir, "bin", "devrelay-splash");
  const firstStat = await stat(binPath);
  assert.ok(firstStat.size > 0);

  // Second call should reuse the cached binary without recompiling.
  const cached = await ensureStartupSplash({ root: internalRoot, state: tempDir });
  assert.equal(cached, true);
  const secondStat = await stat(binPath);
  assert.equal(secondStat.mtimeMs, firstStat.mtimeMs);
});

test("DevRelay.sh launches native splash helper and closes it on error", { skip: !isPosix }, async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "devrelay-splash-sh-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const launcherPath = path.join(tempRoot, "DevRelay.sh");
  const internal = path.join(tempRoot, "internal");
  const state = path.join(internal, ".devrelay");
  const binDir = path.join(state, "bin");
  const testTmp = path.join(tempRoot, "tmp");
  await mkdir(binDir, { recursive: true });
  await mkdir(testTmp, { recursive: true });
  await copyFile(launcherSource, launcherPath);
  await chmod(launcherPath, 0o755);

  const fakeSplash = path.join(binDir, "devrelay-splash");
  await writeFile(
    fakeSplash,
    `#!/bin/sh
trap 'exit 0' TERM INT
i=0
while [ "$i" -lt 40 ]; do
  [ -f "$1" ] && exit 0
  sleep 0.05
  i=$((i + 1))
done
`,
    "utf8"
  );
  await chmod(fakeSplash, 0o755);

  // Missing required files triggers fail_with_dialog, which must create the splash close signal file immediately.
  const result = spawnSync("/bin/sh", [launcherPath], {
    cwd: tempRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      TMPDIR: testTmp,
      DEVRELAY_BOOTSTRAP_NO_DIALOG: "1",
      DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH: "1",
      DEVRELAY_BOOTSTRAP_GUI_PORT: "17388",
      DEVRELAY_BOOTSTRAP_SETUP_PORT: "17389"
    }
  });

  assert.equal(result.status, 20);
  const files = await readdir(testTmp);
  assert.ok(files.some((name) => /^devrelay-splash-\d+\.close$/.test(name)), `Expected splash close signal file in ${files.join(", ")}`);
});
