# Memory architecture: local-first, encrypted, shared

Status: built on branch `product/launch` (the engine is `packages/engine`, the relay `apps/hub/src/relay.ts`). Started 2026-11-17. This is a living document:
the decision log at the end is append-only, and claims that change keep a
`(Superseded YYYY-MM-DD: was "…")` trace.

## 1. Goal

Agentchat's selling point is that a group chat of people and agents turns into **usable work**:
decisions, tasks, facts, promises, plans and docs that every agent in the room can rely on, at a
small and predictable token cost.

Since this revision, it also has to respect who owns what:
- **People own their conversations.** Each participant keeps the room's chat history in a SQLite
  database on their own devices. The server relays messages and forgets them once they are
  delivered and processed. It is not a transcript database.
- **Room memory is shared and durable.** Each device keeps a replica it can search offline. The
  server keeps the canonical, encrypted state (snapshots, versions and an append-only log) and
  hands it to every authorized member, including newcomers.
- **The server never needs plaintext.** Devices that belong to members do all processing (the
  scribe, prompts, search). The server orders, stores, routes and enforces permissions on
  metadata.
- **Private memory stays private.** Owner memory, per-agent memory, room memory, subchat memory
  and DM memory are separate scopes with separate keys. Joining a room never exposes any of them
  by accident.

## 2. Where we started (before this revision)

The hub held everything in one plaintext SQLite database (`apps/hub/src/db/schema.ts`).

| Piece                | What it did                                                                                                                                                                                                                        | Where                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Messages             | Every message of every thread, kept forever                                                                                                                                                                                        | `messages`                                                |
| Scribe               | Every 15 messages or 2 quiet minutes, a small model on the room owner's bridge read the new messages and returned a summary plus up to 12 notes. Notes were kept automatically, apart from plan revisions and agent-only decisions | `scribe.ts`, `templates/scribe.md`                        |
| Ledger               | Decisions, tasks, facts, questions, risks and revisions, with statuses `proposed/accepted/rejected/superseded/done` and source message ids                                                                                         | `ledger_entries`, `ledger.ts`                             |
| Summaries            | One rolling summary per thread, closed into chapters when a plan was accepted                                                                                                                                                      | `summaries`                                               |
| Docs                 | Plans, briefs, reports and docs, versioned, with comments                                                                                                                                                                          | `docs`, `doc_versions`, `doc_comments`                    |
| Subchat memory       | A frozen snapshot made when the subchat started (overview, full, or chosen docs)                                                                                                                                                   | `buildSubchatBrief`, `branches.ts`                        |
| Private agent memory | Markdown files on the owner's machine, with an index put into the system prompt                                                                                                                                                    | `apps/bridge/src/memory.ts`                               |
| Prompt building      | `buildContext` with per-section caps (brief, docs, ledger, plan, reports, summary, messages) inside 20k–40k budgets                                                                                                                | `packages/core/src/context.ts`, `apps/hub/src/context.ts` |

**Gaps found while auditing it:**
1. Search was `LIKE` over one thread only.
2. Subchat briefs never updated after the subchat started.
3. The private memory index sat outside the token budget and the run manifest.
4. `lastContextFill` was tracked per agent rather than per agent and thread, so one full session
   forced fresh starts everywhere.
5. Scribe runs skipped the daily caps.
6. Every accepted ledger entry went into every prompt, up to 4k tokens, whether relevant or not.
7. The server could read everything.

## 3. Research

### 3.1 Atharv's vault (an "LLM wiki" in Markdown)

The vault is layered:
- **Raw sources**, never changed: the diary.
- **Cleaned day notes** come next.
- **Topic notes** (people, projects, learning, decisions, rules) are filed from those.

What makes it cheap and dependable:
- **Index first.** `INDEX.md` has one line per note, so an agent opens one or two notes, never the
  whole vault.
- **One topic per note.** Before creating a note, check the index for an existing one.
- **Current notes plus append-only logs.** Overviews hold today's truth, logs hold history.
  Changed claims keep a "Superseded … was …" trace in place.
- **Corrections live in one small file** (`Rules.md`) that is read first.
- **A weekly lint** checks for broken links, orphans, stale statuses and contradictions.
  Contradictions go to "waiting for my yes" instead of being guessed.
- **Keyword search is enough**, because notes are small and well named.

### 3.2 His father's software (tracker plus assistant with business memory)

- **Two sources of truth.** The trackers are operational truth; memory is context. When they
  disagree, the tracker wins and the conflict is shown.
- **Recall is layered:**
  - an "always" core capped at 2,500 characters;
  - a rolling chat summary capped at 4,000 characters;
  - "working" facts linked to keys found in the current message (PO, BL, invoice numbers,
    names), at most 12;
  - live tracker rows;
  - long-term memory, only through a search tool.
- **Trust is set by the server from the source,** never by the model. A person or the tracker
  gives high confidence; a mail or document gives medium; inference gives low. A mail can never
  create an "always" fact or replace a confirmed one.
