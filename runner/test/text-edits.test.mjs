// TODO #118: patch_text edit kinds - line ranges (+ expect), regex, insert after / before / at_line, place report with
// context, "closest line" hints. Pure tests on applyEdits + one end-to-end patch_text call through a fake GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { applyEdits, editKind, closestHint, expand, wsPattern } from "../text-edits.mjs";

process.env.ALLOWED_OWNERS = "me";
const F = "one\ntwo\nthree\nfour\nfive\n";
const run = (edits, text = F, eol = "\n") => applyEdits(text, edits, eol);

test("editKind: exactly one target; option checks", () => {
  assert.equal(editKind({ old: "a", new: "b" }, 0), "old");
  assert.equal(editKind({ lines: "2-3", new: "" }, 0), "lines");
  assert.equal(editKind({ at_line: 1, new: "x" }, 0), "at_line");
  assert.throws(() => editKind({ new: "b" }, 0), /exactly one of .* \(got none\)/);
  assert.throws(() => editKind({ old: "a", regex: "b", new: "" }, 1), /edit 2: give exactly one .*got old \+ regex/);
  assert.throws(() => editKind({ old: "a" }, 0), /new must be a string/);
  assert.throws(() => editKind({ old: "", new: "x" }, 0), /old must be a non-empty string/);
  assert.throws(() => editKind({ old: "a", new: "b", flags: "i" }, 0), /flags only with regex/);
  assert.throws(() => editKind({ regex: "a", new: "b", flags: "g" }, 0), /flags only with regex, any of i m s u/);
  assert.throws(() => editKind({ old: "a", new: "b", expect: "x" }, 0), /expect only with lines/);
  assert.throws(() => editKind({ lines: "1", new: "b", count: 2 }, 0), /count only with/);
  assert.throws(() => editKind({ old: "a", new: "b", count: -1 }, 0), /count only with/);
});

test("old: unchanged behaviour + place report with 2 lines of context", () => {
  const r = run([{ old: "three", new: "THREE" }]);
  assert.equal(r.text, "one\ntwo\nTHREE\nfour\nfive\n");
  assert.deepEqual(r.report[0], { edit: 1, kind: "old", replaced: 1, at: [{ line: 3, before: ["one", "two"], text: ["THREE"], after: ["four", "five"] }] });
  // end of file: no phantom empty line after the final break
  assert.deepEqual(run([{ old: "five", new: "5" }]).report[0].at[0].after, []);
  // multi-line new text spans line..end_line
  assert.deepEqual(run([{ old: "two", new: "2a\n2b" }]).report[0].at[0], { line: 2, end_line: 3, before: ["one"], text: ["2a", "2b"], after: ["three", "four"] });
});

test("old: not found names the closest line; several found names their lines", () => {
  assert.throws(() => run([{ old: "  three", new: "x" }], "one\n\tthree\n"), /found 0 time\(s\), expected 1; same text with different whitespace \/ indentation at line 2: "\\tthree"; nothing written/);
  assert.throws(() => run([{ old: "fucntion start()", new: "x" }], "a\nfunction start() {\nb\n"), /closest line 2 \(\d+% similar\): "function start\(\) \{"/);
  assert.throws(() => run([{ old: "zzzz qqqq", new: "x" }]), (e) => /found 0 time/.test(e.message) && !/closest/.test(e.message));
  assert.throws(() => run([{ old: "abcdef ghijkl", new: "x" }], "abxyz\n"), (e) => !/closest/.test(e.message), "a weak likeness is not offered");
  assert.throws(() => run([{ old: "x", new: "y" }], "x\na\nx\n"), /found 2 time\(s\), expected 1 \(at lines 1, 3; add surrounding text to make it unique, or set count \/ nth\)/);
});

test("regex: groups, named groups, flags, count, time limit, empty matches", () => {
  let r = run([{ regex: "^(t\\w+)$", flags: "m", new: "[$1]", count: 2 }]);
  assert.equal(r.text, "one\n[two]\n[three]\nfour\nfive\n");
  assert.equal(r.report[0].replaced, 2);
  assert.deepEqual(r.report[0].at.map((p) => p.line), [2, 3]);
  r = run([{ regex: "(?<w>f\\w+)", new: "<$<w>|$&|$$>", count: 0 }]);
  assert.equal(r.text, "one\ntwo\nthree\n<four|four|$>\n<five|five|$>\n");
  assert.equal(run([{ regex: "ONE", flags: "i", new: "1" }]).text.startsWith("1\n"), true);
  assert.throws(() => run([{ regex: "t\\w+", new: "x" }]), /regex matched 2 time\(s\), expected 1/);
  assert.throws(() => run([{ regex: "(", new: "x" }]), /bad regex/);
  assert.throws(() => run([{ regex: "x*", new: "y", count: 0 }]), /matches empty text/);
  const slow = "a".repeat(40) + "!";
  assert.throws(() => run([{ regex: "^(a+)+$", new: "x" }], slow), /took longer than 2 s/);
});

