import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { IPty } from "node-pty";
import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OutputBuffer } from "./output-buffer.js";
import { PipeTextDecoder, detectWindowsPipeEncoding, resolveOutputEncoding } from "./pipe-text-decoder.js";
import { writeAudit } from "./audit-log.js";
import type { CommandSpec, ProcessSnapshot, ShellMode } from "./types.js";

const DEFAULT_PROCESS_BUFFER_CHARS = 1_048_576;
const DEFAULT_EXEC_OUTPUT_CHARS = 524_288;
const COMPLETED_RETENTION_MS = 10 * 60 * 1000;
const FAST_WIN_CMD_MAX_LENGTH = 7_500;
const INTERNAL_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WINDOWS_SHELL_NORMALIZER = join(INTERNAL_ROOT, "scripts", "Normalize-WindowsShell.ps1");
const POWERSHELL_TEMP_DIR = join(INTERNAL_ROOT, ".devrelay", "powershell-temp");
const POWERSHELL_SCRIPT_PREFIX = [
  "$utf8 = New-Object System.Text.UTF8Encoding $false",
  "[Console]::OutputEncoding = $utf8",
  "$OutputEncoding = $utf8"
].join("\r\n");
const POWERSHELL_SCRIPT_FOOTER = [
  "if ($?) { exit 0 }",
  "exit 1"
].join("\r\n");

let ptyModulePromise: Promise<typeof import("node-pty")> | undefined;
let powershellTempDirPromise: Promise<void> | undefined;

function loadNodePty(): Promise<typeof import("node-pty")> {
  return (ptyModulePromise ??= import("node-pty"));
}

function ensurePowershellTempDir(): Promise<void> {
  if (!powershellTempDirPromise) {
    powershellTempDirPromise = mkdir(POWERSHELL_TEMP_DIR, { recursive: true }).then(() => undefined, (error) => {
      powershellTempDirPromise = undefined;
      throw error;
    });
  }
  return powershellTempDirPromise;
}

function canUseFastWindowsCmd(command: string): boolean {
  return command.length <= FAST_WIN_CMD_MAX_LENGTH && !/[\r\n\0]/.test(command);
}

interface SessionInternal extends ProcessSnapshot {
  child?: ChildProcessWithoutNullStreams;
  pty?: IPty;
  buffer: OutputBuffer;
  activityWaiters: Set<() => void>;
  exitPromise: Promise<void>;
  cleanupTimer?: NodeJS.Timeout;
  tempScriptPath?: string;
}

interface Invocation {
  file: string;
  args: string[];
  shell: ShellMode;
  outputEncoding: string;
  windowsVerbatimArguments?: boolean;
  extraEnv?: Record<string, string>;
  tempScriptPath?: string;
}

export interface ExecuteOptions {
  stdin?: string;
  timeoutMs?: number;
  maxOutputChars?: number;
}

export interface ReadOptions {
  cursor?: number;
  maxChars?: number;
  waitMs?: number;
}

export interface StartOptions {
  terminal?: boolean;
  columns?: number;
  rows?: number;
}

export interface TerminalResize { columns: number; rows: number; }

export class ProcessManager {
  private readonly sessions = new Map<string, SessionInternal>();

