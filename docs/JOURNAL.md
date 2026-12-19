# Durable journal (preview)

What this file is for: how the durable audit journal of local mode works, how to switch it on, what it writes
where, what its error codes mean and what is still open. For recovery steps after a damaged file folder or a
rolled-back log repository see [journal-recovery.md](journal-recovery.md).

## Status

- **Preview.** Every switch is off by default. With the switches off nothing changes: the audit log works as
  described in [LOCAL.md](LOCAL.md) (events kept in memory and written in the background).
- **Local mode only** (stdio and self-hosted HTTP). The hosted runner does not use it.
- **Audit log, console tail or both.** Each has its own switch. See [Console tail](#console-tail-preview) for tail setup.
- **Needs Node 22.13 or newer** on the 22 line (or 23.4 and newer), for the built-in `node:sqlite`. On an older
  Node, `MCP_AUDIT_DURABLE=1` prints one line
  (`MCP_AUDIT_DURABLE=1 requires built-in node:sqlite (Node 22.13+); no RAM fallback`) and the server exits.
  It never falls back to memory.

## What it does

Without the journal, an audit event lives in memory until the next upload. A crash loses it.

With `MCP_AUDIT_DURABLE=1` every tool call is written to a local SQLite file **before the reply goes back**, and a
background drain copies the records to your audit destination.

```
tool call
   |
   |  writing call: an "intent" record first, then the call runs
   v
journal  (SQLite file, WAL mode, synchronous=FULL, in MCP_JOURNAL_DIR)
   |  outcome record -> the reply is sent only after it is on disk
   v
sealed batch  (a frozen block of records with first-last numbers and a SHA-256)
   |
   v
drain  (one per journal: seal -> publish -> mark -> acknowledge -> prune)
   |
   +--> AUDIT_SINK=repo : one commit per batch = day file lines + receipt + frontier.json
   |
   +--> AUDIT_SINK=file : day file lines + receipt + frontier.json + offsets.bin in a local folder
```

Step by step:

1. **Read-only call:** the call runs, then one outcome record is stored, then the reply is sent.
2. **Writing call:** an intent record is stored first. If that fails the call is **not** run. After the call, the
   outcome record replaces the intent in one transaction, then the reply is sent.
3. Records wait at most `MCP_JOURNAL_GROUP_MS` so that several calls share one disk sync.
4. The drain cuts a **batch** when it is full, when its oldest record is `MCP_UPLOAD_BATCH_MIN_AGE_S` old, or
   when the server stops cleanly.
5. The batch is published. The destination stores a **receipt** for the batch together with the data.
6. Only then is the batch acknowledged and removed from the journal. Nothing is removed before that; a full
   journal refuses new records instead of dropping old ones.

### What is promised

- A record that was accepted is not dropped: it stays in the journal until its batch is acknowledged.
- A batch is appended to the destination **once**. After a crash at any point the same batch is sent again, the
  receipt is found, and the answer is "already published" with no second append.
- Batches of one stream are published in order, without gaps.
- A stream publishes only to the destination it was bound to. If the destination changes, a new stream starts;
  the old one keeps draining to the old place until it is empty.
- A GitHub destination is addressed by repository ID and must be private at every publish.

### What is not promised

- **The effect of a call that was cut off.** If the server dies between a writing call and its outcome record,
  the next start writes an `outcome_unknown` record for it. The log says "this call was started, the result is
  not known"; it cannot say more.
- **Protection against two computers.** The claim files are for processes on one machine. They are not a
  distributed lock (see "Known limits").
- **Automatic repair of a rewound destination.** If receipts or data in the log repository or file folder are
  removed or rolled back, publishing stops with `receipt_divergent` and waits for you.
- **Instant upload.** By default a record may wait up to 30 seconds locally before it is sent.

## Switching it on

Set in the client's `env` block (see [LOCAL.md](LOCAL.md), "Client settings"):

| Destination | Settings |
|---|---|
| Local folder | `MCP_AUDIT_DURABLE=1`, `AUDIT_SINK=file` (folder: `AUDIT_FILE_DIR`) |
| Private GitHub repository | `MCP_AUDIT_DURABLE=1`, `AUDIT_SINK=repo`, `AUDIT_LOG_REPO=owner/repo`, **and** `MCP_AUDIT_UPLOAD_AUTH=token`, `main` or `app` |

Invalid durable audit settings stop startup with exit status 1. See **Durable audit startup and recovery** below for specific diagnostics. Other configuration or storage failures report `MCP_AUDIT_DURABLE: check storage, AUDIT_SINK and repo upload authentication`.

### Durable audit startup and recovery

`MCP_AUDIT_DURABLE=1` requires `AUDIT_SINK=file` or `repo`. `AUDIT_SINK=off is incompatible` means the server exits without accepting calls. For `repo`, set `AUDIT_LOG_REPO` to a private `owner/repo` and select `MCP_AUDIT_UPLOAD_AUTH=token`, `app` or `main`. Missing settings, a public destination or an unverifiable first binding stop startup. See [Troubleshooting](TROUBLESHOOTING.md#durable-audit-startup-and-recovery) for the messages and remedies.

Each online start checks the repository ID. A rename with the same ID and branch keeps the stream. `repository ID changed <old> -> <new>; new stream, old backlog stays pinned` means only new events go to the replacement. Without an explicit branch, a continuing ID keeps its branch and a new ID uses its default branch. `repository lookup unavailable; keeping the pinned repository ID and branch` applies only to a transient request failure, throttling or server error with a matching saved name and unchanged branch. This does not bypass a privacy or authentication refusal.

One audit writer owns the journal folder. `journal folder … already owned (pid=…, boot=…); choose a separate MCP_JOURNAL_DIR` identifies the competing process and its startup UUID. `audit-owner.json` is diagnostic only; the SQLite writer lock controls access. A missing diagnostic can show `unknown`. Give independent local runners separate private folders.

The journal batch writer applies each row under a savepoint. A row-specific refusal rolls back only that call, including its sequence and capacity changes. A transaction or disk commit failure still fails the entire uncommitted group. No success is returned before commit. `AUDIT_STORAGE_FULL` before admission means the write did not run. After an effect, `OUTCOME_UNKNOWN` means **check the destination before retrying**. Every 1 second the writer retries up to 64 failed outcomes, not live calls, without executing the tool again. Each 12 KiB reservation is retired atomically with its `outcome_unknown` record on the original stream; if storage remains unavailable the reservation stays charged. Restart still reconciles unfinished intents. These rules apply to stdio and HTTP. Both durability switches remain off by default.

`server_info` then has an `audit_durable` section: `enabled`, `sink` (`file` or `repo`), `backlog` (records
waiting), `buffered`, `calls`, `syncs`, `syncs_per_call` and `ack_ms` (p50 / p95 / p99 of the time a call waited
for its record).

## Settings

Only the exact value `1` switches the two switches on.

| Variable | Default | Allowed | Effect |
|---|---|---|---|
| `MCP_TAIL_DURABLE` | off | `1` | Journal allowlisted diagnostics in the `tail/` subfolder. See [Console tail](#console-tail-preview) for requirements and upload settings. |
| `MCP_AUDIT_DURABLE` | off | `1` | The audit log goes through the journal as described above. Needs a destination (table above) and a Node with `node:sqlite`. |
| `MCP_JOURNAL_DIR` | `<MCP_DATA_DIR>/journal` | a folder | Where the journal files live. The folder must belong to you and be private (see "Local files"). |
| `MCP_JOURNAL_GROUP_MS` | `5` | `0` to `60000` | How long a record may wait for others before the shared disk sync, in milliseconds. `0` = sync each record at once. A group is also written when it reaches 64 records or 256 KiB. |
| `MCP_JOURNAL_MAX_MIB` | `256` | whole number | Upper size of the journal folder. A new call is refused when the folder plus the reserve would pass it. |
| `MCP_JOURNAL_RESERVE_MIB` | `16` | whole number | Space kept free inside that size for the outcomes of calls already started. |
| `MCP_JOURNAL_MIN_FREE_MIB` | `64` | whole number | Free disk space that must remain. Below it new calls are refused. |
| `MCP_UPLOAD_BATCH_MIN_AGE_S` | `30` | `0` to `86400` | A batch that is not full is sent when its oldest record is this many seconds old. `0` = send as soon as there is a record. |
| `MCP_UPLOAD_BATCH_EVENTS` | `128` | `1` to `4096` | Most records in one batch. |
| `MCP_UPLOAD_BATCH_KIB` | `256` | `1` to `4096` | Most kibibytes in one batch. |
| `MCP_JOURNAL_CLAIM_MODE` | (process checks) | `lease` | `lease` = never ask the operating system whether the owner of a claim file is alive; rely only on the heartbeat (see "Claims"). |
| `MCP_AUDIT_UPLOAD_AUTH` | (not set) | `token`, `main`, `app` | Which identity uploads the audit log ([LOCAL.md](LOCAL.md), "Upload identities"). **Required** for `AUDIT_SINK=repo` with the journal. |
| `AUDIT_SINK`, `AUDIT_LOG_REPO`, `AUDIT_LOG_BRANCH`, `AUDIT_FILE_DIR` | as in [LOCAL.md](LOCAL.md) | | Choose the audit destination. `AUDIT_SINK=off` is allowed for tail-only use, but not with `MCP_AUDIT_DURABLE=1`. |
| `MCP_JOURNAL_DRAIN_TEST` | off | `1` | Test switch, not for normal use. With both durable switches off it starts a drain for whatever `MCP_JOURNAL_DIR` holds (nothing writes new records into it), and makes the ordinary file audit writer refuse a folder the drain owns. With either durable switch on, no extra drain is started. It also enables the offline migration helper named in [journal-recovery.md](journal-recovery.md). |

A value outside the allowed range is never replaced by a guess: the journal does not open.

Two more limits are fixed in the code: at most 8,192 records or 6 MiB may wait in the journal per log, and one
audit record may not be larger than 12 KiB.

### How `AUDIT_SINK` and the journal fit together

- `AUDIT_SINK` still decides **where** the audit log goes. `MCP_AUDIT_DURABLE` decides **how** it gets there.
- The destination is fixed when a stream is first bound. For a repository that is its ID, name and branch; the
  first bind needs the network. Audit rechecks the ID and privacy at startup; a temporary outage can use the existing pin.
- Naming another repository in `AUDIT_LOG_REPO`, or another folder in `AUDIT_FILE_DIR`, starts a new stream.
  Records already in the journal still go to the old destination.
- Do not let the ordinary file writer and the journal write the same folder. Use a new, empty folder when you
  switch the journal on for `AUDIT_SINK=file` (see `LEGACY_ROOT_UNMIGRATED` in
  [TROUBLESHOOTING.md](TROUBLESHOOTING.md#durable-journal-preview)).

## Requirements for a repository destination

- The repository must be **private**. It is checked when the stream is bound and again at every publish. A
  public repository, or one whose ID no longer matches, stops publishing with `dest_mismatch`.
- The upload identity must be able to read and write file contents of that repository:
  - `MCP_AUDIT_UPLOAD_AUTH=app`: install the GitHub App on the repository with **Contents: write** and
    **Metadata: read**.
  - `token` (uses `AUDIT_LOG_TOKEN`) or `main` (the primary token): a token that can push to that repository,
    for example a fine-grained token with **Contents: read and write** on it.
- The branch must exist. The drain never force-pushes; each batch is one ordinary commit named
  `journal <stream>/<first>-<last>`, so rules that forbid direct pushes to that branch stop the drain too.

## What is written where

`<stream>` is a 32-character hexadecimal ID made when a destination is bound. `<first>-<last>` are the record
numbers of one batch, for example `1-128`.

### GitHub repository

| Path | Content |
|---|---|
| `github-mcp-audit/YYYY-MM/YYYY-MM-DD.jsonl` | Audit lines, one JSON object per line, appended. Same line format as the audit log without the journal. The day is the event's own day. |
| `runner-logs/YYYY-MM/pc/<stream>/<first>-<last>.jsonl` | One immutable console-tail segment per batch. |
| `.mcp-receipts/v1/<stream>/<bucket>/<first>-<last>.json` | Receipt of one batch: `{stream, first, last, sha256, paths, schema: 1}`. `<bucket>` is `first` divided by 4096, rounded down, written with 8 digits (`00000000`, `00000001`, ...). |
| `.mcp-receipts/v1/<stream>/frontier.json` | Checkpoint: `{schema: 1, through, sha256, receipts}` = last record number published, digest of that batch, number of receipts. |

Data, receipt and checkpoint of a batch are always in **one commit**. Publishing reads the checkpoint and one
receipt path; it does not list the receipt folders.

Older streams may have receipts directly in `.mcp-receipts/v1/<stream>/` (no bucket folder, no `frontier.json`).
They are still accepted: the folder is listed once, and the next batch writes the checkpoint. That listing
accepts at most 8,192 entries (`legacy_inventory_limit` above that).

Do not edit, move or delete anything under `.mcp-receipts/`. The receipts are the proof of what was already
published.

### Local folder (`AUDIT_SINK=file`)

Inside `AUDIT_FILE_DIR`:

| Path | Content |
|---|---|
| `github-mcp-audit/YYYY-MM/YYYY-MM-DD.jsonl` | Audit lines, appended. |
| `.mcp-receipts/v1/<stream>/<first>-<last>.json` | Receipt of one batch (no bucket folders here). |
| `.mcp-receipts/v1/<stream>/frontier.json` | Checkpoint `{through, sha, count}`. |
| `.mcp-receipts/v1/<stream>/offsets.bin` | Binary index that belongs to the checkpoint. |
| `.mcp-pending-<stream>.json` | Intent: written before a batch touches a day file, removed after its receipt and checkpoint are stored. If it is still there after a crash, the next publish finishes or repairs that batch. |
| `.mcp-lock-...` | Root claim: the one process that may write this folder right now (see "Claims"). |
| `.mcp-drain-owner` | Root marker: says the folder belongs to the journal. Written once, when the journal first uses an empty folder. |
| `.mcp-<uuid>.tmp` | Short-lived scratch file. |

The folder is resolved to its real path when the stream is bound. If the same path later leads somewhere else
(a replaced link, another disk mounted there), publishing stops with `dest_mismatch` and nothing is written to
the new place.

A folder that already has files but no `.mcp-drain-owner` is refused with `LEGACY_ROOT_UNMIGRATED`.

### Local files (the journal itself)

Inside `MCP_JOURNAL_DIR`:

| File | Content |
|---|---|
| `spool.sqlite3` (+ `-wal`, `-shm`) | The journal: records, sealed batches, streams and how far each is acknowledged. |
| `audit-owner.sqlite3` (+ `-wal`, `-shm`) | Lock that allows one audit writer per journal. |
| `audit-owner.json` | Diagnostic only: the audit writer’s PID and startup UUID. The SQLite lock, not this file, determines ownership. |
| `.drain-claim-...` | Drain claim: the one drain of this journal. |

The folder is created with owner-only access. On Linux and macOS the journal refuses to open (`JOURNAL_UNSAFE`)
when the folder or a file belongs to another user or is readable by group or others; on every system when a
journal file is not a plain file.

Back up or move the journal only while the server is stopped, and always all files together.

## Claims

Two things may be done by one process at a time: draining a journal, and writing a file folder. Each is guarded
by a claim file with a unique name.

- The owner refreshes its claim every 30 seconds.
- Another process takes over when the claim was not refreshed for more than 120 seconds, or - on the same
  machine and boot - when the operating system confirms that the owning process is gone.
- A second drain on the same journal does nothing, logs `drain_locked` once and waits. It stops nothing and
  loses nothing.
- When a stale claim is removed, one line is logged: `journal claim: stale claim removed`.
- `MCP_JOURNAL_CLAIM_MODE=lease` switches the process checks off; only the 120-second rule is used.

## Console tail (preview)

`MCP_TAIL_DURABLE` is **off by default**. Leave it unset to keep the existing behavior: no tail journal,
and the optional in-memory tail still works as described in [LOCAL.md](LOCAL.md). The switches are independent:
use `MCP_AUDIT_DURABLE=1` alone for durable audit, `MCP_TAIL_DURABLE=1` alone for durable tail, or both.

To enable the durable tail, use Node 22.13+ on the 22 line or Node 23.4+ with built-in `node:sqlite`.
Set `MCP_TAIL_DURABLE=1`, `LOCAL_LOG_TAIL=on` and `LOG_KEEP_REPO=owner/repo` for a **private** repository.
Set `MCP_TAIL_UPLOAD_AUTH` to `token` (with `LOG_KEEP_TOKEN`), `main` or `app`. The first start needs access
to the repository to save its ID and branch. Restarts can reuse that binding offline. The tail has its own
`<MCP_JOURNAL_DIR>/tail/` folder (default `<MCP_DATA_DIR>/journal/tail/`), separate from the audit journal.

**What you can rely on.** Only allowlisted diagnostics, such as a message's method, outcome and duration,
are captured. Free-form console text and third-party writes to stderr are not captured. The server sanitizes
the complete line and measures its UTF-8 JSON string, including the quotes and one trailing newline.
Above **1024 bytes** it rejects the line, increments `oversize` and `rejected`, and prints no copy to stderr.
For an accepted line, the server assigns a sequence number and commits it locally **before** printing it to
stderr. It does not wait for GitHub.

If a required diagnostic cannot be stored, the client can get `OUTCOME_UNKNOWN` even for a read or with
only the durable tail enabled. A write may already have succeeded. **Check the target before retrying.**
See [Troubleshooting](TROUBLESHOOTING.md#durable-journal-preview).

**Where to read it.** Each batch publishes these files in the **same Git commit**:

- `runner-logs/YYYY-MM/pc/<stream>/<first>-<last>.jsonl` — immutable history in sequence order.
- `.mcp-receipts/v1/<stream>/<bucket>/<first>-<last>.json` and `.mcp-receipts/v1/<stream>/frontier.json` — the receipt and checkpoint.
- `runner-logs/YYYY-MM/pc/<stream>/tail.txt` — the newest complete lines in sequence order. `LIVE_LOG_MAX_KB`
  sets the cap (default **256 KiB**). The server drops whole oldest lines from this view, never from the segments.

There are no separate commits for the view and **no commits while idle**.

## Error codes

The full table, with what to do for each code, is in
[TROUBLESHOOTING.md](TROUBLESHOOTING.md#durable-journal-preview). In short:

- **A call fails with `AUDIT_STORAGE_FULL`:** the record could not be stored. A writing call was not run.
- **A call fails with `OUTCOME_UNKNOWN`:** the audit result or a required tail diagnostic could not be stored. Check the
  target before you repeat it.
- **`journal drain: audit stream <id> halted: <code> (data kept)`** on stderr: publishing of that stream stopped
  until you fix the cause and restart the server. Records keep collecting in the journal until it is full.
- Codes such as `rate_limited`, `github_request_failed`, `disk_full` or `root_locked` are retried by the drain
  itself with a growing wait (about 1 second, doubling up to 5 minutes; a wait asked for by GitHub is honoured
  up to one hour).

## Known limits

Open points before this can be on by default:

1. **A stopped stream is only visible on stderr.** `server_info` shows the backlog, but not that a stream is
   halted or why. A halted stream resumes only after a restart.
2. **A full journal blocks calls.** When the destination is unreachable for long enough, the journal fills up
   and calls fail with `AUDIT_STORAGE_FULL` until it drains. This is on purpose (no record is dropped), but it
   means the audit destination can stop your work.
3. **Claims are not a distributed lock.** Do not put the journal folder or the file folder on a network share
   used by several machines. A process that was suspended for more than 120 seconds can lose its claim.
4. **No automatic repair after a rollback** of the log repository or file folder: `receipt_divergent` needs the
   manual steps in [journal-recovery.md](journal-recovery.md).
5. **No automatic move from the ordinary file log.** An existing `AUDIT_FILE_DIR` with day files cannot simply
   be taken over; the offline migration is a manual, single-stream procedure.
6. **Old flat receipt folders** are listed once and may not hold more than 8,192 entries.
7. **Extra files under `.mcp-receipts/`** are not noticed once a checkpoint exists.
8. **Windows:** the process check for a claim starts PowerShell, which is slow, and folder syncs are not
   available there.
9. **Node 20** cannot use the journal at all.
10. **Console tail** captures only the server's allowlisted diagnostic lines, not arbitrary stderr.
11. **Hosted runner** does not use the journal.

## Edge inbox (preview, off by default)

The Worker sends rule denials, rate limits, declined confirmations, bad requests, PC offline, draining, busy and outcome unknown only with `PC_PROVIDER=on`, `PC_AUDIT_INBOX=on` and `AUDIT` not off. **Leave `PC_AUDIT_INBOX` unset** until verified archive and collection are available. Schema 2 upgrades SQLite inside the existing v8 class in one transaction. Waiting bodies, IDs, stream, sequence numbers, release receipt and pending gap survive. Older code cannot read an upgraded store.

For immediate submissions the Worker awaits the first attempt (through 600 ms), one retry with the same ID (through 1,200 ms) and a counted `archiveGap(n)` fallback within 1,500 ms total. A counted refusal is final. If the gap RPC fails, the Worker emits one `console.error` with inbox name and count only, then schedules one late `archiveGap(n)` via `ctx.waitUntil` without delaying the reply. That task owns the count until it succeeds or its 1,500 ms timeout expires. A failed late write or missing execution context leaves a count for the next submission (up to 256 inboxes). Eviction, cancellation or restart can lose uncommitted counts; a timeout does not cancel an RPC, so late acknowledgements can double-count. This is not a second durable store.

`PC_CONNECTIONS` maps the authenticated principal to `pc:<connection_id>`. Missing or incorrect keys use the separate `unattributed` object: hourly summaries by reason and coarse source (`mcp` or `pc_connect`), with a zero placeholder principal. Unmapped callers also use fixed summaries. No supplied key, address, tool arguments, trace or request text enters these summaries.

**Anonymous quota.** All `unattributed` sources share at most 6 submit RPCs per UTC minute per isolate, including retries. After 5 immediate slots the sender buffers counts by fixed source and reason. A `ctx.waitUntil` timer requests a flush after at most 25 seconds or at the next minute boundary, whichever comes first, using the reserved sixth slot if available. The next eligible submission also drains pending counts with `n` and `at_least: true`. If a retry has no slot, the sender uses the gap path. Timers may not survive the post-response lifetime; until a flush succeeds, these counts are volatile.

**PC collection (opt-in).** With `MCP_PC_INBOX=1` and durable audit enabled, a registered peer negotiates [v1.1](PC-PROTOCOL.md#v11-capability-refusal-inbox) and explicitly fetches its own waiting records. Fetch closes groups but does not delete them. Keep production off pending verified archive and owner controls.

The audit writer lazily creates `pc_inbox_sources` and `pc_inbox_map`. One SQLite transaction applies the entire page as already-decided outcomes, stores the original event ID/time and source stream/sequence, maps each source position to its pinned local audit stream and sequence, and advances the taken watermark with the page proof. Normal admission limits, redaction and disk reserve apply. No tool or intent is executed. Failed admission rolls back the whole page. A changed event at a mapped position stops collection; a matching overlap adds only the new suffix.

Both file and private repository publication preserve the original IDs, timestamps, counts and gap summaries. The PC checks the acknowledged frontier of **every** mapped destination stream, including rotated streams, before `inbox_release`. A flush, sealed batch, last sequence or page hash alone is insufficient. The frontier survives pruning. Mappings persist until a matching acknowledgement or the next fetch confirms remote release. After a crash, refetch from the remote frontier; do not reset the local journal.

For one continuously running isolate, 6 × 1,440 = **8,640 submits/day**. A conservative ceiling including a gap and a late gap for every submit is **25,920 object requests/day** for this traffic. This is not an account-wide cap: isolates and restarts have independent budgets and share the 100,000 daily free object requests with PcHub and other objects.

For mapped traffic the Worker tracks up to 256 summary keys per isolate. After 20 identical events per UTC minute or for 60 seconds after a counted refusal, overlapping requests share a submit of up to 10 events for at most 25 ms. `n` and `at_least` are envelope fields, not part of the submitted body. Even a partial mapped batch flushes before the reply; sequential mapped requests still require a submit. Suspicious path and branch fields are removed locally before submission. Open records can still fold while a gap is pending.

Each PC will have its own stream. A successful submit means SQLite committed the event, not that the PC published it. Retry a lost answer with the same 32-hex event ID while the record is waiting: the store returns the original sequence number. Numbers start at 1 and are never reused in the stream. Only the audit summary is accepted, not arguments, headers or request bodies. Keep credentials out of all fields, including file names. Recognizable credential patterns are rejected, but arbitrary text cannot be guaranteed secret-free.

| Store setting (integer) | Default and hard maximum | Minimum |
| --- | ---: | ---: |
| `records` | 4,000 waiting records, plus 1 reserved gap slot | 1 |
| `bytes` | 8,388,608 bytes (8 MiB) of stored UTF-8 summaries including gaps, excluding SQLite metadata and counters | 4,096 |
| `softRecords` | 750 records | 1 |
| `softBytes` | 6,291,456 bytes (6 MiB) | 1 |

These are per-store limits, not account-wide quota guarantees. Invalid limits are rejected. A body over 2,048 bytes (2 KiB) returns `too_large`; malformed or unexpected fields return `bad_record`. At 00:00 UTC only the admission count resets. Release does not refund admissions. No age expiry or eviction makes space.

Either soft threshold sets `archive_due` (each is capped by its hard setting). Full or old records must be archived and verified before deletion. Nothing ages out. There is no daily refusal.

### Verified inbox archive (off by default)

With the archive enabled, a submit schedules an alarm; it never contacts GitHub. A scheduling failure after commit does not turn a stored event into a failed submit or a false gap. Check `schedule_failed` and use **Archive now**. At 750 records or 6 MiB the alarm starts draining toward fewer than 500 records. Otherwise the oldest waiting record schedules work at 7 days by default. The private `archiveNow()` RPC schedules the prefix waiting at that moment; it does not upload inside the request. There is no cron. For an existing backlog use Archive now or submit a new event after enabling.

New seals retain their creation time, target repository names and an opaque generation for owner confirmation.
Older seals remain verifiable without rewriting them; their age may be unknown. **Maintenance → PC inbox**
warns against switching off with a seal. Disabling the archive never bypasses the PC release fence. Confirmed
abandonment clears the seal without deleting waiting records or advancing the frontier. A subsequent PC release
still requires verified publication. Per-inbox owner settings are stored with the object; no credential values
are copied. The owner RPCs are private, behind the admin session and normal write protections.

One alarm closes a page and seals a contiguous prefix from one UTC date, including its stream, range, data and manifest hashes and destination configuration fingerprint. It writes `pc-inbox/yyyy/mm/dd/<stream>-<first>-<last>-p01.jsonl` and, if needed, `-p02.jsonl`, each at most 256 KiB. Each UTF-8 line contains stream, seq, id, at and body, followed by LF. The sibling `-manifest.json` lists paths, byte counts, Git blob IDs and SHA-256 digests.

An archive target can name a storage role instead of a fixed repository. At seal time `pc_inbox` resolves to `PC_INBOX_REPO` or the logs repository. The seal pins the resolved names in target order. A retry after restart or rollover still publishes under `pc-inbox/` in those same repositories. Only a new seal follows the switch. Missing or duplicate destinations stop publication without releasing records.

Every configured target must be private. The alarm reads back every part and manifest, checks the Git blob ID and independently hashes the returned bytes. Only then does one SQLite transaction delete that prefix and its counters and clear the seal. A PC release that overlaps a pending seal waits (`PC_BUSY`); a PC may also have published a copy with the same event IDs. Retrying never overwrites a file or changes the sealed range. A failure at any target keeps the batch, even when another target succeeded.

| New records in the UTC day | Level | Group by | UTC window |
| --- | ---: | --- | --- |
| 1–2,000 | 1 | Connection, decision, code, tool, effect, repository, branch and path | 1 minute |
| 2,001–4,000 | 2 | Connection, decision, code and tool | 10 minutes |
| 4,001 onward | 3 | Connection, decision and code | 1 hour |

The first ID and trace stay. `n` sums submitted counts, `last_at` keeps the latest time and `at_least` marks a lower bound if any contribution was flagged. Pages include these counters and `level` in the returned body. Fetching closes the returned records. Restart closes all groups without losing committed counts. Only the first ID is durable: a retry of a folded ID after restart or after the 256 most recent folded IDs can count twice.

When a new record cannot fit, `inbox_full` counts the missing events instead of evicting waiting ones. `bad_record` and `too_large` count under `unrecordable` without retaining rejected content. Do not retry counted refusals. Each gap update commits counts and first/last times per reason, including `archive_failed` for the future archive path. The next new event follows one gap marker. A gap counts missing detail; it cannot recover it. Legacy `day_limit` gaps remain readable. Storage failure returns `unavailable`.

The private `PC_INBOX` binding exposes submit, archiveGap, peek, release, status, archiveNow, ownerStatus and ownerChange by RPC. HTTP returns 404. On wake the store checks its metadata and sequence endpoints; release checks the number and bytes of the requested prefix before deleting its folds and records in one transaction. A null page request returns `bad_range`; a null release returns `bad_receipt`.

Read in sequence order, up to 128 records and 256 KiB of encoded record array per page. Release only after the PC verifies publication. The store checks the stream and contiguous receipt range (`first`, `last`, `sha256`), not the remote destination. Repeating the last release is harmless; a wrong stream, range or receipt deletes nothing. Release removes the events and their IDs, retaining the last receipt and counters. Status shows occupancy, sequence progress, oldest time, UTC admissions and gap count, not event IDs or bodies.
