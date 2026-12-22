import assert from "node:assert/strict";
import test from "node:test";
import { PipeTextDecoder, detectWindowsPipeEncoding, resolveOutputEncoding } from "../src/pipe-text-decoder.js";

test("PipeTextDecoder preserves UTF-8 across chunk boundaries", () => {
  const decoder = new PipeTextDecoder("utf8");
  const bytes = Buffer.from("日本語テスト", "utf8");
  let text = "";
  text += decoder.push(bytes.subarray(0, 1));
  text += decoder.push(bytes.subarray(1, 5));
  text += decoder.push(bytes.subarray(5));
  text += decoder.end();
  assert.equal(text, "日本語テスト");
});

test("PipeTextDecoder preserves CP932 across chunk boundaries", () => {
  const decoder = new PipeTextDecoder("cp932");
  const bytes = Buffer.from("93fa967b8cea836583588367", "hex");
  let text = decoder.push(bytes.subarray(0, 1));
  text += decoder.push(bytes.subarray(1, 4));
  text += decoder.push(bytes.subarray(4));
  text += decoder.end();
  assert.equal(text, "日本語テスト");
});

test("PipeTextDecoder does not misclassify valid-looking CP932 as UTF-8", () => {
  const decoder = new PipeTextDecoder("cp932");
  const bytes = Buffer.from("e0a08140", "hex");
  assert.equal(decoder.push(bytes) + decoder.end(), "燿　");
});

test("PipeTextDecoder supports OEM code pages through iconv-lite", () => {
  const decoder = new PipeTextDecoder("cp437");
  assert.equal(decoder.push(Buffer.from([0x82])) + decoder.end(), "é");
});

test("PipeTextDecoder UTF-8 fast path handles aliases, empty buffers, and 4-byte code points", () => {
  for (const enc of ["utf8", "UTF-8", "cp65001"]) {
    assert.equal(resolveOutputEncoding(enc, "utf8"), enc);
    const decoder = new PipeTextDecoder(enc);
    const bytes = Buffer.from("🚀日本語", "utf8");
    let text = "";
    text += decoder.push(Buffer.alloc(0));
    text += decoder.push(bytes.subarray(0, 2));
    text += decoder.push(bytes.subarray(2, 5));
    text += decoder.push(bytes.subarray(5));
    text += decoder.end();
    assert.equal(text, "🚀日本語");
  }
  assert.throws(() => resolveOutputEncoding("not-a-real-encoding-xyz", "utf8"), /Unsupported output encoding/);
});

test("detectWindowsPipeEncoding returns a stable cached encoding", () => {
  const first = detectWindowsPipeEncoding();
  const second = detectWindowsPipeEncoding();
  assert.equal(first, second);
  assert.ok(first.length > 0);
});
