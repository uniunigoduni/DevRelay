import path from "node:path";
import { readFile, readdir, stat } from "node:fs/promises";

export const TOOL_NAMES = ["exec", "process_start", "process_read", "process_write", "process_stop", "process_list"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export interface LocalInstructions {
  server?: string;
  tools: Partial<Record<ToolName, string>>;
}

export const MAX_LOCAL_INSTRUCTIONS_BYTES = 16 * 1024;

type Warn = (message: string) => void;

function isToolName(value: string): value is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(value);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function describeError(error: unknown): string {
  return errorCode(error) ?? (error instanceof Error ? error.message : String(error));
}

async function readLocalText(file: string, warn: Warn): Promise<string | undefined> {
  const tooLarge = `ignored ${file}: larger than ${MAX_LOCAL_INSTRUCTIONS_BYTES} bytes`;
  let bytes: Uint8Array;
  try {
    // Check before opening: reading a FIFO would block startup and a huge file would be loaded whole.
    const info = await stat(file);
    if (!info.isFile()) {
      warn(`ignored ${file}: not a regular file`);
      return undefined;
    }
    if (info.size > MAX_LOCAL_INSTRUCTIONS_BYTES) {
      warn(tooLarge);
      return undefined;
    }
    bytes = await readFile(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") warn(`ignored ${file}: ${describeError(error)}`);
    return undefined;
  }
  // stat can under-report: the file may have grown since, and virtual file systems often report a size of 0.
  if (bytes.byteLength > MAX_LOCAL_INSTRUCTIONS_BYTES) {
    warn(tooLarge);
    return undefined;
  }

  let text: string;
  try {
    // A fatal decoder rejects malformed input instead of substituting U+FFFD; it also drops a leading BOM.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    warn(`ignored ${file}: not valid UTF-8`);
    return undefined;
  }
  return text.replace(/\r\n?/g, "\n").trim() || undefined;
}

async function listToolFiles(dir: string, warn: Warn): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") warn(`ignored ${dir}: ${describeError(error)}`);
    return [];
  }
  // Dotfiles are editor and file-manager leftovers such as "._exec.md", not instructions.
  return names.filter((name) => name.endsWith(".md") && !name.startsWith(".")).sort();
}

/**
 * Loads operator-provided text from `<stateDir>/instructions/`. Unusable files are reported through
 * `warn` and skipped, so a bad file never prevents the server from starting.
 */
export async function loadLocalInstructions(
  stateDir: string,
  warn: Warn = (message) => console.error(`[DevRelay] local instructions: ${message}`)
): Promise<LocalInstructions> {
  const root = path.join(stateDir, "instructions");
  const instructions: LocalInstructions = { tools: {} };

  const server = await readLocalText(path.join(root, "server.md"), warn);
  if (server) instructions.server = server;

  const toolsDir = path.join(root, "tools");
  for (const name of await listToolFiles(toolsDir, warn)) {
    const file = path.join(toolsDir, name);
    const tool = name.slice(0, -".md".length);
    // Compare the listed name, not an opened path, so the match is exact on case-insensitive file systems too.
    if (!isToolName(tool)) {
      warn(`ignored ${file}: "${tool}" is not a tool (expected one of ${TOOL_NAMES.join(", ")})`);
      continue;
    }
    const text = await readLocalText(file, warn);
    if (text) instructions.tools[tool] = text;
  }

  return instructions;
}

export function appendLocalText(builtIn: string, local: string | undefined): string {
  return local ? `${builtIn}\n\n${local}` : builtIn;
}

export function localInstructionTargets(instructions: LocalInstructions): string[] {
  return [
    ...(instructions.server ? ["server"] : []),
    ...TOOL_NAMES.filter((tool) => instructions.tools[tool])
  ];
}