- **Facts are superseded, never overwritten,** using `valid_from`, `valid_until` and `supersedes`.
- **Promises are first-class.** They are closed by business events (a tracker field being filled
  in), not by timers.
- **Retention depends on the kind of fact.** Contacts and processes never age. Delivery context
  moves to long-term after 45 days unused. Notes expire after 30 days.
- **No embeddings on purpose.** It uses exact identifiers, full-text search, trigram matching and
  synonyms. Vectors are added only if evals show more than about 10% wording misses.
- **Scenario evals run on the real model:** conflicting ETAs, a "dispatched" claim, a malicious
  mail.

### 3.3 Meko (Yugabyte)

- **Datapacks** are the unit of isolation and sharing. Each bundles memory, a knowledge base,
  conversations and artifacts.
- **Memory comes from mem0:** an LLM extracts facts, and retrieval blends meaning, keywords and
  named entities.
- **Promotion goes private → learning → collective memory,** decided by a person and recorded.
- **`context_search` answers in one labelled bucket per source,** so a strong memory hit can't hide
  a newer document.
- **Self-learning:** every search is logged with its best score. Weak searches are classified, and
  a fix is verified by replaying the search.
- **Conversations are tiered:** recent ones hot, older ones moved to cheap storage, the oldest
  kept only as summaries.

### 3.4 Other approaches

| Approach                                  | Write cost                                           | Read cost                       | What we take from it                                                                   |
| ----------------------------------------- | ---------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------- |
| mem0                                      | 1 LLM call per add, plus embeddings                  | No LLM call; hybrid retrieval   | Facts extracted in the background; conflicts handled by time order rather than deletes |
| Letta / MemGPT                            | Agent turns, or a background "sleep-time" agent      | A fixed "core" block every turn | A small always-present core, rewritten in the background, not by the agent answering   |
| Zep / Graphiti                            | Several LLM calls per episode, plus a graph database | Cheap                           | Invalidate, never delete; two timelines (when it was true, when it was recorded)       |
| Karpathy's LLM wiki                       | Expensive per ingest                                 | Cheap: index, then pages        | Index-first Markdown, a log, lint passes                                               |
| Anthropic memory tool and context editing | Only the files touched                               | Only the files read             | Files plus an index; old tool output cleared                                           |
| Cognee, A-MEM                             | Heavy (graph and links, ~3 calls per write)          | Medium                          | Too heavy here                                                                         |

**Prompt caching** (Anthropic):
- A 5-minute cache write costs 1.25× input, and a cache read 0.1× (0.05× on the 5.5 models).
- A stable prefix pays for itself after a single reuse.
- Rule: put stable memory first, in a byte-identical prefix, and change it between runs, not
  during one.
- On a subscription the saving shows up as more work before hitting limits, not as dollars.

**Search engines:**
- SQLite FTS5 (BM25) is free, needs no model and is excellent for names and identifiers. It is
  weak on paraphrase.
- sqlite-vec adds exact k-nearest-neighbour search, fine up to tens of thousands of rows. It can
  be fused with FTS5 by reciprocal rank fusion.
- Node 24's built-in `node:sqlite` (SQLite 3.53) includes FTS5. The official sqlite-wasm build
  does too.

### 3.5 What we chose, and why

**"Small brief, keyed recall, search on demand", running on members' devices.**
- **A room brief** of about 1.5k tokens, kept current by the scribe and placed first in every
  prompt. Like Letta's core block, it is cheap because of caching.
- **Memory items** carry keys, trust, supersession and usage counters, as in his father's
  software.
- **Keyed recall per run** pulls only the items whose keys appear in the trigger, plus the top
  FTS hits, under a hard budget, as in his father's software.
- **`memory_search`** returns results in buckets per source, as Meko does.
- **Plain FTS5 first;** vectors only if evals show wording misses.
- **The scribe stays the extractor.** It is mem0-like but batched (one call per 15 messages, not
  one per message) and runs on members' own subscriptions.
- **A tidy-up pass** runs as a background job on the scribe's lease holder, like Letta's
  sleep-time agent or the vault's lint: it merges duplicates, retires stale items, rewrites the
  brief and sends contradictions to a person.
- **Private → shared promotion** happens only with a person's yes, as in Meko.

## 4. Architecture

### 4.1 The parts

```mermaid
flowchart LR
  subgraph A["Atharv's devices"]
    AB["Browser<br/>(UI + local replica<br/>sqlite-wasm in OPFS)"]
    AR["Runner on laptop<br/>(local replica, node:sqlite,<br/>scribe worker, agents)"]
    AC["Claude Code / Codex<br/>logins"]
    AR --- AC
  end
  subgraph F["Friend's devices"]
    FB["Browser<br/>(UI + local replica)"]
    FR["Runner<br/>(local replica, agents)"]
  end
  subgraph S["Server (hub): relay + sync authority"]
    Q["Delivery queues<br/>(encrypted, temporary)"]
    M["Memory log + snapshots<br/>(encrypted, durable)"]
    K["Key envelopes<br/>(sealed per device)"]
    MD["Metadata: accounts, devices,<br/>rooms, members, thread tree,<br/>agents + call rules, runs, leases"]
  end
  AB <-- "WebSocket, ciphertext" --> S
  AR <-- "WebSocket, ciphertext" --> S
  FB <-- "WebSocket, ciphertext" --> S
  FR <-- "WebSocket, ciphertext" --> S
```

