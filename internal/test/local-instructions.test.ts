import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_LOCAL_INSTRUCTIONS_BYTES,
  TOOL_NAMES,
  appendLocalText,
  loadLocalInstructions,
  localInstructionTargets
} from "../src/local-instructions.js";

const mainPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/main.js");
const TIMEOUT_MS = 20_000;

async function withStateDir(run: (stateDir: string) => Promise<void>): Promise<void> {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "devrelay-instructions-"));
  try {
    await run(stateDir);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

async function writeInstruction(stateDir: string, name: string, content: string | Uint8Array): Promise<string> {
  const file = path.join(stateDir, "instructions", name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

async function load(stateDir: string) {
  const warnings: string[] = [];
  const instructions = await loadLocalInstructions(stateDir, (message) => warnings.push(message));
  return { instructions, warnings };
}

test("no local instructions are loaded when none exist", async () => {
  await withStateDir(async (stateDir) => {
    assert.deepEqual(await load(stateDir), { instructions: { tools: {} }, warnings: [] });
    assert.deepEqual(await load(path.join(stateDir, "missing")), { instructions: { tools: {} }, warnings: [] });
  });
});

test("local instructions are normalized and empty files are ignored", async () => {
  await withStateDir(async (stateDir) => {
    await writeInstruction(stateDir, "server.md", "\uFEFF\r\n  Long jobs go to the job queue.\r\nSecond line.\rThird line.\r\n\r\n");
    await writeInstruction(stateDir, "tools/exec.md", "Builds take several minutes here.\n");
    await writeInstruction(stateDir, "tools/process_read.md", " \r\n\t\n");
    await writeInstruction(stateDir, "tools/process_stop.md", "a".repeat(MAX_LOCAL_INSTRUCTIONS_BYTES));
    assert.deepEqual(await load(stateDir), {
      instructions: {
        server: "Long jobs go to the job queue.\nSecond line.\nThird line.",
        tools: { exec: "Builds take several minutes here.", process_stop: "a".repeat(MAX_LOCAL_INSTRUCTIONS_BYTES) }
      },
      warnings: []
    });
  });
});

test("unusable local instruction files are skipped with a warning", async () => {
  const cases: Array<{ name: string; content?: string | Uint8Array; reason: RegExp }> = [
    { name: "tools/exec.md", content: "a".repeat(MAX_LOCAL_INSTRUCTIONS_BYTES + 1), reason: /larger than 16384 bytes$/ },
    // The limit counts bytes, not characters: this text is well under 16384 characters.
    { name: "server.md", content: "あ".repeat(Math.floor(MAX_LOCAL_INSTRUCTIONS_BYTES / 3) + 1), reason: /larger than 16384 bytes$/ },
    { name: "server.md", content: Uint8Array.from([0xff, 0xfe, 0x41]), reason: /not valid UTF-8$/ },
    { name: "tools/process_write.md", reason: /not a regular file$/ },
    { name: "tools/process-start.md", content: "text", reason: /"process-start" is not a tool \(expected one of exec, process_start, / },
    { name: "tools/EXEC.md", content: "text", reason: /"EXEC" is not a tool / }
  ];

  for (const { name, content, reason } of cases) {
    await withStateDir(async (stateDir) => {
      const file = content === undefined
        ? path.join(stateDir, "instructions", name)
        : await writeInstruction(stateDir, name, content);
      if (content === undefined) await mkdir(file, { recursive: true });
      await writeInstruction(stateDir, "tools/process_list.md", "Still loaded.");
      await writeInstruction(stateDir, "tools/notes.txt", "Not an instruction file.");
      await writeInstruction(stateDir, "tools/._process_list.md", "Not an instruction file.");

      const { instructions, warnings } = await load(stateDir);
      assert.deepEqual(instructions, { tools: { process_list: "Still loaded." } }, name);
      assert.equal(warnings.length, 1, `${name}: ${warnings.join(" | ")}`);
      assert.equal(warnings[0]!.startsWith(`ignored ${file}: `), true, warnings[0]);
      assert.match(warnings[0]!, reason);
    });
  }
});

test("local text is appended as a separate paragraph", () => {
  assert.equal(appendLocalText("built-in", undefined), "built-in");
  assert.equal(appendLocalText("built-in", "local"), "built-in\n\nlocal");
  assert.deepEqual(localInstructionTargets({ tools: {} }), []);
  assert.deepEqual(localInstructionTargets({ server: "s", tools: { process_list: "l", exec: "e" } }), ["server", "exec", "process_list"]);
});

interface JsonRpcMessage {
  id?: number;
  result?: Record<string, unknown>;
}

// What an MCP client can observe from a running server.
interface McpSurface {
  initialize: Record<string, unknown>;
  descriptions: Record<string, string>;
  stderr: string;
}

const initializeRequest = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "devrelay-test", version: "0" } }
};
const initializedNotification = { jsonrpc: "2.0", method: "notifications/initialized" };
const listToolsRequest = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

function startServer(stateDir: string, args: string[] = []) {
  // Start from a clean configuration: the developer's own DevRelay settings must not reach the test server.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("DEVRELAY_")));
  const child = spawn(process.execPath, [mainPath, ...args], { env: { ...env, DEVRELAY_STATE_DIR: stateDir }, windowsHide: true });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));

  return {
    child,
    stderr: () => stderr,
    async within<T>(step: string, work: Promise<T>): Promise<T> {
      let timer: NodeJS.Timeout | undefined;
      const failure = (reason: string) => new Error(`${step}: ${reason}\n--- server stderr ---\n${stderr}`);
      try {
        return await Promise.race([
          work,
          exited.then(() => { throw failure("the server exited"); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failure("timed out")), TIMEOUT_MS); })
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async stop(): Promise<void> {
      const forced = setTimeout(() => child.kill("SIGKILL"), 5_000);
      child.kill();
      await exited;
      clearTimeout(forced);
    }
  };
}

function surface(initialize: JsonRpcMessage, list: JsonRpcMessage, stderr: string): McpSurface {
  assert.ok(initialize.result, `initialize failed: ${JSON.stringify(initialize)}`);
  assert.ok(list.result, `tools/list failed: ${JSON.stringify(list)}`);
  const tools = list.result.tools as Array<{ name: string; description: string }>;
  return {
    initialize: initialize.result,
    descriptions: Object.fromEntries(tools.map((tool) => [tool.name, tool.description])),
    stderr
  };
}

async function describeOverStdio(stateDir: string): Promise<McpSurface> {
  const server = startServer(stateDir);
  try {
    const lines = createInterface({ input: server.child.stdout })[Symbol.asyncIterator]();
    const send = (message: unknown) => server.child.stdin.write(`${JSON.stringify(message)}\n`);
    const response = async (id: number): Promise<JsonRpcMessage> => {
      for (;;) {
        const line = await lines.next();
        if (line.done) throw new Error("the server closed stdout");
        const message = JSON.parse(line.value) as JsonRpcMessage;
        if (message.id === id) return message;
      }
    };

    send(initializeRequest);
    const initialize = await server.within("stdio initialize", response(1));
    send(initializedNotification);
    send(listToolsRequest);
    const list = await server.within("stdio tools/list", response(2));
    return surface(initialize, list, server.stderr());
  } finally {
    await server.stop();
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("Could not reserve a local port.");
  return address.port;
}

async function describeOverHttp(stateDir: string): Promise<McpSurface> {
  const port = await freePort();
  const server = startServer(stateDir, ["--http", "--host", "127.0.0.1", "--port", String(port)]);
  try {
    const post = async (message: unknown): Promise<JsonRpcMessage> => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18"
        },
        body: JSON.stringify(message)
      });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      // Streamable HTTP may answer with plain JSON or with a server-sent event carrying the JSON.
      const data = body.split(/\r?\n/).find((line) => line.startsWith("data:"));
      return JSON.parse(data ? data.slice("data:".length) : body) as JsonRpcMessage;
    };
    const listening = async (): Promise<void> => {
      while (!server.stderr().includes("HTTP MCP listening")) await new Promise((resolve) => setTimeout(resolve, 25));
    };

    await server.within("HTTP startup", listening());
    const initialize = await server.within("HTTP initialize", post(initializeRequest));
    const list = await server.within("HTTP tools/list", post(listToolsRequest));
    return surface(initialize, list, server.stderr());
  } finally {
    await server.stop();
  }
}