test("expand: JavaScript $ rules (two-digit groups fall back to one digit)", () => {
  const g = ["abc", "a", "b"];
  assert.equal(expand("$1$2$3$12$$x$&", g, 2, "xxabcyy", null), "ab$3a2$xabc");
  // same as the engine's own replace for a set of patterns
  for (const rep of ["$1$2$3$12$$x$&", "$`|$'", "[$01]", "$10", "$<n>", "$$1", "$"]) {
    const native = "xxabcyy".replace(/(a)(b)c/, rep);
    const ours = applyEdits("xxabcyy", [{ regex: "(a)(b)c", new: rep }], "\n").text;
    assert.equal(ours, native, rep);
  }
  const nn = "k=v".replace(/(?<key>\w)=(?<val>\w)/, "$<val>=$<key>$<none>");
  assert.equal(applyEdits("k=v", [{ regex: "(?<key>\\w)=(?<val>\\w)", new: "$<val>=$<key>$<none>" }], "\n").text, nn);
  assert.equal(expand("$`|$'", g, 2, "xxabcyy", null), "xx|yy");
  assert.equal(expand("$<n>", g, 0, "abc", null), "$<n>");
});

test("after / before: insert next to an anchor, anchor kept, count rules", () => {
  let r = run([{ after: "two\n", new: "2.5\n" }]);
  assert.equal(r.text, "one\ntwo\n2.5\nthree\nfour\nfive\n");
  assert.deepEqual(r.report[0], { edit: 1, kind: "after", inserted: 1, at: [{ line: 3, before: ["one", "two"], text: ["2.5"], after: ["three", "four"] }] });
  r = run([{ before: "four", new: "3.5\n" }]);
  assert.equal(r.text, "one\ntwo\nthree\n3.5\nfour\nfive\n");
  assert.equal(r.report[0].at[0].line, 4);
  assert.equal(run([{ after: "o", new: "!", count: 0 }]).text, "o!ne\ntwo!\nthree\nfo!ur\nfive\n");
  assert.throws(() => run([{ after: "o", new: "!" }]), /after text found 3 time\(s\), expected 1/);
});

test("lines: replace / delete whole lines; expect guards stale numbers", () => {
  let r = run([{ lines: "2-3", new: "TWO+THREE" }]);
  assert.equal(r.text, "one\nTWO+THREE\nfour\nfive\n");
  assert.deepEqual(r.report[0], { edit: 1, kind: "lines", lines: "2-3", at: { line: 2, before: ["one"], text: ["TWO+THREE"], after: ["four", "five"] } });
  assert.equal(run([{ lines: "2", new: "x\n" }]).text, "one\nx\nthree\nfour\nfive\n", "a trailing break in new is not doubled");
  r = run([{ lines: "2-4", new: "" }]);
  assert.equal(r.text, "one\nfive\n");
  assert.equal(r.report[0].deleted, 3);
  assert.equal(r.report[0].at.line, 2);
  assert.equal(run([{ lines: "5", new: "" }]).text, "one\ntwo\nthree\nfour\n");
  assert.equal(run([{ lines: "2", new: "B" }], "a\nb").text, "a\nB", "last line without a break stays without one");
  assert.equal(run([{ lines: "1-2", new: "x\ny", expect: "one\ntwo\n" }]).text, "x\ny\nthree\nfour\nfive\n");
  assert.throws(() => run([{ lines: "1-2", new: "x", expect: "one\nTWO" }]), /lines 1-2 do not hold the expected text; they are now: "one\\ntwo"/);
  assert.throws(() => run([{ lines: "4-6", new: "x" }]), /lines 4-6 outside the file \(it has 5 lines\)/);
  assert.throws(() => run([{ lines: "3-2", new: "x" }]), /lines 3-2 is backwards/);
  assert.throws(() => run([{ lines: "0", new: "x" }]), /lines start at 1 \(got 0\)/);
  assert.throws(() => run([{ lines: "a-b", new: "x" }]), /lines must be "N", "N-M", N or \[N, M\]/);
});