  async execute(spec: CommandSpec, options: ExecuteOptions = {}) {
    const maxOutputChars = options.maxOutputChars ?? DEFAULT_EXEC_OUTPUT_CHARS;
    writeAudit("exec.start", { command: spec.command, cwd: spec.cwd ?? null, shell: spec.shell ?? "auto" });
    const session = await this.spawnSession(spec, maxOutputChars, false);
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    if (!session.child) throw new Error("Internal error: exec session has no child process.");
    if (options.stdin !== undefined) session.child.stdin.end(options.stdin);
    else session.child.stdin.end();

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        void this.killTree(session.pid, true);
      }, options.timeoutMs);
      timer.unref();
    }

    await session.exitPromise;
    if (timer) clearTimeout(timer);

    const { stdout, stderr, truncated } = session.buffer.collectStreams(maxOutputChars);

    writeAudit("exec.end", { command: spec.command, exitCode: session.exitCode, timedOut });

    return {
      ok: session.exitCode === 0 && !timedOut,
      exitCode: session.exitCode,
      signal: session.signal,
      timedOut,
      stdout,
      stderr,
      truncated,
      startedAt: session.startedAt,
      endedAt: session.endedAt
    };
  }

  async start(spec: CommandSpec, maxBufferChars = DEFAULT_PROCESS_BUFFER_CHARS, options: StartOptions = {}): Promise<ProcessSnapshot> {
    const session = await this.spawnSession(spec, maxBufferChars, true, options);
    this.sessions.set(session.id, session);
    writeAudit("process.start", { processId: session.id, pid: session.pid, command: spec.command, cwd: spec.cwd ?? null, shell: spec.shell ?? "auto", terminal: session.terminal });
    return this.snapshot(session);
  }

  async read(id: string, options: ReadOptions = {}) {
    const session = this.requireSession(id);
    let result = session.buffer.read(options.cursor ?? 0, options.maxChars ?? 65_536);

    if (result.events.length === 0 && session.running && (options.waitMs ?? 0) > 0) {
      await this.waitForActivity(session, options.waitMs!);
      result = session.buffer.read(options.cursor ?? 0, options.maxChars ?? 65_536);
    }

    return {
      ...result,
      process: this.snapshot(session)
    };
  }

  async write(id: string, data: string, end = false, resize?: TerminalResize) {
    const session = this.requireSession(id);
    if (!session.running) throw new Error(`Process ${id} is not running.`);

    if (session.terminal) {
      if (!session.pty) throw new Error(`Terminal process ${id} is unavailable.`);
      if (end) throw new Error("end=true is not supported for terminal sessions; use process_stop.");
      if (resize) {
        session.pty.resize(resize.columns, resize.rows);
        session.columns = resize.columns;
        session.rows = resize.rows;
      }
      if (data) session.pty.write(data);
      return { bytes: Buffer.byteLength(data), ended: false, terminal: true, columns: session.columns, rows: session.rows };
    }

    if (!session.child) throw new Error(`Process ${id} has no stdin.`);
    await new Promise<void>((resolve, reject) => {
      const callback = (error?: Error | null) => error ? reject(error) : resolve();
      if (end) session.child!.stdin.end(data, callback);
      else session.child!.stdin.write(data, callback);
    });
    return { bytes: Buffer.byteLength(data), ended: end, terminal: false };
  }

  async stop(id: string, force = true): Promise<ProcessSnapshot> {
    const session = this.requireSession(id);
    if (session.cleanupTimer) clearTimeout(session.cleanupTimer);

    if (session.running) {
      if (session.terminal && session.pty) {
        try { session.pty.kill(process.platform === "win32" ? undefined : (force ? "SIGKILL" : "SIGTERM")); } catch { /* already gone */ }
      } else {
        await this.killTree(session.pid, force);
      }
      await this.waitWithTimeout(session.exitPromise, 3000);
    }

    this.cleanupTempScript(session);
    const snapshot = this.snapshot(session);
    writeAudit("process.stop", { processId: session.id, pid: session.pid, command: session.command, exitCode: session.exitCode });
    this.sessions.delete(id);
    return snapshot;
  }

  list(): ProcessSnapshot[] {
    return [...this.sessions.values()].map((session) => this.snapshot(session));
  }

  async stopAll(force = true): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map(async (id) => {
      try {
        await this.stop(id, force);
      } catch {
        // Best-effort shutdown.
      }
    }));
  }

  private async spawnSession(
    spec: CommandSpec,
    maxBufferChars: number,
    retain: boolean,
    options: StartOptions = {}
  ): Promise<SessionInternal> {
    const terminal = options.terminal === true;
    const invocation = await this.resolveInvocation(spec, terminal);
    const buffer = new OutputBuffer(maxBufferChars, retain);
    const activityWaiters = new Set<() => void>();
    const startedAt = new Date().toISOString();
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
    const columns = terminal ? (options.columns ?? 120) : null;
    const rows = terminal ? (options.rows ?? 30) : null;
    const env = spec.env || invocation.extraEnv
      ? { ...process.env, ...spec.env, ...invocation.extraEnv }
      : undefined;

    let child: ChildProcessWithoutNullStreams | undefined;
    let pty: IPty | undefined;
    let pid: number;

    try {
      if (terminal) {
        const { spawn: spawnPty } = await loadNodePty();
        pty = spawnPty(invocation.file, invocation.args, {
          name: "xterm-256color",
          cols: columns!,
          rows: rows!,
          cwd: spec.cwd ?? process.cwd(),
          env: env ?? (process.env as Record<string, string>),
          useConpty: process.platform === "win32"
        });
        pid = pty.pid;
      } else {
        child = spawn(invocation.file, invocation.args, {
          cwd: spec.cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          detached: process.platform !== "win32"
        });
        await new Promise<void>((resolve, reject) => {
          child!.once("spawn", resolve);
          child!.once("error", reject);
        });
        pid = child.pid!;
      }
    } catch (error) {
      if (invocation.tempScriptPath) {
        void unlink(invocation.tempScriptPath).catch(() => {});
      }
      throw error;
    }

    const session: SessionInternal = {
      id: `p_${randomUUID()}`, pid, command: spec.command, cwd: spec.cwd,
      shell: invocation.shell, terminal, columns, rows, running: true,
      exitCode: null, signal: null, startedAt, endedAt: null,
      child, pty, buffer, activityWaiters, exitPromise,
      tempScriptPath: invocation.tempScriptPath
    };

    const notifyActivity = () => {
      if (activityWaiters.size === 0) return;
      for (const wake of [...activityWaiters]) wake();
    };

    let finalized = false;
    const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
      if (finalized) return;
      finalized = true;
      session.running = false;
      session.exitCode = code;
      session.signal = signal;
      session.endedAt = new Date().toISOString();
      this.cleanupTempScript(session);
      notifyActivity();
      resolveExit();
      if (retain) {
        writeAudit("process.exit", { processId: session.id, pid: session.pid, command: session.command, exitCode: code, signal, terminal });
        session.cleanupTimer = setTimeout(() => this.sessions.delete(session.id), COMPLETED_RETENTION_MS);
        session.cleanupTimer.unref();
      }
    };

    if (pty) {
      pty.onData((text) => { buffer.push("stdout", text); notifyActivity(); });
      pty.onExit(({ exitCode }) => finalize(exitCode, null));
    } else if (child) {
      const stdoutDecoder = new PipeTextDecoder(invocation.outputEncoding);
      const stderrDecoder = new PipeTextDecoder(invocation.outputEncoding);
      const pushDecoded = (stream: "stdout" | "stderr", text: string) => {
        if (!text) return;
        buffer.push(stream, text);
        notifyActivity();
      };
      child.stdout.on("data", (chunk: Buffer) => pushDecoded("stdout", stdoutDecoder.push(chunk)));
      child.stderr.on("data", (chunk: Buffer) => pushDecoded("stderr", stderrDecoder.push(chunk)));
      child.stdout.on("end", () => pushDecoded("stdout", stdoutDecoder.end()));
      child.stderr.on("end", () => pushDecoded("stderr", stderrDecoder.end()));
      child.once("close", finalize);
      child.once("error", (error) => {
        buffer.push("stderr", `[DevRelay process error] ${error.message}\n`);
        finalize(child!.exitCode, child!.signalCode);
      });
    }

    return session;
  }

  private async resolveInvocation(spec: CommandSpec, terminal = false): Promise<Invocation> {
    const shell = spec.shell ?? "auto";
    const utf8 = () => resolveOutputEncoding(spec.outputEncoding, "utf8");
    const system = () => spec.outputEncoding
      ? resolveOutputEncoding(spec.outputEncoding, "utf8")
      : detectWindowsPipeEncoding();
    const commandBase64 = () => Buffer.from(spec.command, "utf8").toString("base64");
    const normalizedWindowsShell = (mode: "cmd" | "powershell") => ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WINDOWS_SHELL_NORMALIZER, "-Mode", mode, "-CommandBase64", commandBase64()];

    if (shell === "direct") return { file: spec.command, args: spec.args ?? [], shell, outputEncoding: utf8() };
    if (spec.args?.length) throw new Error("args is supported only when shell is 'direct'.");

    if (shell === "powershell") {
      if (process.platform === "win32" && !terminal && !spec.outputEncoding) {
        const tempScriptPath = await this.writeNormalizedPowershellScript(spec.command);
        return {
          file: "powershell.exe",
          args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", tempScriptPath],
          shell,
          outputEncoding: "utf8",
          tempScriptPath
        };
      }
      return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-Command", spec.command], shell, outputEncoding: process.platform === "win32" ? system() : utf8() };
    }
    if (shell === "pwsh") return { file: "pwsh.exe", args: ["-NoLogo", "-NoProfile", "-Command", spec.command], shell, outputEncoding: utf8() };

    const cmdShell = shell === "cmd" || (shell === "auto" && process.platform === "win32");
    if (cmdShell) {
      if (process.platform === "win32" && !terminal && !spec.outputEncoding) {
        if (canUseFastWindowsCmd(spec.command)) {
          return {
            file: process.env.ComSpec ?? "cmd.exe",
            args: ["/d", "/v:on", "/c", 'chcp 65001>nul & "%ComSpec%" /d /s /c "!__DEVRELAY_CMD__!"'],
            shell,
            outputEncoding: "utf8",
            windowsVerbatimArguments: true,
            extraEnv: { __DEVRELAY_CMD__: spec.command }
          };
        }
        return { file: "powershell.exe", args: normalizedWindowsShell("cmd"), shell, outputEncoding: "utf8" };
      }
      return { file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", spec.command], shell, outputEncoding: process.platform === "win32" ? system() : utf8() };
    }

    return { file: process.env.SHELL ?? "/bin/sh", args: ["-lc", spec.command], shell, outputEncoding: utf8() };
  }

  private async writeNormalizedPowershellScript(command: string): Promise<string> {
    await ensurePowershellTempDir();
    const tempPath = join(POWERSHELL_TEMP_DIR, `command-${randomUUID().replace(/-/g, "")}.ps1`);
    const scriptText = `\uFEFF${POWERSHELL_SCRIPT_PREFIX}\r\n${command}\r\n${POWERSHELL_SCRIPT_FOOTER}\r\n`;
    await writeFile(tempPath, Buffer.from(scriptText, "utf16le"));
    return tempPath;
  }

  private cleanupTempScript(session: SessionInternal): void {
    const tempScriptPath = session.tempScriptPath;
    if (!tempScriptPath) return;
    session.tempScriptPath = undefined;
    void unlink(tempScriptPath).catch(() => {});
  }

  private async killTree(pid: number, force: boolean): Promise<void> {
    if (process.platform === "win32") {
      await new Promise<void>((resolve) => {
        const args = ["/PID", String(pid), "/T"];
        if (force) args.push("/F");
        const killer = spawn("taskkill.exe", args, { stdio: "ignore", windowsHide: true });
        killer.once("error", () => resolve());
        killer.once("close", () => resolve());
      });
      return;
    }

    const signal: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
    try {
      process.kill(-pid, signal);
    } catch {
      try { process.kill(pid, signal); } catch { /* already gone */ }
    }
  }

  private requireSession(id: string): SessionInternal {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown process: ${id}`);
    return session;
  }

  private snapshot(session: SessionInternal): ProcessSnapshot {
    return {
      id: session.id,
      pid: session.pid,
      command: session.command,
      cwd: session.cwd,
      shell: session.shell,
      terminal: session.terminal,
      columns: session.columns,
      rows: session.rows,
      running: session.running,
      exitCode: session.exitCode,
      signal: session.signal,
      startedAt: session.startedAt,
      endedAt: session.endedAt
    };
  }

  private waitForActivity(session: SessionInternal, waitMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        session.activityWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref();
      session.activityWaiters.add(done);
    });
  }

  private waitWithTimeout(promise: Promise<void>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      void promise.then(done, done);
    });
  }
}