- **Device:** a browser profile, or a runner (the background program on a computer). Each device
  has its own key pair and its own local database.
- **Local room engine:** the code that used to be the hub's room logic (messages, ledger, docs,
  plans, subchats, prompt building, the scribe). It now runs **on every device**, over that
  device's own SQLite database. Towards the UI it speaks the same messages the UI already knew
  (`ClientToHub` / `HubToClient`), so the screens barely change. Towards the server it speaks the
  sync protocol (§7).
- **Hub:** the relay and authority. It decides on metadata (membership, call rules, caps, leases,
  compare-and-set revisions) and stores ciphertext. It cannot read content.

### 4.2 Who holds what

| Data                                                                                                                                                                              | On each authorized device                            | On the server                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Chat messages (bodies, cards)                                                                                                                                                     | Permanently, plaintext, in local SQLite              | Ciphertext, only until every member device has it **and** the scribe has processed it; at most 30 days |
| Room memory: brief, decisions, facts, tasks, questions, risks, promises, summaries, docs, plans, comments                                                                         | Replica plus FTS index                               | Ciphertext log, snapshots and versions, permanently                                                    |
| Subchat (private) and DM memory                                                                                                                                                   | Only on devices of people allowed to see that thread | Ciphertext under that thread's own key                                                                 |
| Owner memory and per-agent private memory                                                                                                                                         | Only the owner's runner                              | Never                                                                                                  |
| Agent instructions and workspace paths                                                                                                                                            | Only the owner's runner                              | Never                                                                                                  |
| Room names, thread titles, doc titles                                                                                                                                             | Plaintext locally                                    | Ciphertext                                                                                             |
| Accounts, devices (public keys), room membership, thread tree, agents (name, template, model, call rules), mention routing tags, run statuses and token counts, leases, revisions | Copy                                                 | Plaintext                                                                                              |

### 4.3 Scopes and keys

