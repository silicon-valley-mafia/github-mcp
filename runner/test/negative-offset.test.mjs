// read_file_any_size / read_blob: a negative offset counts back from the end (before: silently read from byte 0).
import test from "node:test";
import assert from "node:assert/strict";
import { startByte, readCalls } from "../aggregator.mjs";

test("startByte: positive and missing offsets are unchanged", () => {
  assert.equal(startByte(undefined, 100), 0);
  assert.equal(startByte(0, 100), 0);
  assert.equal(startByte(40, 100), 40);
  assert.equal(startByte("40", 100), 40);
});

test("startByte: negative offset counts back from the end", () => {
  assert.equal(startByte(-30, 100), 70);
  assert.equal(startByte(-100, 100), 0);
});

test("startByte: a negative offset larger than the file starts at 0", () => {
  assert.equal(startByte(-2500, 100), 0);
});

test("read_calls built from a tail slice point at real positive offsets", () => {
  const off = startByte(-50, 120);
  const { read_calls } = readCalls("read_file_any_size", { owner: "o", repo: "r", path: "p" }, off, 120 - off, 20);
  assert.deepEqual(read_calls.map((c) => c.arguments.offset), [70, 90, 110]);
});