test("at_line: insert before line N; N = last + 1 appends (with or without a final break)", () => {
  assert.equal(run([{ at_line: 1, new: "zero" }]).text, "zero\none\ntwo\nthree\nfour\nfive\n");
  assert.equal(run([{ at_line: 6, new: "six" }]).text, F + "six\n");
  assert.equal(run([{ at_line: 3, new: "a\nb\n" }]).text, "one\ntwo\na\nb\nthree\nfour\nfive\n");
  assert.equal(run([{ at_line: 3, new: "x" }], "a\nb").text, "a\nb\nx");
  assert.equal(run([{ at_line: 1, new: "x" }], "").text, "x\n");
  assert.throws(() => run([{ at_line: 2, new: "x" }], ""), /at_line must be 1\.\.1 \(file has 0 lines\)/);
  assert.throws(() => run([{ lines: "1", new: "x" }], ""), /outside the file \(it has 0 lines\)/);
  const r = run([{ at_line: 2, new: "1.5" }]);
  assert.deepEqual(r.report[0], { edit: 1, kind: "at_line", at_line: 2, at: { line: 2, before: ["one"], text: ["1.5"], after: ["two", "three"] } });
  assert.throws(() => run([{ at_line: 7, new: "x" }]), /at_line must be 1\.\.6 \(file has 5 lines\)/);
  assert.throws(() => run([{ at_line: 1.5, new: "x" }]), /at_line must be/);
});

test("line edits refer to the original file, never overlap, and run before text edits", () => {
  let r = run([{ lines: "4", new: "FOUR" }, { at_line: 2, new: "1.5" }, { lines: "1", new: "ONE" }]);
  assert.equal(r.text, "ONE\n1.5\ntwo\nthree\nFOUR\nfive\n", "numbers from the original file even after an insert above");
  assert.equal(r.report[0].at.line, 5, "report lines are in the new file");
  assert.throws(() => run([{ lines: "2-3", new: "x" }, { lines: "3-4", new: "y" }]), /edit 2: overlaps edit 1/);
  assert.throws(() => run([{ lines: "2-4", new: "x" }, { at_line: 3, new: "y" }]), /overlaps/);
  assert.throws(() => run([{ lines: "2", new: "x" }, { lines: "2", new: "y" }]), /overlaps/);
  assert.equal(run([{ lines: "2-3", new: "x" }, { at_line: 2, new: "y" }]).text, "one\ny\nx\nfour\nfive\n", "insert before a replaced range is fine");
  assert.equal(run([{ at_line: 2, new: "a" }, { at_line: 2, new: "b" }]).text, "one\na\nb\ntwo\nthree\nfour\nfive\n", "same point: given order");
});

test("mixed: a text edit after a line edit sees the line edit's result", () => {
  assert.throws(() => run([{ old: "two", new: "TWO" }, { lines: "2", new: "deux" }]), /found 0 time/);
  assert.equal(run([{ old: "deux", new: "DEUX" }, { lines: "2", new: "deux" }]).text, "one\nDEUX\nthree\nfour\nfive\n");
});

test("CRLF files: every kind writes CRLF; expect / anchors match with \\n", () => {
  const C = "one\r\ntwo\r\nthree\r\n";
  assert.equal(applyEdits(C, [{ lines: "2", new: "a\nb", expect: "two" }], "\r\n").text, "one\r\na\r\nb\r\nthree\r\n");
  assert.equal(applyEdits(C, [{ at_line: 4, new: "four" }], "\r\n").text, C + "four\r\n");
  assert.equal(applyEdits(C, [{ after: "one\n", new: "1.5\n" }], "\r\n").text, "one\r\n1.5\r\ntwo\r\nthree\r\n");
  assert.equal(applyEdits(C, [{ regex: "t(\\w+)", new: "T$1\nx", count: 2 }], "\r\n").text, "one\r\nTwo\r\nx\r\nThree\r\nx\r\n");
  const r = applyEdits(C, [{ after: "one\n", new: "x\n" }], "\r\n");
  assert.equal(r.report[0].line_endings, "crlf");
  assert.deepEqual(r.report[0].at[0].before, ["one"], "context lines without \\r");
});

test("closestHint: whitespace-only differences across several lines", () => {
  assert.match(closestHint("a\n  if (x) {\n    y();\n  }\n", "if (x) {\n  y();\n}"), /different whitespace \/ indentation at line 2/);
  assert.equal(closestHint("abc", "zz"), null);
});

