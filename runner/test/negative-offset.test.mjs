// read_file_any_size / read_blob: a negative offset counts back from the end (before: silently read from byte 0).
import test from "node:test";
import assert from "node:assert/strict";
import { startByte, readCalls, sliceLength, pastEndNote } from "../aggregator.mjs";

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

test("sliceLength: missing = rest, negative refused with a hint", () => {
  assert.equal(sliceLength(undefined), undefined);
  assert.equal(sliceLength(0), 0);
  assert.equal(sliceLength("25"), 25);
  assert.throws(() => sliceLength(-5), /length -5: give 0 or more bytes.*negative offset/);
});

test("pastEndNote: only for a start at/after the end of a non-empty file", () => {
  assert.equal(pastEndNote(10, 100), null);
  assert.equal(pastEndNote(undefined, 100), null);
  assert.equal(pastEndNote(5, 0), null, "empty file: nothing to explain");
  assert.match(pastEndNote(100, 100), /offset 100 is at or past the end of the file \(100 bytes\)/);
  assert.match(pastEndNote(99999, 100), /past the end/);
});
