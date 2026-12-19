// Deployment-only RPC adapter. No public routes or KV publisher.
import { DurableObject } from 'cloudflare:workers';
import { PolicyBookCore } from './policy-book.js';

export class PolicyBook extends DurableObject {
  #book;
  constructor(ctx, env) {
    super(ctx, env);
    this.#book = new PolicyBookCore(ctx);
  }
  read() { return this.#book.read(); }
  seed(text, cron = false) { return this.#book.seed(text, cron); }
  observe(baseDigest, text, kind) {
    return this.#book.observe(baseDigest, text, kind, () => this.env.STATE.get('profiles','text'));
  }
  status() { return this.#book.status(); }
  digests(ids) { return this.#book.digests(ids); }
  commit(baseDigest, text) { return this.#book.commit(baseDigest, text); }
  async fetch() { return new Response('not found', { status: 404 }); }
}