// ---- round 2 (edit tool improvements): lines forms, nth, between, ignore_whitespace -------------------------------

test("lines: also a number, [N, M] or [N]; bad shapes refused", () => {
  assert.equal(run([{ lines: 2, new: "B" }]).text, "one\nB\nthree\nfour\nfive\n");
  assert.equal(run([{ lines: [2, 3], new: "X" }]).text, "one\nX\nfour\nfive\n");
  assert.equal(run([{ lines: ["4", "5"], new: "" }]).text, "one\ntwo\nthree\n");
  assert.equal(run([{ lines: [3], new: "T" }]).text, "one\ntwo\nT\nfour\nfive\n");
  assert.equal(run([{ lines: [2, 3], new: "X" }]).report[0].lines, "2-3");
  for (const bad of [[1, 2, 3], [], ["a"], { a: 1 }, true, 1.5]) {
    assert.throws(() => run([{ lines: bad, new: "x" }]), /lines must be|outside the file/, JSON.stringify(bad));
  }
  assert.throws(() => run([{ lines: [3, 2], new: "x" }]), /lines 3-2 is backwards \(the first line comes after the last; did you mean 2-3\?\); nothing written/);
  assert.throws(() => run([{ lines: "0-2", new: "x" }]), /lines start at 1 \(got 0\)/);
});

test("nth: touch only one occurrence (1-based, negative from the end) for every text kind", () => {
  const T = "x\na\nx\nb\nx\n";
  let r = run([{ old: "x", new: "Y", nth: 2 }], T);
  assert.equal(r.text, "x\na\nY\nb\nx\n");
  assert.equal(r.report[0].nth, 2);
  assert.equal(r.report[0].replaced, 1);
  assert.equal(r.report[0].at[0].line, 3);
  assert.equal(run([{ old: "x", new: "Y", nth: -1 }], T).text, "x\na\nx\nb\nY\n");
  assert.equal(run([{ old: "x", new: "Y", nth: 1 }], T).text, "Y\na\nx\nb\nx\n");
  assert.equal(run([{ after: "x\n", new: "+\n", nth: -2 }], T).text, "x\na\nx\n+\nb\nx\n");
  assert.equal(run([{ before: "x", new: "> ", nth: 3 }], T).text, "x\na\nx\nb\n> x\n");
  r = run([{ regex: "x", new: "[$&]", nth: -1 }], T);
  assert.equal(r.text, "x\na\nx\nb\n[x]\n");
  assert.equal(r.report[0].replaced, 1);
  assert.throws(() => run([{ old: "x", new: "Y", nth: 4 }], T), /nth 4 but the old text occurs 3 time\(s\) \(at lines 1, 3, 5\); nothing written/);
  assert.throws(() => run([{ old: "x", new: "Y", nth: -4 }], T), /nth -4 but/);
  assert.throws(() => run([{ old: "zz", new: "Y", nth: 1 }], T), /occurs 0 time\(s\); nothing written/);
  assert.throws(() => editKind({ old: "x", new: "Y", nth: 0 }, 0), /nth only with .*-1 = last/);
  assert.throws(() => editKind({ old: "x", new: "Y", nth: 1.5 }, 0), /nth only with/);
  assert.throws(() => editKind({ old: "x", new: "Y", nth: "2" }, 0), /nth only with/);
  assert.throws(() => editKind({ lines: "1", new: "Y", nth: 1 }, 0), /nth only with/);
  assert.throws(() => editKind({ lines: "1", new: "Y", exepct: "x" }, 2), /edit 3: unknown field\(s\) exepct; an edit takes old, regex, .*ignore_whitespace/);
  assert.throws(() => run([{ old: "x", new: "Y", Count: 0 }], T), /unknown field\(s\) Count/);
  assert.throws(() => editKind({ old: "x", new: "Y", nth: 1, count: 0 }, 0), /nth or count, not both/);
});

