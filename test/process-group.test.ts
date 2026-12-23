import assert from "node:assert/strict";
import test from "node:test";
import { createBoundedLineReader } from "../src/drivers/process-group.js";

test("bounded line reader preserves split UTF-8, CRLF, empty lines, and the final line", () => {
  const lines: string[] = [];
  const reader = createBoundedLineReader((line) => lines.push(line), 64);
  const bytes = Buffer.from("first\r\n\n中文🙂\r\nlast");
  for (const byte of bytes) reader.push(Buffer.from([byte]));
  assert.deepEqual(lines, ["first", "", "中文🙂"]);
  reader.flush();
  reader.flush();
  assert.deepEqual(lines, ["first", "", "中文🙂", "last"]);
});

test("bounded line reader clips once and discards arbitrarily many chunks until the next line", () => {
  const lines: string[] = [];
  const reader = createBoundedLineReader((line) => lines.push(line), 7);
  reader.push("你🙂"); // Exactly seven bytes is still a complete, untruncated prefix.
  assert.deepEqual(lines, []);
  reader.push("overflow");
  assert.deepEqual(lines, ["你🙂...(line truncated)"]);
  const chunk = Buffer.alloc(64 * 1024, 120);
  for (let i = 0; i < 128; i++) reader.push(chunk);
  assert.equal(lines.length, 1);
  reader.push("\r\nnext\n终");
  reader.flush();
  assert.deepEqual(lines, ["你🙂...(line truncated)", "next", "终"]);
});

test("bounded line reader drops an incomplete UTF-8 character at the byte limit", () => {
  const lines: string[] = [];
  const reader = createBoundedLineReader((line) => lines.push(line), 5);
  reader.push(Buffer.from("你🙂\nafter"));
  reader.flush();
  assert.deepEqual(lines, ["你...(line truncated)", "after"]);
  assert.ok(lines.every((line) => !line.includes("�")));
});

test("bounded line reader accepts lines exactly at the limit without truncation", () => {
  const lines: string[] = [];
  const reader = createBoundedLineReader((line) => lines.push(line), 4);
  reader.push("four\nfour");
  reader.flush();
  assert.deepEqual(lines, ["four", "four"]);
  assert.throws(() => createBoundedLineReader(() => {}, 0), RangeError);
});
