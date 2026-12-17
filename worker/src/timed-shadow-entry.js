// Timed access step 3b-2: the BOUND Durable Object class (wrangler.toml TIMED_SHADOW -> TimedShadow, migration v5).
// It extends DurableObject from "cloudflare:workers" so a stub can call read() / command() over RPC; all logic stays
// in the plain TimedShadowCore (timed-shadow-do.js), which the Node tests import directly. This module is reached
// only from the wrangler entry (worker-entry.js), never from index.js, so Node (which cannot load cloudflare:*)
// keeps importing index.js unchanged. Nothing calls the binding yet: classic profiles alone decide every call.
import { DurableObject } from "cloudflare:workers";
import { TimedShadowCore } from "./timed-shadow-do.js";

export class TimedShadow extends DurableObject {
  #core;
  constructor(ctx, env) {
    super(ctx, env);
    this.#core = new TimedShadowCore(ctx, env);
  }
  // RPC surface (only the Worker-held binding can reach it)
  read(connection_id) { return this.#core.read(connection_id); }
  command(action) { return this.#core.command(action); }
  // no public HTTP surface
  async fetch() { return new Response("not found", { status: 404 }); }
}