test("between: replace the block between two anchors (anchors kept unless inclusive)", () => {
  const D = "# A\nkeep\n<!-- start -->\nold 1\nold 2\n<!-- end -->\ntail\n";
  let r = run([{ between: ["<!-- start -->\n", "<!-- end -->"], new: "new 1\n" }], D);
  assert.equal(r.text, "# A\nkeep\n<!-- start -->\nnew 1\n<!-- end -->\ntail\n");
  assert.deepEqual(r.report[0].anchors, { start_line: 3, end_line: 6 });
  assert.deepEqual(r.report[0].removed, { chars: 12, lines: 2 });
  assert.equal(r.report[0].at[0].line, 4);
  r = run([{ between: ["<!-- start -->", "<!-- end -->\n"], new: "", inclusive: true }], D);
  assert.equal(r.text, "# A\nkeep\ntail\n");
  assert.equal(r.report[0].inclusive, true);
  // the end anchor is the first one AFTER the start anchor, even if one occurs earlier
  assert.equal(run([{ between: ["(", ")"], new: "x" }], "a) b(c) d)").text, "a) b(x) d)");
  // start anchor must be unique unless nth picks one
  assert.throws(() => run([{ between: ["[", "]"], new: "x" }], "[1] [2]"), /between start anchor found 2 time\(s\), expected 1 \(at lines 1; .*count \/ nth\)/);
  assert.equal(run([{ between: ["[", "]"], new: "x", nth: -1 }], "[1] [2]").text, "[1] [x]");
  assert.throws(() => run([{ between: ["[", "]"], new: "x" }], "[1 2"), /between end anchor not found after the start anchor \(line 1\)/);
  assert.throws(() => run([{ between: ["{", "}"], new: "x" }], "abc"), /between start anchor found 0 time/);
  assert.throws(() => editKind({ between: ["a"], new: "x" }, 0), /between must be \[start, end\]/);
  assert.throws(() => editKind({ between: ["a", ""], new: "x" }, 0), /between must be/);
  assert.throws(() => editKind({ between: "a", new: "x" }, 0), /between must be/);
  assert.throws(() => editKind({ old: "a", new: "x", inclusive: true }, 0), /inclusive only with between/);
  assert.throws(() => editKind({ between: ["a", "b"], new: "x", count: 2 }, 0), /count only with/);
  // CRLF: anchors and new text follow the file's line breaks
  const C = "a\r\n<s>\r\nold\r\n</s>\r\n";
  assert.equal(applyEdits(C, [{ between: ["<s>\n", "</s>"], new: "n1\nn2\n" }], "\r\n").text, "a\r\n<s>\r\nn1\r\nn2\r\n</s>\r\n");
});

test("ignore_whitespace: inner whitespace runs match any whitespace; ends trimmed; report shows what matched", () => {
  const S = "function f() {\n    if (a  &&\n        b) {\n  return 1;\n  }\n}\n";
  let r = run([{ old: "if (a && b) {", new: "if (a && b && c) {", ignore_whitespace: true }], S);
  assert.equal(r.text, "function f() {\n    if (a && b && c) {\n  return 1;\n  }\n}\n");
  assert.equal(r.report[0].matched, "if (a  &&\n        b) {");
  assert.equal(r.report[0].at[0].line, 2);
  // exact match is still exact without the flag
  assert.throws(() => run([{ old: "if (a && b) {", new: "x" }], S), /found 0 time/);
  // after / before / between too; regex specials in the text are literal
  assert.equal(run([{ after: "return   1;", new: " // one", ignore_whitespace: true }], S).text.includes("return 1; // one"), true);
  assert.equal(run([{ before: "  return 1;", new: "/*r*/", ignore_whitespace: true }], S).text.includes("  /*r*/return 1;"), true);
  assert.equal(run([{ old: "a.b(c)*", new: "Z", ignore_whitespace: true }], "x a.b(c)* y a_b(c)* z").text, "x Z y a_b(c)* z");
  r = run([{ between: ["if (a &&  b) {", "}"], new: " /* body */ ", ignore_whitespace: true }], S);
  assert.equal(r.text, "function f() {\n    if (a  &&\n        b) { /* body */ }\n}\n");
  assert.throws(() => run([{ old: "x  y", new: "z", ignore_whitespace: true }], "x y\nx\ty\n"), /old text found 2 time/);
  assert.throws(() => run([{ old: "   ", new: "z", ignore_whitespace: true }], "a b"), /must hold more than whitespace/);
  assert.throws(() => editKind({ regex: "a", new: "z", ignore_whitespace: true }, 0), /ignore_whitespace only with old \/ after \/ before \/ between/);
  assert.throws(() => editKind({ old: "a", new: "z", ignore_whitespace: "yes" }, 0), /ignore_whitespace only with/);
  assert.equal(wsPattern("  a  b\n\tc  "), "a\\s+b\\s+c");
  assert.equal(new RegExp(wsPattern("[x](y)")).test("[x](y)"), true);
});
