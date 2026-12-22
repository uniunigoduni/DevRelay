import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCloudflareTunnelName } from "./provider-actions.mjs";

const setupDir = path.dirname(fileURLToPath(import.meta.url));
const setupActions = path.resolve(setupDir, "../../scripts/DevRelay-SetupActions.ps1");
const providerTools = path.resolve(setupDir, "../../scripts/DevRelay-ProviderTools.ps1");

function run(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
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
test("SetupActions reads JSON input from a file without PowerShell pipeline binding noise", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "devrelay-setup-action-test-"));
  const inputPath = path.join(dir, "input.json");
  try {
    await writeFile(inputPath, JSON.stringify({ hostname: "invalid", tunnelName: "devrelay" }), "utf8");
    const result = await run("powershell.exe", [
      "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", setupActions,
      "-Action", "ConfigureCloudflareNamed",
      "-InputPath", inputPath
    ]);
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout.trim(), "");
    assert.match(result.stderr, /Enter a valid full hostname such as devrelay\.example\.com\./);
    assert.doesNotMatch(result.stderr, /ParameterBindingException|CategoryInfo|FullyQualifiedErrorId/);
    await assert.rejects(access(inputPath));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Resolve-DevRelayCloudflareNamedConfig handles relative, moved, legacy, and unrelated configs", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "devrelay-cf-resolve-test-"));
  const oldState = path.join(root, "old", ".devrelay");
  const stateDir = path.join(root, "moved", ".devrelay");
  const cloudflareDir = path.join(stateDir, "cloudflare");
  const tunnelId = "11111111-2222-3333-4444-555555555555";
  const otherTunnelId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const credPath = path.join(cloudflareDir, `${tunnelId}.json`);
  const configPath = path.join(cloudflareDir, "config.yml");
  const customDir = path.join(root, "custom");
  const customConfig = path.join(customDir, "custom.yml");
  const customCred = path.join(customDir, "custom.json");
  const outsideCred = path.join(root, "outside.json");
  const outsideConfig = path.join(root, "outside.yml");
  const probeScript = path.join(root, "probe.ps1");

  try {
    await mkdir(cloudflareDir, { recursive: true });
    await mkdir(customDir, { recursive: true });
    await writeFile(credPath, "{}", "utf8");
    await writeFile(
      configPath,
      `tunnel: ${tunnelId}\ncredentials-file: ${path.join(oldState, "cloudflare", `${tunnelId}.json`).replaceAll("\\", "/")}\n`,
      "utf8"
    );
    await writeFile(customCred, "{}", "utf8");
    await writeFile(customConfig, `tunnel: ${otherTunnelId}\ncredentials-file: custom.json\n`, "utf8");
    await writeFile(outsideCred, "{}", "utf8");
    await writeFile(outsideConfig, `tunnel: ${tunnelId}\ncredentials-file: ${outsideCred.replaceAll("\\", "/")}\n`, "utf8");

    await writeFile(
      probeScript,
      [
        "param([string]$Tools, [string]$StateDir, [string]$SettingsJson)",
        "Set-StrictMode -Version Latest",
        "$ErrorActionPreference = 'Stop'",
        ". $Tools",
        "$settings = $SettingsJson | ConvertFrom-Json",
        "$resolved = Resolve-DevRelayCloudflareNamedConfig -StateDir $StateDir -Settings $settings",
        "$resolved | ConvertTo-Json -Compress"
      ].join("\r\n"),
      "utf8"
    );

    const invokeProbe = async (settings) => run("powershell.exe", [
      "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", probeScript,
      "-Tools", providerTools,
      "-StateDir", stateDir,
      "-SettingsJson", JSON.stringify(settings)
    ]);

    // 1. State-relative paths resolve against the moved stateDir.
    const rel = await invokeProbe({
      tunnelId,
      tunnelName: "devrelay",
      hostname: "devrelay.example.com",
      configPath: "cloudflare/config.yml",
      credentialsPath: `cloudflare/${tunnelId}.json`
    });
    assert.equal(rel.code, 0, rel.stderr);
    assert.equal(JSON.parse(rel.stdout).credentialsPath, credPath);

    // 2. Stale absolute paths from an old checkout still recover via stateDir/cloudflare/<tunnelId>.json.
    const moved = await invokeProbe({
      tunnelId,
      tunnelName: "devrelay",
      hostname: "devrelay.example.com",
      configPath: path.join(oldState, "cloudflare", "config.yml"),
      credentialsPath: path.join(oldState, "cloudflare", `${tunnelId}.json`)
    });
    assert.equal(moved.code, 0, moved.stderr);
    assert.equal(JSON.parse(moved.stdout).credentialsPath, credPath);

    // 3. Legacy settings without tunnelId or credentialsPath recover via moved cloudflare/config.yml.
    const legacy = await invokeProbe({
      tunnelName: "devrelay",
      hostname: "devrelay.example.com",
      configPath: path.join(oldState, "cloudflare", "config.yml")
    });
    assert.equal(legacy.code, 0, legacy.stderr);
    const legacyParsed = JSON.parse(legacy.stdout);
    assert.equal(legacyParsed.tunnelId, tunnelId);
    assert.equal(legacyParsed.credentialsPath, credPath);

    // 4. Explicit external custom config.yml and relative credentials-file continue to work.
    const external = await invokeProbe({
      tunnelName: "devrelay",
      hostname: "devrelay.example.com",
      configPath: customConfig
    });
    assert.equal(external.code, 0, external.stderr);
    assert.equal(JSON.parse(external.stdout).credentialsPath, customCred);

    // 5. Does not borrow credentials from an unrelated fallback config.yml.
    const unrelated = await invokeProbe({
      tunnelId: otherTunnelId,
      tunnelName: "devrelay",
      hostname: "devrelay.example.com",
      configPath: path.join(oldState, "custom.yml")
    });
    assert.notEqual(unrelated.code, 0);
    assert.match(unrelated.stderr, /credentials file is missing/i);

    // 6. Relative traversal escapes are ignored rather than reading outside stateDir.
    const traversal = await invokeProbe({
      tunnelId: "../outside",
      tunnelName: "devrelay",
      hostname: "devrelay.example.com",
      configPath: "..\\..\\outside.yml",
      credentialsPath: "..\\..\\outside.json"
    });
    assert.notEqual(traversal.code, 0);
    assert.match(traversal.stderr, /config file is missing/i);

    // 7. Works even if cloudflare/config.yml was deleted, as long as tunnelId and credentials JSON exist.
    await rm(configPath);
    const noConfig = await invokeProbe({
      tunnelId,
      tunnelName: "devrelay",
      hostname: "devrelay.example.com",
      configPath: path.join(oldState, "cloudflare", "config.yml"),
      credentialsPath: path.join(oldState, "cloudflare", `${tunnelId}.json`)
    });
    assert.equal(noConfig.code, 0, noConfig.stderr);
    assert.equal(JSON.parse(noConfig.stdout).credentialsPath, credPath);
    assert.equal(JSON.parse(noConfig.stdout).sourceConfigPath, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows Cloudflare default tunnel name and active-connector guard match POSIX behavior", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "devrelay-cf-tunnel-name-test-"));
  const probeScript = path.join(root, "probe.ps1");
  const shortHost = "laptop.example.test";
  const longHost = "very-long-machine-alpha-node-01.subdomain.internal.example.test";
  try {
    await writeFile(
      probeScript,
      [
        "param([string]$Tools, [string]$ShortHost, [string]$LongHost)",
        "Set-StrictMode -Version Latest",
        "$ErrorActionPreference = 'Stop'",
        ". $Tools",
        "$shortName = Get-DevRelayDefaultCloudflareTunnelName -Hostname $ShortHost",
        "$longName = Get-DevRelayDefaultCloudflareTunnelName -Hostname $LongHost",
        "$active = [pscustomobject]@{ id = '11111111-2222-3333-4444-555555555555'; connections = @([pscustomobject]@{ id = 'c1' }) }",
        "Assert-DevRelayCloudflareTunnelAvailable -ExistingTunnel $active -LocalNamedConfig ([pscustomobject]@{ tunnelId = '11111111-2222-3333-4444-555555555555' }) -TunnelName 'devrelay'",
        "$rejected = $false",
        "try { Assert-DevRelayCloudflareTunnelAvailable -ExistingTunnel $active -LocalNamedConfig $null -TunnelName 'devrelay' } catch { if ($_.Exception.Message -match 'already has active connector') { $rejected = $true } else { throw } }",
        "[pscustomobject]@{ shortName = $shortName; longName = $longName; rejected = $rejected } | ConvertTo-Json -Compress"
      ].join("\r\n"),
      "utf8"
    );
    const res = await run("powershell.exe", [
      "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", probeScript,
      "-Tools", providerTools,
      "-ShortHost", shortHost,
      "-LongHost", longHost
    ]);
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.shortName, defaultCloudflareTunnelName(shortHost));
    assert.equal(parsed.longName, defaultCloudflareTunnelName(longHost));
    assert.equal(parsed.rejected, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
