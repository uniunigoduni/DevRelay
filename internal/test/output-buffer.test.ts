import assert from "node:assert/strict";
import test from "node:test";
import { OutputBuffer } from "../src/output-buffer.js";

test("OutputBuffer uses cursors for incremental reads", () => {
  const buffer = new OutputBuffer(10_000);
  buffer.push("stdout", "first");
  buffer.push("stderr", "second");

  const first = buffer.read(0, 10_000);
  assert.equal(first.events.length, 2);
  assert.equal(first.nextCursor, 2);
  assert.equal(first.truncated, false);

  buffer.push("stdout", "third");
  const second = buffer.read(first.nextCursor, 10_000);
  assert.deepEqual(second.events.map((event) => event.text), ["third"]);
  assert.equal(second.nextCursor, 3);
});

test("OutputBuffer reports when old output was discarded", () => {
  const buffer = new OutputBuffer(20);
  buffer.push("stdout", "1234567890123456");
  buffer.push("stdout", "abcdefghijklmnop");
  const read = buffer.read(0, 100);
  assert.equal(read.truncated, true);
  assert.ok(read.oldestCursor > 0);
});

test("OutputBuffer preserves cursor indexing and streams across deque compaction", () => {
  const buffer = new OutputBuffer(200);
  for (let i = 0; i < 2_500; i++) {
    buffer.push(i % 2 === 0 ? "stdout" : "stderr", `line-${String(i).padStart(4, "0")}\n`);
  }

  const all = buffer.read(0, 1_000);
  assert.equal(all.truncated, true);
  assert.equal(all.oldestCursor, all.events[0]!.cursor);
  assert.equal(all.nextCursor, 2_500);
  assert.equal(all.events.at(-1)?.text, "line-2499\n");

  const midCursor = all.oldestCursor + 5;
  const fromMid = buffer.read(midCursor, 1_000);
  assert.equal(fromMid.truncated, false);
  assert.equal(fromMid.events[0]!.cursor, midCursor);
  assert.equal(fromMid.events.length, all.events.length - 5);

  const atTail = buffer.read(2_500, 1_000);
  assert.equal(atTail.events.length, 0);
  assert.equal(atTail.nextCursor, 2_500);
  assert.equal(atTail.truncated, false);

  const collected = buffer.collectStreams(1_000);
  assert.equal(collected.truncated, true);
  assert.equal(
    collected.stdout,
    all.events.filter((e) => e.stream === "stdout").map((e) => e.text).join("")
  );
  assert.equal(
    collected.stderr,
    all.events.filter((e) => e.stream === "stderr").map((e) => e.text).join("")
  );
});

test("OutputBuffer splits large pushes into 16 KiB events and retains at least one event", () => {
  const buffer = new OutputBuffer(10_000);
  const big = "a".repeat(20_000) + "b".repeat(5_000);
  buffer.push("stdout", big);
  const read = buffer.read(0, 1_000);
  assert.equal(read.truncated, true);
  assert.equal(read.events.length, 1);
  assert.equal(read.events[0]!.text, "a".repeat(3_616) + "b".repeat(5_000));
});
