import type { OutputEvent } from "./types.js";

const MAX_EVENT_CHARS = 16_384;
const COMPACT_MIN_HEAD = 1_024;

let cachedTimestampMs = -1;
let cachedTimestampIso = "";

function nowIso(): string {
  const now = Date.now();
  if (now !== cachedTimestampMs) {
    cachedTimestampMs = now;
    cachedTimestampIso = new Date(now).toISOString();
  }
  return cachedTimestampIso;
}

export interface OutputReadResult {
  events: OutputEvent[];
  nextCursor: number;
  oldestCursor: number;
  truncated: boolean;
}

export interface CollectedStreams {
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export class OutputBuffer {
  private events: OutputEvent[] = [];
  private head = 0;
  private totalChars = 0;
  private nextCursor = 0;

  constructor(
    private readonly maxChars: number,
    private readonly recordTimestamps = true
  ) {}

  push(stream: OutputEvent["stream"], text: string): void {
    const len = text.length;
    if (len === 0) return;

    const timestamp = this.recordTimestamps ? nowIso() : "";
    if (len <= MAX_EVENT_CHARS) {
      this.events.push({
        cursor: this.nextCursor++,
        stream,
        text,
        timestamp
      });
      this.totalChars += len;
    } else {
      for (let offset = 0; offset < len; offset += MAX_EVENT_CHARS) {
        const chunk = text.slice(offset, offset + MAX_EVENT_CHARS);
        this.events.push({
          cursor: this.nextCursor++,
          stream,
          text: chunk,
          timestamp
        });
        this.totalChars += chunk.length;
      }
    }
    this.trim();
  }

  read(cursor = 0, maxChars = 65_536): OutputReadResult {
    const len = this.events.length;
    const oldestCursor = this.head < len ? this.events[this.head]!.cursor : this.nextCursor;
    const effectiveCursor = Math.max(cursor, oldestCursor);
    const selected: OutputEvent[] = [];
    let usedChars = 0;

    if (effectiveCursor < this.nextCursor) {
      const startIdx = this.head + (effectiveCursor - oldestCursor);
      for (let i = startIdx; i < len; i++) {
        const event = this.events[i]!;
        if (selected.length > 0 && usedChars + event.text.length > maxChars) break;

        // A single buffered event is at most 16 KiB. If maxChars is smaller,
        // return the whole event so advancing the cursor never loses bytes.
        selected.push(event);
        usedChars += event.text.length;
        if (usedChars >= maxChars) break;
      }
    }

    const nextCursor = selected.length > 0
      ? selected[selected.length - 1]!.cursor + 1
      : effectiveCursor;

    return {
      events: selected,
      nextCursor,
      oldestCursor,
      truncated: cursor < oldestCursor
    };
  }

  collectStreams(maxChars: number): CollectedStreams {
    const len = this.events.length;
    const oldestCursor = this.head < len ? this.events[this.head]!.cursor : this.nextCursor;
    const stdoutParts: string[] = [];
    const stderrParts: string[] = [];
    let usedChars = 0;
    let count = 0;

    for (let i = this.head; i < len; i++) {
      const event = this.events[i]!;
      if (count > 0 && usedChars + event.text.length > maxChars) break;

      if (event.stream === "stdout") stdoutParts.push(event.text);
      else stderrParts.push(event.text);
      usedChars += event.text.length;
      count++;
      if (usedChars >= maxChars) break;
    }

    return {
      stdout: stdoutParts.length <= 1 ? (stdoutParts[0] ?? "") : stdoutParts.join(""),
      stderr: stderrParts.length <= 1 ? (stderrParts[0] ?? "") : stderrParts.join(""),
      truncated: oldestCursor > 0
    };
  }

  private trim(): void {
    while (this.totalChars > this.maxChars && this.events.length - this.head > 1) {
      const removed = this.events[this.head]!;
      this.events[this.head] = undefined as unknown as OutputEvent;
      this.head++;
      this.totalChars -= removed.text.length;
    }

    if (this.head >= COMPACT_MIN_HEAD && this.head * 2 >= this.events.length) {
      this.events = this.events.slice(this.head);
      this.head = 0;
    }
  }
}
