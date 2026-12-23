// Deployment-only RPC adapter. No public routes; publication requires stored book mode.
import { DurableObject } from 'cloudflare:workers';
import { PolicyPublisher } from './policy-publisher.js';

export class PolicyBook extends DurableObject {
  #book;
  constructor(ctx, env) {
    super(ctx, env);
    this.#book = new PolicyPublisher(ctx, env.STATE, env.AUTH_GUARD);
  }
  read() { return this.#book.read(); }
  seed(text, cron = false) { return this.#book.seed(text, cron); }
  observe(baseDigest, text, kind) {
    return this.#book.observe(baseDigest, text, kind);
  }
  status() { return this.#book.status(); }
  digests(ids) { return this.#book.digests(ids); }
  mode() { return this.#book.mode(); }
  setMode(mode, expected, from) { return this.#book.setMode(mode, expected, from); }
  clearMarkers(expected,generation) { return this.#book.clearMarkers(expected,generation); }
  beginClassic(epoch,deadline) { return this.#book.beginClassic(epoch,deadline); }
  endClassic(token,digest) { return this.#book.endClassic(token,digest); }
  reviews(offset) { return this.#book.reviews(offset); }
  reviewBytes(key,side) { return this.#book.reviewBytes(key,side); }
  reconcile(expected,prior,revision) { return this.#book.reconcile(expected,prior,revision); }
  reseed(expected,prior) { return this.#book.reseed(expected,prior); }
  writerRead(stop=false) { return this.#book.writerRead(stop); }
  markStop(stamp) { return this.#book.markStop(stamp); }
  confirmStop(text) { return this.#book.confirmStop(text); }
  clearStopIntent(expected,prior,stamp) { return this.#book.clearStopIntent(expected,prior,stamp); }
  retry() { return this.#book.retry(); }
  commit(baseDigest, text, kind) { return this.#book.commit(baseDigest, text, kind); }
  async fetch() { return new Response('not found', { status: 404 }); }
}
