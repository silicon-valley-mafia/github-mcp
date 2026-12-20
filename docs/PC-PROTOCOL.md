# PC protocol v1 (preview)

This is the contract between a foreground PC connector and a trusted Worker. The PC initiates every HTTP exchange. The Worker authenticates MCP clients, enforces tool permissions and locality **before** assigning work, and correlates replies. The PC runs assigned requests through its local handler. The protocol never wakes a PC, dispatches or cancels Actions, transfers local sessions, or automatically replays work. See [local setup](LOCAL.md#pc-connector-preview) and [troubleshooting](TROUBLESHOOTING.md#pc-connector-preview).

## Transport and credentials

For HTTP long polling use `POST /pc/connect` at the HTTPS origin `MCP_PC_URL`. Do not follow redirects. Plain HTTP is for tests on `127.0.0.1` or `[::1]` only. Send `Content-Type: application/json` and `Authorization: Bearer <MCP_PC_TOKEN>`. Each UTF-8 JSON body, including its envelope, is limited to 8 MiB in either direction. A reply too large to send becomes `OUTCOME_UNKNOWN`.

Use a dedicated random token per connection (32–512 printable ASCII characters excluding spaces), not a GitHub token. The owner provisions its hash as a Worker secret or KV entry until administrative provisioning is available. The Worker stores only the hash and verifies the token for the specified connection before reading or changing registration state. Tests use fixture tokens. Never put credentials in the URL, JSON or logs. Do not forward client headers to the PC.

## WebSocket transport

`MCP_PC_TRANSPORT=auto` (default) selects WebSocket when `globalThis.WebSocket` is available, otherwise HTTP. `ws` and `http` select explicitly. For plain HTTP loopback test origins, use `ws` explicitly to override the HTTP fixture default. The HTTP POST, polling, lease and periodic heartbeat rules below describe the HTTP transport. For WebSocket use **one outbound connection** per registration, with the following differences. The same 8 MiB limit, credential policy, identity tuple, generation high-water mark, 30-day retired-boot tombstones, 16 outstanding calls, `PC_CALL_TIMEOUT_S` and caller outcomes apply across transports. The Worker provider remains opt-in (`PC_PROVIDER=on`).

### Upgrade and frames

Note: a refusal **before** the `101` upgrade (bad token, unknown connection ID, Worker without the opt-in: 400/401/403/404) cannot be seen by a WebSocket client. The connector treats it as transient (`PC_OFFLINE`, retry with backoff). Over HTTP the same mistake stops at once with `PC_AUTH` / `PC_PROTOCOL`.

1. Convert the configured HTTPS origin to `wss:` (loopback HTTP tests use `ws:`). Send `GET /pc/connect` with `Upgrade: websocket`, `Authorization: Bearer <MCP_PC_TOKEN>` and `X-PC-Connection-ID: <connection_id>`. Verify the per-connection token hash **before** accepting the upgrade. The registered connection ID must match the authenticated ID. Never put a token in the URL or subprotocol. Do not follow redirects.
2. Each message is one UTF-8 JSON text message, not a batch. The first client message **must** be the normal v1 `register` envelope, otherwise close **4400**. Send `registered` with the exact identity before pushing any work. No calls before that acknowledgement. Registration must complete within 10 seconds.
3. Push `call` envelopes directly; no `poll` or `idle` messages. The connector sends `reply` with the same identity and `call_id`, and either `response` or `code`. A 17th concurrent call gets `PC_BUSY` without execution. Normal `ack` envelopes may echo `call_id`; a compact discarded acknowledgement is also valid for a late reply. Acknowledgements do not authorize execution. Never replay a sent reply or transfer a delivered call after disconnect.
4. There are no periodic `heartbeat` frames. To drain, send one `heartbeat` with `draining:true`, refuse racing calls with `PC_DRAINING`, finish admitted replies, send `unregister` and close normally (1000). Process messages in order. Only the exact current owner may renew, answer or unregister. Recheck ownership after wake and before delivery; ignore replies and close events from displaced sockets.

### Hibernation and liveness

The per-connection Durable Object uses `this.ctx.acceptWebSocket(ws)`, **not** `ws.accept()`. Save the authenticated identity tuple with `serializeAttachment`; reconstruct ownership, draining state, deadlines and outstanding calls from socket attachments and SQLite after wake. Do not depend on process memory. Configure `setWebSocketAutoResponse` with the exact text pair `{"t":"ping"}` → `{"t":"pong"}`. The connector sends this application ping every **30 seconds** after registration. It is not a WebSocket control frame. The runtime replies without waking the object or writing a lease row.

While a socket or open call exists, run one liveness alarm per **60 seconds**. Use the runtime's last auto-response timestamp (registration time before the first pong). After **90 seconds** without a pong, close the half-open socket and expire its lease at the next check; the connector also checks pong age locally. Socket liveness replaces the HTTP 60-second renewal rule. Enforce call deadlines independently. Do not schedule liveness alarms when no sockets or calls remain. An idle connected hour needs 120 ping/pong pairs, 60 liveness checks and zero application storage writes for keepalive; registration and reconnect are separate.

### Close codes

| Code | Effect |
|---|---|
| `4400` | Malformed frame, wrong version or register-first violation. Fatal `PC_PROTOCOL` (`PC_BAD_VERSION` for that explicit reason). |
| `4409` | Same fencing as HTTP 409: superseded generation, competing live boot or retired boot. A newer registration closes the old socket with this code. Stop with `PC_STALE`. |
| `4503` | Expired, unreplaced lease or half-open connection. Like HTTP 503 with `reregister:true`, reconnect on the same boot at generation N+1, never replay the old operation. |
| `1000` | Clean shutdown after unregister. Unexpected connection loss uses reconnect backoff. |

On loss, undelivered calls get `PC_OFFLINE`; delivered calls without a confirmed result get `OUTCOME_UNKNOWN`. No automatic Actions handover.

## Identity and messages

Every request and normal HTTP 200 response has the following top-level fields. The response echoes the request identity exactly. The only compact success exception is the discarded reply acknowledgement below.

```json
{"v":1,"type":"register","connection_id":"office_pc","boot_id":"776e23e9-dd20-42e5-845d-d2849ebd88a9","generation":1}
```

- `v` is the integer `1`. No version negotiation or silent downgrade. Any other version receives HTTP 400 with `{"code":"PC_BAD_VERSION","message":"Expected PC protocol v1."}`. Use one line; the connector prints the fixed code and exits rather than logging remote text.
- `connection_id` is the configured `MCP_PC_CONNECTION_ID`, matching `^[A-Za-z0-9_-]{1,64}$`. `boot_id` is a fresh lowercase UUID v4 per process. `generation` is a positive safe integer starting at 1 and incremented on every new registration attempt within that boot.
- The three identity fields together identify the registration. Below, each fragment adds `type` and any other fields to the same identity and `v`. Only the PC sends requests; the Worker sends the corresponding responses.

| PC request | Worker response (HTTP 200 unless noted) |
|---|---|
| `{"type":"register"}` | `{"type":"registered"}` after accepting ownership. |
| `{"type":"heartbeat","draining":false}` | `{"type":"ack"}` after renewal. Send `true` when stopping. |
| `{"type":"poll"}` | `{"type":"idle"}` on timeout, or `{"type":"call","call_id":"c1","request":{"jsonrpc":"2.0","id":7,"method":"tools/list"}}`. A displaced poll can return 204 without a body. |
| `{"type":"reply","call_id":"c1","response":{"jsonrpc":"2.0","id":7,"result":{"tools":[]}}}` | `{"type":"ack"}` after matching the outstanding call. `response` may instead contain a JSON-RPC error. |
| `{"type":"reply","call_id":"c1","code":"PC_BUSY"}` | Same acknowledgement. Send exactly one of `response` or `code`. Codes: `PC_BUSY`, `PC_DRAINING`, `PC_BAD_REQUEST`, `OUTCOME_UNKNOWN`. |
| `{"type":"unregister"}` | `{"type":"ack"}` after releasing this registration only. |

`call_id` is a globally unique opaque string matching `^[A-Za-z0-9_-]{1,128}$`. It is independent of the client's JSON-RPC `id`. Match both the registration and `call_id` before completing a call. For a late, duplicate or unknown call ID on a valid registration, discard the reply and return **HTTP 200** with exactly `{"ack":true,"discarded":true}`. This is not a 4xx error, does not deliver a result and does not end the session. It applies only to `reply`; it cannot bypass registration fencing.

## Ownership, renewal and shutdown

Keep the lease, generation high-water mark and retired boot tombstones in one strongly consistent, SQLite-backed Durable Object per connection. Use Cloudflare Free features only. Retain tombstones for 30 days. Serialize checks and updates for each connection, including delivery and release. A timeout callback or delayed poll must recheck the owner before changing state or returning work.

The generation high-water mark belongs to the **boot id**, not to the connection. A different boot is judged only by the lease (live: 409; expired or released: accepted at whatever generation it sends, normally 1) and by the tombstones. For the same boot, accept a register only if its generation is above that boot's mark, or equal to the live tuple (idempotent retry); otherwise 409.

1. Registering the same live tuple is idempotent. A higher generation of the same boot replaces the previous registration atomically. Never let a delayed request restore an older generation. A fresh registration begins **not draining**; repeating a live register must not reset its drain flag.
2. The lease lasts **60 seconds**. Heartbeat every **15 seconds** independently of polls and active work. Only a heartbeat from the live owner renews it. Expiry or unregister does not retire the boot. An expired registration cannot renew itself by heartbeat.
3. For an expired but unreplaced owner, `heartbeat`, `poll` or `reply` receives **503** `{"code":"PC_OFFLINE","reregister":true}`. Abandon that exchange; register the same boot at generation N+1. Never retry the old operation or replay a delivered call. The same boot may register N+1 even after sleeping past expiry.
4. **409 `PC_STALE`** is reserved for a superseded generation, a competing live boot or a retired boot. Only successful registration of a different boot retires the previous boot. After a hard kill, a new process must wait for the old 60-second lease to expire before its new boot can take over. A rejected attempt does not retire the current owner.
5. On shutdown, stop admission and send `draining:true`. The Worker stops handing out calls but still accepts replies. A delayed `false` cannot undo draining. Refuse racing calls with `PC_DRAINING`. Finish admitted calls, then compare and release only the exact live tuple on unregister. Draining ends with the registration. A hard stop relies on expiry instead.

## Polls, deadlines and routing

- Answer register, heartbeat, reply and unregister within **10 seconds**. Hold a poll for at most **20 seconds**; the connector allows **25 seconds**. Keep one active poll per registration. A second poll from that registration ends the first with **204**, no call. A held poll for a replaced generation ends with **409**, never a call.
- At idle, one continuously connected PC makes about 4,320 polls per day at 20 seconds each, plus heartbeats. No inactive PC should generate heartbeat writes. Keep ordinary local journal traffic off the Worker.
- The Worker answers `initialize` itself. Forward `tools/list` and `tools/call` to the PC; return `PC_OFFLINE` if unavailable. `request` is one JSON-RPC 2.0 request with a nonempty string method and string or safe integer `id`. No batches, `notifications/` methods, notifications without an ID, or messages containing `result` or `error`. Replies echo the original `id` without conversion. There is no caller identity in a v1 call. Local audit uses `pc:<connection_id>` subject to the audit field length limit.
- The Worker may deliver more work while earlier calls are open, up to **16 outstanding calls per registration**. The connector refuses excess work with `PC_BUSY` without executing it.
- `PC_CALL_TIMEOUT_S` is the Worker's per-call deadline in seconds (default **60**, range **5–300**). Record assignment before releasing a call to a poll. On timeout, lease expiry, replacement or unregister, finish undelivered calls with `PC_OFFLINE` and delivered calls with `OUTCOME_UNKNOWN`. A lost reply is not proof of failure. Never reassign a delivered call, even on reconnect. Never put the same `call_id` into two poll responses, also not after a displaced (204) or lost poll: the connector treats a repeated `call_id` as a fatal protocol error (`PC_PROTOCOL`).

## Transport errors and retry

Error bodies are JSON objects with a string `code`. Transport status is distinct from a caller's JSON-RPC error.

| HTTP status | Meaning and connector action |
|---|---|
| 200 | Validate the expected type, version and identity, except for the exact discarded acknowledgement. Reject a mismatched owner; do not execute the call. |
| 204 | Only a displaced poll: continue polling. |
| 400 | `PC_BAD_VERSION` for unsupported versions; `PC_BAD_REQUEST` for malformed messages. Fatal; no downgrade. |
| 401, 403 | `PC_AUTH`: authentication or authorization failed. Stop. |
| 409 | `PC_STALE`: stop; do not answer for or unregister a replacement. |
| 503 with `PC_OFFLINE` and `reregister:true` | Start a new generation as above. The first such recovery after a healthy heartbeat need not wait. Repeated failures back off. |
| 429 or other 5xx, including ordinary 503 | Transient. Reconnect with a new generation, as for a network failure. |
| Other non-200 | Fatal `PC_PROTOCOL`, except the poll-only 204 above. |

Normal reconnect delays are 1, 2, 4, 8, 16 and then 30 seconds, capped at 30 seconds. A successful heartbeat resets the delay. Local configuration failures use `PC_CONFIG`. A malformed success response is not a call authorization.

## Caller outcomes

The authenticated owner policy `GET /admin/api/pc-fallback` reports effective `enabled`, `updated_at`, `by`, readiness and a refusal reason in PC mode. `POST` with `{"enabled":false}` persists OFF. Enabling returns HTTP 409 until eligible routing ships, even with confirmation. An unreadable policy reports OFF and refuses saves. Direct admin wake, handover and runner starts do not override OFF. The PC wire protocol and offline response are unchanged.

Forward a valid JSON-RPC response unchanged. For provider failures use JSON-RPC error `-32000` and put the string code in `error.data.code`, for example:

```json
{"jsonrpc":"2.0","id":7,"error":{"code":-32000,"message":"PC offline","data":{"code":"PC_OFFLINE"}}}
```

| `error.data.code` | Execution and retry |
|---|---|
| `PC_DRAINING` | Not executed. Retry after a new registration. |
| `PC_BUSY` | Not executed. Retry when capacity is available. |
| `PC_BAD_REQUEST` | Not executed. Correct the request before retrying. |
| `PC_OFFLINE` | Not executed. Retry once the PC is available. |
| `OUTCOME_UNKNOWN` | May have executed. **Do not automatically retry writes.** Check the target first. |

## v1.1 capability: refusal inbox

The local connector offers this extension only with `MCP_PC_INBOX=1` and an active durable audit writer.
After negotiation it collects at registration and every 15 minutes after a pass. It fetches again immediately
after a verified release when `more` is true. While publication catches up it checks local frontiers once a
second for up to 60 seconds; pending records stay in the inbox for a later pass. HTTP exchanges are paired
by request. On WebSocket only one inbox operation may be pending, separately from ordinary calls and acks;
a 10-second inbox timeout retires the socket so a late frame cannot satisfy a new request.

The optional Worker sender records policy denials, rate limits, declined confirmations, invalid requests, offline, busy, draining and unknown outcomes. Authentication failures are summarized separately. Internal hub refusal metadata is never a connector message or client header. No successful PC result is inspected for refusal codes. Delivery adds at most a 1,500 ms wait for the inbox; leave `PC_AUDIT_INBOX` unset. See JOURNAL.md.

The wire version stays `v:1`. Use the usual authenticated HTTP POST or registered WebSocket, with the same `connection_id`, `boot_id` and `generation` on every message. Add `"capabilities":["v1.1"]` to `register`. Only an echo of that field in `registered` enables collection. Use a fresh generation to change capabilities. The inbox is `pc:<connection_id>`; no client-supplied inbox name or access to `unattributed`. Inbox requests do not renew the lease. Send one at a time.

| Peer | Worker | Behavior |
| --- | --- | --- |
| v1 | New | Original registration and calls; no extra fields or unsolicited pages. |
| v1.1 | Old | A strict v1 Worker may reject the extended register with HTTP 400 `PC_BAD_REQUEST` or close 4400. Register again without the extension; do not probe that registration. |
| v1.1 | New, disabled | No capability echo. Do not fetch. |
| v1.1 | New, enabled | Both PC switches on and audit not off: fetch explicitly; never receive a page on poll or heartbeat. |

1. `{"type":"inbox_fetch","after":0,"limit":128}` (identity omitted here). `after` is an optional nonnegative safe integer, exclusive, default 0. `limit` is an optional integer 1–128, default 128. `type:"inbox"` returns `stream`, `released_through`, `more` and `records` in sequence order. The encoded array is at most 256 KiB. An empty page has no receipt.
2. Keep the exact returned `{seq,id,at,body}` records. The hub emits compact `JSON.stringify(record)` bytes. The connector hashes the received record slices in order, without re-serialization, plus one LF **after every record**, including the last. Hash the UTF-8 bytes with SHA-256; use lowercase hex. No sorting, envelope or stream field. Keep the stream and range with the local journal. Publish and verify the whole page before requesting release. The hash checks page identity, not proof of publication by itself.
3. `{"type":"inbox_release","through_seq":42,"receipt_hash":"<64 lowercase hex>"}` names the last sequence of one fetched page. Release in contiguous order. `type:"ack"` echoes `through_seq` and returns `released` (zero for a matching replay or an already archived page). The hub retains the last 16 distinct page proofs for the registration across wake. After replacement or proof eviction, refetch from the released frontier. Never release a partial page or an unseen prefix.

Invalid inbox requests, missing negotiation, a wrong hash or a skipped range return HTTP 400 `PC_BAD_REQUEST` or a WebSocket `type:"error"` with that code. A fetch refusal disables collection for that registration. A release refusal retains the journal mapping and refetches from the released frontier on the next pass in the same registration. Concurrent inbox work can return `PC_BUSY`; temporary storage failure returns `PC_UNAVAILABLE` (HTTP 503 or WebSocket error). Existing stale/expired owner rules take precedence. No inbox message initiates a tool call.