for (const [transport, describeServer] of [["stdio", describeOverStdio], ["HTTP", describeOverHttp]] as const) {
  test(`${transport} clients receive local instructions in addition to the built-in text`, async () => {
    await withStateDir(async (stateDir) => {
      const builtIn = await describeServer(stateDir);
      assert.equal(Object.hasOwn(builtIn.initialize, "instructions"), false);
      // TOOL_NAMES decides which file names are accepted, so it must match the tools actually served.
      assert.deepEqual(Object.keys(builtIn.descriptions).sort(), [...TOOL_NAMES].sort());
      assert.doesNotMatch(builtIn.stderr, /local instructions/);

      const server = "Long jobs go to the job queue, not to exec.\n長い処理はジョブキューへ。";
      const exec = "Builds take several minutes on this machine.\nStart them with process_start instead.";
      await writeInstruction(stateDir, "server.md", `${server}\n`);
      await writeInstruction(stateDir, "tools/exec.md", `${exec}\n`);

      const local = await describeServer(stateDir);
      assert.equal(local.initialize.instructions, server);
      assert.deepEqual(local.descriptions, { ...builtIn.descriptions, exec: `${builtIn.descriptions.exec}\n\n${exec}` });
      assert.match(local.stderr, /\[DevRelay\] local instructions loaded for: server, exec\r?\n/);
    });
  });
}
