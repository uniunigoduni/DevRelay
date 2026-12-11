import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LATEST_RELEASE_URL, OFFICIAL_ORIGINS, updateFromRelease } from "./release-update.mjs";

// Windows checkouts are updated by scripts/Update-DevRelayFromRelease.ps1.
const posixOnly = { skip: process.platform === "win32" };
const tempRef = "refs/devrelay-update/latest";

function gitEnv() {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  return env;
}

function git(cwd, ...args) {
  const config = ["user.name=DevRelay Test", "user.email=test@example.invalid", "commit.gpgsign=false", "tag.gpgsign=false", "init.defaultBranch=main"];
  return execFileSync("git", [...config.flatMap((value) => ["-c", value]), ...args], { cwd, encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fakeFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return respond(); };
  return Object.assign(fetchImpl, { calls });
}

const release = (body, status = 200) => fakeFetch(() => new Response(JSON.stringify(body), { status }));

// origin.git has the releases v1 and v2; checkout is a clone of it that is still on v1.
async function releases() {
  const root = await mkdtemp(path.join(os.tmpdir(), "devrelay-update-"));
  try {
    const publisher = path.join(root, "publisher");
    const checkout = path.join(root, "checkout");
    git(root, "init", "-q", "--bare", "origin.git");
    git(root, "clone", "-q", path.join(root, "origin.git"), "publisher");
    for (const version of ["1", "2"]) {
      await writeFile(path.join(publisher, "VERSION"), version);
      git(publisher, "add", "VERSION");
      git(publisher, "commit", "-q", "-m", `Release ${version}`);
      git(publisher, "tag", "-a", `v${version}`, "-m", `v${version}`);
    }
    git(publisher, "push", "-q", "origin", "main", "--tags");
    git(root, "clone", "-q", path.join(root, "origin.git"), "checkout");
    git(checkout, "reset", "-q", "--hard", "v1");
    const stateDir = path.join(root, "state");
    const officialOrigins = [git(checkout, "remote", "get-url", "origin")];
    return {
      root, publisher, checkout, stateDir,
      head: () => git(checkout, "rev-parse", "HEAD"),
      commit: (ref) => git(checkout, "rev-parse", `${ref}^{commit}`),
      hasTempRef: () => spawnSync("git", ["show-ref", "--verify", "--quiet", tempRef], { cwd: checkout, env: gitEnv(), stdio: "ignore" }).status === 0,
      update: (fetchImpl, options = {}) => updateFromRelease({ projectRoot: checkout, stateDir, officialOrigins, fetchImpl, ...options }),
      cleanup: () => rm(root, { recursive: true, force: true })
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try { return await fn(); } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("uses the same official origins and release endpoint as the Windows updater", async () => {
  const script = await readFile(new URL("../scripts/Update-DevRelayFromRelease.ps1", import.meta.url), "utf8");
  const origins = script.match(/\$officialOrigins = @\(([\s\S]*?)\)/)[1];
  assert.deepEqual([...OFFICIAL_ORIGINS].sort(), [...origins.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort());
  assert.equal(Object.isFrozen(OFFICIAL_ORIGINS), true);
  assert.equal(LATEST_RELEASE_URL, `https://api.github.com/repos/${script.match(/\$Repository = "([^"]+)"/)[1]}/releases/latest`);
});

test("fast-forwards a clean official checkout to the latest release, then reports it current", posixOnly, async () => {
  const repo = await releases();
  try {
    const v1 = repo.head();
    const v2 = repo.commit("v2");
    const fetchImpl = release({ tag_name: "v2", draft: false, prerelease: false });
    const state = await repo.update(fetchImpl);
    assert.equal(state.status, "updated");
    assert.equal(state.updated, true);
    assert.equal(state.message, "Updated to the latest published release.");
    assert.deepEqual([state.tag, state.fromCommit, state.toCommit], ["v2", v1, v2]);
    assert.equal(repo.head(), v2);
    assert.equal(await readFile(path.join(repo.checkout, "VERSION"), "utf8"), "2");
    assert.equal(repo.hasTempRef(), false);
    const statePath = path.join(repo.stateDir, "update-state.json");
    assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), state);
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(fetchImpl.calls[0].url, LATEST_RELEASE_URL);
    assert.equal(fetchImpl.calls[0].init.headers["User-Agent"], "DevRelay-Updater");

    const again = await repo.update(release({ tag_name: "v2", draft: false, prerelease: false }));
    assert.equal(again.status, "current");
    assert.equal(again.updated, false);
    assert.equal(again.message, "Already on the latest published release.");
    assert.equal(repo.head(), v2);
  } finally { await repo.cleanup(); }
});

test("a folder without Git is left alone and records the result in internal/.devrelay", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "devrelay-update-"));
  try {
    const fetchImpl = release({ tag_name: "v2" });
    const state = await updateFromRelease({ projectRoot: root, fetchImpl });
    assert.equal(state.status, "skipped");
    assert.equal(state.message, "Automatic release updates require a Git checkout.");
    assert.equal(fetchImpl.calls.length, 0);
    const stateDir = path.join(root, "internal", ".devrelay");
    assert.deepEqual(JSON.parse(await readFile(path.join(stateDir, "update-state.json"), "utf8")), state);
    if (process.platform !== "win32") assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("forks, checkouts without origin, and dirty worktrees are not updated", posixOnly, async () => {
  const repo = await releases();
  try {
    const v1 = repo.head();
    const fork = release({ tag_name: "v2" });
    const forkState = await updateFromRelease({ projectRoot: repo.checkout, stateDir: repo.stateDir, fetchImpl: fork });
    assert.equal(forkState.status, "skipped");
    assert.equal(forkState.message, "Origin is not the official DevRelay repository; automatic update skipped.");
    assert.equal(fork.calls.length, 0);

    await writeFile(path.join(repo.checkout, "notes.txt"), "local change");
    const dirty = release({ tag_name: "v2" });
    const dirtyState = await repo.update(dirty);
    assert.equal(dirtyState.status, "skipped");
    assert.equal(dirtyState.message, "Working tree is not clean; automatic update skipped.");
    assert.equal(dirty.calls.length, 0);
    await rm(path.join(repo.checkout, "notes.txt"));

    git(repo.checkout, "remote", "remove", "origin");
    const noOrigin = release({ tag_name: "v2" });
    const noOriginState = await repo.update(noOrigin);
    assert.equal(noOriginState.status, "error");
    assert.match(noOriginState.message, /^Release update failed safely: git remote get-url origin failed with exit code \d+:/);
    assert.equal(noOrigin.calls.length, 0);
    assert.equal(repo.head(), v1);
  } finally { await repo.cleanup(); }
});

test("release API failures and incomplete releases continue without an update", posixOnly, async () => {
  const repo = await releases();
  try {
    const v1 = repo.head();
    const cases = [
      [release({ message: "Not Found" }, 404), "none", "No published GitHub Release is available yet; continuing without an update."],
      [release({ message: "rate limited" }, 403), "unavailable", "Latest release could not be checked; continuing without an update."],
      [fakeFetch(() => { throw new Error("offline"); }), "unavailable", "Latest release could not be checked; continuing without an update."],
      [fakeFetch(() => new Response("not json", { status: 200 })), "unavailable", "Latest release could not be checked; continuing without an update."],
      [release({ tag_name: "  " }), "unavailable", "Latest release did not provide a tag; continuing without an update."],
      [release(null), "unavailable", "Latest release did not provide a tag; continuing without an update."]
    ];
    for (const [fetchImpl, status, message] of cases) {
      const state = await repo.update(fetchImpl);
      assert.deepEqual([state.status, state.message, state.updated, state.tag], [status, message, false, undefined]);
      assert.equal(fetchImpl.calls.length, 1);
    }
    for (const body of [{ tag_name: "v2", draft: true }, { tag_name: "v2", prerelease: true }]) {
      const state = await repo.update(release(body));
      assert.equal(state.status, "skipped");
      assert.equal(state.message, "Latest API result is not a published full release; update skipped.");
      assert.equal(state.tag, "v2");
    }
    const invalid = await repo.update(release({ tag_name: "v2..bad" }));
    assert.equal(invalid.status, "error");
    assert.equal(invalid.message, "Latest release tag is not a valid Git ref; update skipped safely.");
    assert.equal(invalid.tag, "v2..bad");
    assert.equal(repo.head(), v1);
    assert.equal(repo.hasTempRef(), false);
  } finally { await repo.cleanup(); }
});

test("checkouts that are ahead, diverged, or newer than the release are never moved", posixOnly, async () => {
  const repo = await releases();
  try {
    await writeFile(path.join(repo.checkout, "LOCAL"), "local");
    git(repo.checkout, "add", "LOCAL");
    git(repo.checkout, "commit", "-q", "-m", "Local work");
    const diverged = repo.head();
    const state = await repo.update(release({ tag_name: "v2" }));
    assert.equal(state.status, "skipped");
    assert.equal(state.message, "Current checkout is ahead of or diverged from the latest release; no downgrade or non-fast-forward update was attempted.");
    assert.deepEqual([state.fromCommit, state.toCommit], [diverged, repo.commit("v2")]);
    assert.equal(repo.head(), diverged);
    assert.equal(repo.hasTempRef(), false);

    git(repo.checkout, "reset", "-q", "--hard", "v2");
    const downgrade = await repo.update(release({ tag_name: "v1" }));
    assert.equal(downgrade.status, "skipped");
    assert.equal(repo.head(), repo.commit("v2"));
  } finally { await repo.cleanup(); }
});

test("a dry run reports the release without fetching or moving refs", posixOnly, async () => {
  const repo = await releases();
  try {
    const v1 = repo.head();
    const state = await repo.update(release({ tag_name: "v2" }), { dryRun: true });
    assert.equal(state.status, "checked");
    assert.equal(state.message, "Latest published release found. Dry run did not fetch or modify refs.");
    assert.deepEqual([state.tag, state.fromCommit, state.toCommit], ["v2", v1, undefined]);
    assert.equal(repo.head(), v1);
    assert.equal(repo.hasTempRef(), false);
  } finally { await repo.cleanup(); }
});

test("a release tag missing from origin fails safely and removes the temporary ref", posixOnly, async () => {
  const repo = await releases();
  try {
    const v1 = repo.head();
    const state = await repo.update(release({ tag_name: "v9" }));
    assert.equal(state.status, "error");
    assert.match(state.message, /^Release update failed safely: git fetch --quiet origin refs\/tags\/v9:refs\/devrelay-update\/latest failed/);
    assert.equal(state.tag, undefined);
    assert.equal(repo.head(), v1);
    assert.equal(repo.hasTempRef(), false);
  } finally { await repo.cleanup(); }
});

test("the checkout is updated even when Git variables point at another repository", posixOnly, async () => {
  const repo = await releases();
  try {
    const state = await withEnv({ GIT_DIR: path.join(repo.publisher, ".git"), GIT_WORK_TREE: repo.publisher }, () => repo.update(release({ tag_name: "v2" })));
    assert.equal(state.status, "updated");
    assert.equal(repo.head(), repo.commit("v2"));
  } finally { await repo.cleanup(); }
});

test("a machine without Git skips the check", posixOnly, async () => {
  const repo = await releases();
  try {
    const v1 = repo.head();
    const fetchImpl = release({ tag_name: "v2" });
    const state = await withEnv({ PATH: path.join(repo.root, "no-tools") }, () => repo.update(fetchImpl));
    assert.equal(state.status, "skipped");
    assert.equal(state.message, "Git is not available; release update check skipped.");
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(repo.head(), v1);
  } finally { await repo.cleanup(); }
});