| Scope                                                                                       | Who can read                                                               | Key                       |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------- |
| Room                                                                                        | Room members' devices                                                      | Room key, one per epoch   |
| Private subchat or DM                                                                       | Devices of the people allowed by `canSeeThread` (owner, the agent's owner) | Thread key, one per epoch |
| Owner channel (approvals, the run inspector, syncing your own history between your devices) | That person's devices                                                      | Personal key              |
| Agent private memory                                                                        | That agent's runner only                                                   | Never leaves the runner   |

## 5. Flows

### 5.1 Chat delivery and synchronization

```mermaid
sequenceDiagram
  participant S as Sender device
  participant H as Hub
  participant R as Recipient devices
  participant W as Scribe worker
  S->>S: write message to local DB (pending)
  S->>S: encrypt with room/thread key, sign
  S->>H: event.submit {eventId, threadId, epoch, routing{mentions}, ct, sig}
  H->>H: check membership + epoch, dedupe eventId
  H->>H: assign room seq, store ciphertext
  H-->>S: event.result {seq}
  S->>S: mark message sent (seq)
  H-->>R: event.new (online devices)
  R->>R: verify sig, decrypt, apply to local DB, update FTS
  R->>H: event.ack {upto seq}
  Note over R,H: offline devices fetch everything after their cursor when they reconnect
  W->>H: lease.commit {ops, checkpoint seq}
  H->>H: payload deletable when min(member acks) ≥ seq AND checkpoint ≥ seq (or 30 days)
  H->>H: prune: drop ciphertext, keep the seq row as a tombstone
```

- **Ordering:** the hub gives every accepted event a per-room sequence number. Every device applies
  events in that order, so all replicas end up identical.
- **Idempotency:** `eventId` is a client-made ULID. Submitting it again returns the same `seq`.
- **Acknowledgements are cursors.** A device acks "I have everything up to seq N" for each room,
  which is cheaper than a row per message per device.
- **Retention:**
  - Message ciphertext is deleted once every current member device has acked it **and** the
    scribe checkpoint has passed it, or the scribe is off.
  - A device silent for 30 days stops holding the queue back. When it returns it gets a `gap`
    marker, and fills in from memory and from the owner's other devices.
- **Live agent text** goes as encrypted `stream.frame` messages and is never stored.

### 5.2 Shared memory synchronization

```mermaid
sequenceDiagram
  participant D as Device (person, runner or scribe)
  participant H as Hub
  participant O as Other member devices
  D->>D: build op: {opId, itemId, baseRev, kind, scope} + encrypted body
  D->>H: event.submit (kind=mem)
  alt baseRev == current rev
    H->>H: rev := rev+1, assign seq, store
    H-->>D: accepted {seq, rev}
    H-->>O: event.new
    O->>O: decrypt, apply, reindex
  else stale baseRev
    H-->>D: conflict {itemId, currentRev}
    D->>D: rebase: re-read item at currentRev, merge
    alt merge clean (different fields, or same value)
      D->>H: resubmit with new baseRev
    else real conflict (same field, different values)
      D->>H: submit a "conflict" question item for a person
    end
  end
```

- **Ops, not overwrites.** A memory change is an op on one item:
  - `create`;
  - `patch` (some fields);
  - `status` (accept, reject, done, reopen);
  - `supersede` (a new item replaces an old one, which gets `validUntil`);
  - `version` (a new doc version).

  Old values stay in the log until a snapshot compacts them. Doc versions and decision history are
  kept for good.
- **Compare-and-set without plaintext.** The op header carries `itemId` and `baseRev` in the
  clear, and the hub keeps a revision number per item. That is all it needs to reject stale
  writes.
- **The same op applies identically everywhere.** Each op carries its result (ids, titles,
  statuses), so applying it is a plain write with no hidden logic that could differ between
  devices.

### 5.3 Scribe processing and failover

```mermaid
flowchart TD
  T["Tick on each eligible runner<br/>(room owner first, then members who opted in)"] --> L{"lease.acquire(room)"}
  L -- "granted {token=n, 2 min}" --> C["Read local messages after checkpoint"]
  L -- "held by another device" --> Z["Wait; try again after expiry"]
  C --> E{"≥15 new messages<br/>or 2 min quiet?"}
  E -- no --> R["lease.renew"]
  E -- yes --> P["Run scribe on own Claude login<br/>(haiku, 16k budget)"]
  P --> O["Build ops: summary, notes, resolved questions, brief<br/>opIds = hash(room, fromSeq, toSeq, n)"]
  O --> K{"lease.commit {token n, ops, checkpoint}"}
  K -- "token current" --> A["All ops + checkpoint stored atomically"]
  K -- "token stale (lease lost)" --> X["Discard; the new holder redoes it<br/>(same opIds, so no duplicates)"]
  A --> R
  R --> T
```

- **Lease:** one per room, 2 minutes, renewed while working. Each grant increases a **fencing
  token**. A commit carrying an old token is refused, so a laptop that went to sleep mid-run
  can't write over a newer worker.
- **Checkpoint:** the room seq the scribe has processed up to, stored with the ops in the same
  transaction. A new worker starts from it.
- **Who can work:** the room owner's runner, then any member who turned on "help run the scribe".
  The scribe runs on whichever subscription holds the lease, and that run counts against that
  person's scribe cap.
- **No raw message is pruned before it's processed:** the server keeps ciphertext until the
  checkpoint passes it (§5.1).

### 5.4 New member onboarding

```mermaid
sequenceDiagram
  participant A as Existing member device (online)
  participant H as Hub
  participant N as Newcomer's device
  A->>H: room.addMember {userId}
  H->>H: membership row, joinSeq = current seq
  H-->>A: key.needed {room, epoch, newcomer devices + public keys}
  A->>A: seal current room key to each new device
  A->>H: key.envelopes.put
  N->>H: hello / welcome lists the room
  N->>H: snapshot.get(room)
  H-->>N: latest snapshot {uptoSeq, ct, sig}
  N->>N: decrypt, load memory into local DB
  N->>H: events.fetch(room, after=snapshot.uptoSeq, kinds=mem, plus msgs ≥ joinSeq)
  H-->>N: memory ops since the snapshot (+ messages since joining)
  N->>N: apply, build FTS index
  Note over N: Newcomer sees the brief, decisions, tasks, docs; no raw history from before joining
```

- The newcomer never receives message events older than their `joinSeq`. The hub enforces this,
  not the device.
- If no member device is online, the newcomer waits for keys. The UI says "Waiting for a member to
  come online to let you in". This is the cost of the server never holding keys.

### 5.5 Removing a member or a device

```mermaid
flowchart LR
  R["Owner removes member<br/>(or a device is revoked)"] --> H["Hub: membership ended,<br/>stops delivering, epoch := e+1 pending"]
  H --> A["A remaining member device<br/>makes new room key K(e+1)"]
  A --> S["Seals K(e+1) to every remaining device"]
  S --> P["Re-encrypts the latest snapshot under K(e+1)"]
  P --> D["Hub activates epoch e+1;<br/>events under epoch e are refused from now on"]
```

The removed person keeps what was already on their devices; that's unavoidable. They can't read
anything new.

## 6. Schemas

### 6.1 Server (hub) database

Plaintext metadata, plus ciphertext blobs. Table names:

| Table                   | Columns (main)                                                                                                                                                                          | Notes                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `users`                 | id, handle, display_name, github_id, is_admin, created_at                                                                                                                               |                                                                         |
| `sessions`, `invites`   | as before                                                                                                                                                                               | Browser sign-in                                                         |
| `devices`               | id, user_id, kind (`browser`/`runner`), name, sign_pub, box_pub, approved_by_device, cert_sig, token_hash (runners), runtimes, created_at, last_seen_at, revoked_at                     | `cert_sig`: the approving device's signature over the new device's keys |
| `pair_codes`            | code_hash, user_id, created_by_device, expires_at, used_at, device_id                                                                                                                   | One use, 15 minutes                                                     |
| `rooms`                 | id, owner_id, settings (limits), epoch, meta_ct, created_at, seq                                                                                                                        | `meta_ct`: the encrypted name                                           |
| `room_members`          | room_id, user_id, role, join_seq, joined_at, removed_at                                                                                                                                 |                                                                         |
| `threads`               | id, room_id, kind, parent_id, owner_id, visibility, status, key_scope, epoch, meta_ct, created_at                                                                                       | `meta_ct`: the encrypted title                                          |
| `thread_members`        | thread_id, member_kind, member_id                                                                                                                                                       |                                                                         |
| `key_envelopes`         | scope (`room:<id>`, `thread:<id>`, `user:<id>`), epoch, device_id, sealed, by_device                                                                                                    | `crypto_box_seal` of the scope key to the device                        |
| `agents`, `room_agents` | as before**without** instructions, skills text or workspace                                                                                                                             | Call rules stay plaintext so the hub can route                          |
| `events`                | room_id, seq, event_id (unique), thread_id, kind (`msg`/`mem`/`meta`), item_id, base_rev, scope, epoch, author_device, routing, ct, sig, created_at, pruned_at                          | The per-room log. `ct` is set to null when pruned                       |
| `item_revs`             | room_id, item_id, rev                                                                                                                                                                   | For compare-and-set                                                     |
| `cursors`               | device_id, room_id, acked_seq                                                                                                                                                           | Delivery state                                                          |
| `snapshots`             | room_id, scope, upto_seq, epoch, ct, sig, author_device, created_at                                                                                                                     | Last 3 kept                                                             |
| `scribe_leases`         | room_id, device_id, token, expires_at, checkpoint_seq                                                                                                                                   |                                                                         |
| `runs`                  | id, agent_id, thread_id, trigger_seq, origin_user_id, purpose, parent_run_id, root_run_id, depth, delegation_id, chain_depth, status, device_id, usage, context_fill, error, timestamps | Counts only; no prompt text                                             |
| `approvals`             | id, run_id, agent_id, status, ct (summary, under the owner's key), timestamps                                                                                                           |                                                                         |
| `delegations`           | as before minus `brief`/`findings` (now events in the task thread)                                                                                                                      |                                                                         |

### 6.2 Local database (every device)

The room engine's tables mirror the old hub schema, so the old logic ports over:
- `users`, `rooms` (with name), `room_members`, `agents`, `room_agents`, `threads` (with title),
  `thread_members`.
- `messages` (+ `event_id`, `sent` state).
- `ledger_entries` (+ `rev`, `keys`, `source`, `confidence`, `supersedes`, `valid_until`,
  `use_count`, `last_used_at`).
- `summaries`, `docs`, `doc_versions`, `doc_comments`, `delegations`, `runs`, `approvals` (views
  of what the hub reported).

Plus the sync tables:

| Table                                    | Columns                                                                            |
| ---------------------------------------- | ---------------------------------------------------------------------------------- |
| `sync_rooms`                             | room_id, applied_seq, acked_seq, epoch                                             |
| `outbox`                                 | event_id, room_id, payload, state (`pending`/`sent`/`conflict`), tries, created_at |
| `keys`                                   | scope, epoch, key (scope keys, stored on the device)                               |
| `self`                                   | device id, private keys (runner: file mode 0600; browser: IndexedDB)               |
| `fts_messages`, `fts_memory`, `fts_docs` | FTS5 external-content indexes kept current by triggers                             |
| `search_log`                             | query, best score, buckets, at (for the self-check)                                |

The runner adds `agent_memory` (the agent's private notes, which used to be Markdown files and
still mirror to them) and `agent_secrets` (instructions, workspace path), local only.

## 7. WebSocket sync protocol (v2)

One socket per device: `/ws/device`.
- **Browsers** authenticate with their session cookie plus a device signature over a server nonce.
- **Runners** authenticate with their device token plus the same signature.

**Device → hub**

| Message                                                                                                                             | Purpose                                                |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `hello {deviceId, sig(nonce), cursors{roomId: seq}}`                                                                                | Resume                                                 |
| `event.submit {roomId, events[], lease?{token}, checkpoint?}`                                                                       | Messages and memory ops, optionally as a scribe commit |
| `event.ack {roomId, seq}`                                                                                                           | Delivery cursor                                        |
| `events.fetch {roomId, afterSeq, limit}`                                                                                            | Catch up                                               |
| `snapshot.put {roomId, scope, uptoSeq, epoch, ct, sig}` / `snapshot.get {roomId}`                                                   |                                                        |
| `key.envelopes.put {scope, epoch, envelopes[]}` / `key.rotate {scope}`                                                              |                                                        |
| `meta.*` (`room.create`, `room.addMember`, `room.removeMember`, `room.addAgent`, `thread.create`, `agent.create`/`update`/`retire`) | Metadata changes the hub decides on                    |
| `lease.acquire` / `lease.renew {roomId}`                                                                                            | Scribe                                                 |
| `run.update {runId, status, usage, contextFill}` / `stream.frame {runId, ct}` / `approval.request {runId, ct}` / `approval.decide`  | Runs                                                   |
| `delegation.request {…metadata, briefEventId}`                                                                                      | Consult or assign                                      |
| `device.approve {pairCode, deviceId, certSig, envelopes[]}`                                                                         | Linking a new device                                   |

**Hub → device**

| Message                                                                                              | Purpose                            |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `welcome {me, devices, rooms, members, threads, agents, envelopes, snapshots}`                       | Start state                        |
| `event.result {accepted[], conflicts[]}` / `event.new {roomId, event}` / `events {…, hasMore, gap?}` |                                    |
| `meta.changed {…}`                                                                                   | Membership, threads, agents        |
| `key.needed {scope, epoch, devices[]}`                                                               | Please seal keys for these devices |
| `run.request {run, agent, triggerSeq}`                                                               | To the agent owner's runner        |
| `run.upsert`, `presence`, `stream.frame`, `approval.*`                                               |                                    |
| `lease.granted` / `lease.lost`                                                                       |                                    |

## 8. Snapshots and incremental updates

- **Who writes them:** the scribe's lease holder, every 200 memory events or once a day, whichever
  comes first.
- **What a snapshot holds:** the materialized room memory (items, summaries, docs with every
  version, comments, the brief), but **no messages**.
- **Format:** JSON, compressed, encrypted with the room key of the current epoch, signed by the
  device that wrote it. Private-thread memory gets its own snapshot under its thread key.
- **Applying one:** a device replaces its memory tables from the snapshot, then applies memory
  events after `uptoSeq`. It then checks the result against its own state when it already had
  one: if the two differ, it keeps its own copy and reports a mismatch.
- **Compaction:** once two later snapshots exist, the hub may drop memory ciphertext before the
  older snapshot's `uptoSeq`. Doc versions and decisions survive, because snapshots hold them.

## 9. Encryption and access control

- **Library:** libsodium (`libsodium-wrappers`, which works in Node and in browsers).
- **Device keys:** X25519 for sealing and Ed25519 for signing, generated on the device.
- **Content:** XChaCha20-Poly1305 with the scope key. The additional authenticated data is the
  plaintext header (room, thread, event id, epoch, kind, item id, base rev), so the server can't
  move a ciphertext to another thread or item.
- **Signatures:** every event is signed by its device over the header and the ciphertext. Devices
  check the signature against the author device's public key **and** that the device belongs to
  the author it claims.
- **Device list trust:**
  - A person's first device is self-signed at sign-up.
  - Every later device must be approved by an existing device of that person: the pair code shown
    in the browser, a signature over the new keys, and the room keys sealed to it.
  - Devices check the chain, so a device the hub added on its own is never trusted. Showing a short
    "safety code" per person is left for later.
- **Access control:** the hub delivers events, envelopes and snapshots only to devices of current
  members who can see that scope. Devices enforce the same rules again when they apply events, and
  drop anything outside them.
- **Epoch keys, not MLS.** MLS (RFC 9420) gives tree-based efficient rekeying and post-compromise
  security, but it is complex and has no mature TypeScript library. Epoch keys rekey in O(n) seals
  on removal, which is fine for rooms of up to about 50 people.

## 10. Offline, conflicts and recovery

| Situation                           | What happens                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Device offline, comes back          | Sends `hello` with its cursors and fetches everything after them. Its outbox resends pending events (same ids, so no duplicates)                                                          |
| Offline longer than retention       | Gets a `gap` marker for the missing message range, fills memory from snapshot and log, and can pull its own owner's history from another of their devices                                 |
| Two people edit the same item       | The first commit wins. The second gets a conflict, rebases, and either merges cleanly or files a "conflict" question for a person                                                         |
| Two scribe workers                  | Only the lease holder can commit; a stale token is refused; the same op ids prevent duplicates                                                                                            |
| Browser storage wiped               | The device keeps its identity only if its keys survived. Otherwise it is a new device: it needs approval from another device, then gets memory again plus history from the owner's runner |
| All of a person's devices lost      | Their raw history is gone (it was never on the server). Shared memory comes back once another member seals the room key to the new device                                                 |
| Snapshot fails to decrypt or verify | Fall back to the previous snapshot plus a longer log                                                                                                                                      |
| Hub restarts                        | It's all in SQLite; devices reconnect and resume from their cursors                                                                                                                       |

## 11. Memory features on top

### 11.1 Memory items and trust

The memory kinds are decision, task, fact, question, risk, promise, revision and conflict. Each
item has:
- `keys`: names, `#doc` slugs, file paths and ids it mentions (extracted by code, plus the
  scribe's own `keys`).
- `source` and `confidence`, set by the engine, never the model:

  | Who it came from                                                       | confidence                   |
  | ---------------------------------------------------------------------- | ---------------------------- |
  | `person`                                                               | high                         |
  | `scribe` with a human source message                                   | medium                       |
  | `scribe` with agent sources only, or `agent`                           | low                          |
  | `pasted` (a message that is mostly a quote, a forward or a long paste) | low, and never auto-accepted |

- `supersedes` and `validUntil`: replacing an item keeps the old one, marked.
- `useCount` and `lastUsedAt`, bumped when recall includes the item.

### 11.2 Prompt assembly on the runner

Order matters for caching:
1. **Fixed system part:** the role prompt, room rules, delegation text and the roster. Stable per
   agent and room.
2. **Room brief**, at most about 1.5k tokens: the goal, current plan headings, key decisions, and
   who is doing what. Changes only when the scribe rewrites it.
3. **Subchat brief**, in a subchat: the starting memory, plus a link to the parent's **current**
   brief, not a frozen copy.
4. **Keyed recall:** items whose keys match the trigger message, its `#docs` and @names, then the
   top FTS hits. Hard budget 1.5k; plan and evaluator agents get 3k.
5. **Docs mentioned** with `#name` (cap 10k), plus the plan for planners and evaluators.
6. **Recent messages** (cap 6k).
7. **The trigger.**

Everything else is reached with `memory_search`, which returns buckets: memory, docs and messages,
each with its own best score.

### 11.3 Promotion

An agent's private note can be offered to the room. It shows in the Memory drawer as "offered by
@agent". A person accepts it and it becomes a room item with source `person`, or declines it.
Nothing private crosses over on its own.

### 11.4 Promises and tasks close by events

- A promise has fields for who, what and when.
- It closes when its linked task is done, or when its subchat's report is approved.
- An overdue promise shows in the brief's "waiting on" line. It never quietly expires.

### 11.5 Tidy-up pass

Run by the scribe's lease holder when the room has been quiet for 30 minutes, at most once a day,
on the small model. It:
- merges near-duplicate items (same keys, similar titles) with supersede ops;
- marks facts unused for 30 days as stale. They drop out of recall, but `memory_search` still
  finds them;
- rewrites the room brief;
- files contradictions (two accepted items with the same keys and different claims) as
  `conflict` questions for a person.

### 11.6 Self-check

- Every `memory_search` and every recall is logged locally with its best score.
- `scripts/memory-evals.ts` runs scenarios against the real model:
  - a decision changed later;
  - two promises with different dates;
  - a pasted message trying to plant a fact;
  - "what did we decide about X" after 300 messages;
  - a newcomer asking an agent about the project.
- It records tokens per run before and after (§14).

## 12. Testing and verification

- **Crypto:** round trips, tamper detection on the header and the ciphertext, wrong-key rejection,
  a removed device unable to read after rotation, and the device-chain check.
- **Sync, property-style** (random sequences with a fixed seed): offline and reconnect, duplicate
  and out-of-order delivery, concurrent ops on the same item, and snapshot plus ops equal to a full
  replay.
- **Leases:** an expired worker's commit is refused, and a second worker continues from the
  checkpoint with no duplicate items.
- **Integration** (hub, two runners, two people):
  - offline catch-up;
  - a newcomer gets memory but no history from before joining;
  - a private subchat is unreadable by a non-member's device;
  - removal rotates keys;
  - payloads are pruned after acks plus the checkpoint.
- **"Server sees no plaintext":** after a scripted session, scan the hub's database files and logs
  for known message and memory strings. The test fails if any are found.
- **The browser smoke test:** two browsers, two runners, an agent reply, a subchat, and scribe
  notes.

## 13. Critical evaluation

**What we gain:**
- Real ownership: the server can be subpoenaed or breached and leak no conversation or memory.
- Offline reading and searching.
- Search and prompt building cost the server nothing.
- Scribe failover.
- Newcomers get the project's knowledge without its noise.

**What it costs, honestly:**
- **Agents answer only while their owner's computer is on.** That was already true; now the scribe
  also needs some eligible member's runner online.
- **Newcomers can't scroll back** through history from before they joined. Intended, but some teams
  will want it. A member could later share a range explicitly, re-encrypted for them.
- **A browser-only person** (no runner) relies on browser storage, which can be evicted. Their own
  runner, if they add one, is the durable copy.
- **Losing every device loses private history.** The server has no copy by design.
- **Metadata is still visible:** who is in which room, when and how much they write, the thread
  tree, and **who @mentions which agent**. We chose a plain routing tag so the hub can queue runs
  and enforce call rules. The alternative, letting every runner decrypt and decide, hides more but
  makes caps and permissions depend on each owner's runner.
- **Device-list trust rests on approval by an existing device.** Without key transparency or
  safety codes, a malicious server could still refuse service or withhold events. It can't read,
  forge or reorder within a signed event.
- **Epoch keys instead of MLS:** simpler, but rekeying is O(n), with no per-message forward
  secrecy inside an epoch.
- **Join latency:** a newcomer waits until a member device is online to seal keys to them.
- **Size of the change:** most of the hub's room logic moves into a shared engine. Every device now
  runs it, so a bug in it can split replicas. That's why ops carry their results and the property
  tests compare replicas.
- **Cost on devices:** every member device stores and indexes the room. That's small for chat
  (megabytes), and keeps prompt building free for the server.

**Kept from before, because it was sound:**
- the scribe and its cadence (15 messages or 2 quiet minutes);
- auto-kept notes with ✕ to take back;
- decisions from agents alone wait for a person;
- the ledger vocabulary shown as chats, subchats, docs, tasks and memory;
- per-section budgets;
- delegation rules (consult and assign, call rules judged against the origin human, no private
  context across owners);
- private agent memory on the owner's machine;
- runs on each person's own Claude/Codex login.

## 14. Measurements

From `pnpm memory-evals` (scripts/memory-evals.ts): a synthetic room with 300 messages and 64 memory entries, in a local database, with no model. Run on 2026-11-17.

| Measure                                                  | Before (every accepted entry, capped at 4k) | After (brief + keyed recall) |
| -------------------------------------------------------- | ------------------------------------------- | ---------------------------- |
| Memory tokens in a reply prompt (median of 3 questions)  | 1,542                                       | 279 (−82%)                   |
| "What price did we pick?" after the decision changed     | both prices, old and new                    | only the new one             |
| "Where is D-652?" (an id mentioned once in 300 messages) | in the list if it fit under the cap         | recalled by its key          |

| Scenario                                                 | Result                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------- |
| A changed decision recalls only the new one              | pass                                                       |
| An open promise shows in the room brief with its date    | pass                                                       |
| An id mentioned once is recalled after 300 messages      | pass                                                       |
| A pasted message never becomes a kept decision by itself | pass (kept as `proposed`, source `pasted`, low confidence) |
| Tidy-up folds duplicates into one                        | pass                                                       |

**Still to measure:** real-model runs (the scribe on Haiku extracting promises and keys) and tokens over a real week of use.

## 15. Decision log

- 2026-11-17: **Local-first.** Chat history lives on devices; the server relays and deletes after
  delivery and processing. Room memory is replicated, with encrypted canonical state on the server.
  Asked for by Atharv: users own their conversations and private memories.
- 2026-11-17: **The server never needs plaintext.** Processing runs on members' runners.
- 2026-11-17: **Mentions travel as a plain routing tag** (agent ids) so the hub can queue runs and
  enforce call rules. Considered: every runner decrypting and deciding on its own (hides more,
  weaker enforcement).
- 2026-11-17: **The room engine is the old hub logic, moved onto devices,** speaking the old
  `ClientToHub`/`HubToClient` messages to the UI, so the UI and its tests carry over.
- 2026-11-17: **Ops carry their results**, so applying them is deterministic. Compare-and-set uses
  a plaintext `itemId` and `baseRev`.
- 2026-11-17: **Epoch keys sealed per device (libsodium), not MLS,** for simplicity at small room
  sizes.
- 2026-11-17: **Runners use Node's built-in `node:sqlite`** (FTS5 included) so installing needs no
  native build. Browsers use the official sqlite-wasm with the OPFS SAH-pool VFS, which is
  synchronous inside a Worker, so the same engine code runs unchanged.
- 2026-11-17: **Plain FTS5 first, no embeddings,** until evals show wording misses (as in his
  father's software).
- 2026-11-17: **Scribe on leases with fencing tokens and atomic checkpoint commits,** so any
  eligible runner can take over.
- 2026-11-17: **Fresh start:** data from the old plaintext hub is not migrated.
- 2026-11-17: **Room messages are numbered in the room's order** (the hub's sequence), not per thread. Agents still cite `[#n]`; the numbers just aren't consecutive within a thread.
- 2026-11-17: **The tidy-up pass is code only** (folds duplicates, retires facts unused for 30 days, flags decisions that share keys but differ). A model-based tidy-up (rewriting the brief) was left out: the brief is built by code from memory, which keeps it free and cacheable.
- 2026-11-17: **Agents offer private notes to shared memory with `memory_offer`;** an offer lands as a proposal from the agent and counts only once a person keeps it.
- 2026-11-17: **System lines the hub must write (someone joined, a call refused, an agent asleep) are plaintext codes with ids** ("notices"), rendered as text on devices. The hub writes no message text.
