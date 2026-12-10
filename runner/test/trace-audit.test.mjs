import test from "node:test";
import assert from "node:assert/strict";
import { cleanEvent } from "../audit.mjs";
import { auditEventFor } from "../local-core.mjs";

const TID = "4bf92f3577b34da6a3ce929d0e0e4736";
const TP = `00-${TID}-00f067aa0ba902b7-01`;

test("cleanEvent keeps a 32-hex trace id and drops anything else (F6)", () => {
  assert.equal(cleanEvent({ tool: "t", decision: "allow", trace: TID }).trace, TID);
  assert.equal(cleanEvent({ tool: "t", decision: "allow", trace: TP }).trace, undefined, "a whole traceparent is not a trace id");
  assert.equal(cleanEvent({ tool: "t", decision: "allow", trace: "ZZ" + TID.slice(2) }).trace, undefined);
  assert.equal(cleanEvent({ tool: "t", decision: "allow", trace: TID.toUpperCase() }).trace, undefined);
  assert.equal(cleanEvent({ tool: "t", decision: "allow" }).trace, undefined);
});

test("local mode: auditEventFor takes the trace id from params._meta.traceparent (F6)", () => {
  const call = (meta) => ({ method: "tools/call", params: { name: "get_me", arguments: {}, ...(meta ? { _meta: meta } : {}) } });
  assert.equal(auditEventFor(call({ traceparent: TP })).trace, TID);
  assert.equal(auditEventFor(call({ traceparent: TP.toUpperCase() })).trace, TID);
  assert.equal(auditEventFor(call({ traceparent: `00-${"0".repeat(32)}-00f067aa0ba902b7-01` })).trace, undefined);
  assert.equal(auditEventFor(call({ traceparent: 7 })).trace, undefined);
  assert.equal(auditEventFor(call(null)).trace, undefined);
});
