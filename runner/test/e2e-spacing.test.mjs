import { test } from "node:test";
import assert from "node:assert/strict";
import { makeSpacer } from "../e2e-spacing.mjs";

function fakeClock() {
  let t = 1000; const slept = [];
  return { now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; }, advance: (ms) => { t += ms; }, slept };
}

test("first call passes at once, next waits the rest of the gap", async () => {
  const c = fakeClock();
  const wait = makeSpacer({ gapMs: 15000, now: c.now, sleep: c.sleep });
  await wait();
  assert.deepEqual(c.slept, []);
  c.advance(4000);
  await wait();
  assert.deepEqual(c.slept, [11000]);
});

test("no wait when the gap already passed", async () => {
  const c = fakeClock();
  const wait = makeSpacer({ gapMs: 15000, now: c.now, sleep: c.sleep });
  await wait(); c.advance(20000); await wait();
  assert.deepEqual(c.slept, []);
});

test("parallel callers are serialised: each pair is gapMs apart", async () => {
  const c = fakeClock();
  const wait = makeSpacer({ gapMs: 10000, now: c.now, sleep: c.sleep });
  await Promise.all([wait(), wait(), wait()]);
  assert.deepEqual(c.slept, [10000, 10000]);
});

test("gap 0 / NaN = off", async () => {
  for (const g of [0, NaN, -5]) {
    const c = fakeClock();
    const wait = makeSpacer({ gapMs: g, now: c.now, sleep: c.sleep });
    await wait(); await wait(); await wait();
    assert.deepEqual(c.slept, [], String(g));
  }
});
