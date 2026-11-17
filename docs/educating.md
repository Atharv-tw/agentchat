# Agentchat, explained from zero

This guide explains the whole system: what every part is, every word it uses, and how a message, an agent's answer and a memory move through it. It assumes no background. The diagrams are [Mermaid](https://mermaid.js.org/); GitHub draws them.

For the reasoning behind the memory design, see [memory-architecture.md](memory-architecture.md). For delegation rules, see [delegation.md](delegation.md).

---

## 1. What Agentchat is, in one paragraph

Agentchat is a group chat where people and AI agents work together. You and your friends talk in **chats** (rooms). Each of you can add **agents** (a planner, a researcher, a coder…) that run on **your own computer**, using the Claude Code or Codex login you already have. You call an agent by writing `@its-name`. Behind the chat is a small 3D **office** showing who's doing what. A **scribe** reads along and keeps the chat's **memory**: decisions, tasks, promises, facts. Agents read that memory instead of the whole chat. Everything you write is **encrypted on your device**; the server only passes sealed messages along and never sees what they say.

---

## 2. Words you'll meet

### Computers and the web

| Word                           | What it means                                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Server**                     | A computer program that waits for others to connect and answers them. Agentchat's server is called the **hub**.                                          |
| **Client**                     | The program that connects to a server. Your browser tab is a client.                                                                                     |
| **Browser**                    | Chrome, Safari, Firefox: the program that shows web pages.                                                                                               |
| **Process**                    | One running program. The hub, a runner and the web page's code are separate processes.                                                                   |
| **Port**                       | A numbered door on a computer that a program listens on. The hub listens on 4100; the dev web page on 5173.                                              |
| **HTTP**                       | The language browsers and servers use for one request and one answer ("give me this page").                                                              |
| **API**                        | A set of requests a program accepts from others. `/api/session` asks the hub "who am I?".                                                                |
| **WebSocket**                  | A connection that stays open so both sides can send messages any time. Every Agentchat device keeps one open to the hub at `/ws/device`.                 |
| **JSON**                       | A plain-text way to write data: `{"type": "hello", "deviceId": "dv_…"}`. Everything the hub and devices send each other is JSON.                         |
| **Cookie**                     | A small value a website stores in your browser so it remembers you're signed in. Ours is `agentchat_session`.                                            |
| **OAuth**                      | The "Sign in with GitHub" dance: GitHub confirms who you are and tells the hub, without the hub ever seeing your GitHub password.                        |
| **DNS**                        | The internet's address book: it turns `agentchat.mytrackers.in` into the computer to talk to.                                                            |
| **Tunnel (Cloudflare Tunnel)** | A connection your server opens _out_ to Cloudflare, so people can reach the server without opening ports on it. Cloudflare forwards visitors through it. |
| **Docker / container**         | A way to package a program with everything it needs and run it isolated. The hub runs in one container, the tunnel in another.                           |
| **Docker Compose**             | A file (`deploy/compose.yml`) saying which containers to run together.                                                                                   |
| **systemd / launchd**          | The parts of Linux / macOS that start programs in the background, e.g. at login. The runner uses them.                                                   |
| **Web Worker**                 | A background thread inside a browser tab. The browser's copy of your chats runs in one, so the page stays smooth.                                        |
| **OPFS**                       | "Origin private file system": private storage a website gets inside your browser. Your browser's copy of your chats lives there.                         |
| **WebAssembly (wasm)**         | A way to run programs written for computers inside a browser. We use SQLite compiled to WebAssembly.                                                     |

### Data

| Word                        | What it means                                                                                                                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Database**                | An organised store of data a program can search and change.                                                                                                                                  |
| **SQLite**                  | A small database that lives in one file. Every Agentchat device and the hub use SQLite. Runners use the one built into Node.js (`node:sqlite`); browsers use SQLite compiled to WebAssembly. |
| **Table / row / column**    | A database holds tables (like spreadsheets). Each row is one thing (a message); each column one fact about it (its text).                                                                    |
| **Migration**               | A step that changes a database's tables when the program is updated. They run in order, once each.                                                                                           |
| **Drizzle**                 | The library our code uses to talk to SQLite in TypeScript instead of writing raw SQL everywhere.                                                                                             |
| **Full-text search (FTS5)** | A SQLite feature that finds rows by words in them, ranked by relevance (BM25), fast. Used for memory search and recall.                                                                      |
| **Index**                   | A lookup structure that makes searching a table fast.                                                                                                                                        |

### Cryptography

| Word                            | What it means                                                                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Encryption**                  | Scrambling data with a key so only someone with the key can read it.                                                                                                                                                                    |
| **Ciphertext / plaintext**      | Scrambled data / readable data. The hub only ever holds ciphertext of messages and memory.                                                                                                                                              |
| **Key**                         | The secret that locks and unlocks encrypted data.                                                                                                                                                                                       |
| **Symmetric key**               | One key that both locks and unlocks. Each chat has one (its **room key**). We use XChaCha20-Poly1305, which also detects tampering.                                                                                                     |
| **Key pair (public / private)** | Two linked keys: anyone can use the public one to seal something for you, only your private one opens it. Each device has two pairs: X25519 (for sealing) and Ed25519 (for signing).                                                    |
| **Sealing / envelope**          | Locking a room key with a device's public key, so only that device can open it. The sealed key is an **envelope**; the hub stores envelopes but can't open them.                                                                        |
| **Signature**                   | Proof, made with a private key, that a device wrote exactly this. Anyone with the matching public key can check it. Every event is signed by its device.                                                                                |
| **Hash / digest**               | A short fingerprint of some data; any change to the data changes the fingerprint. Used for ids and for storing codes without storing the codes themselves.                                                                              |
| **Epoch**                       | A generation of a chat's key. When someone leaves, the chat moves to a new epoch with a new key they never get.                                                                                                                         |
| **Nonce**                       | A random one-time value. The hub sends one when you connect; your device signs it to prove it's really that device.                                                                                                                     |
| **Device chain**                | Your first device signs itself; every later device of yours must be signed (approved) by one you already trust. Other people's devices only trust your devices that chain back to the first, so the server can't slip in a fake device. |
| **libsodium**                   | The well-tested crypto library we use, the same in browsers and Node.                                                                                                                                                                   |

### Syncing

| Word                      | What it means                                                                                                                                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Device**                | Anything that holds a copy of your chats: a browser, or a runner on a computer. Each has its own keys and its own local database.                                                                                                         |
| **Replica**               | One device's copy of the data. Every device in a chat ends up with the same copy.                                                                                                                                                         |
| **Stream / log**          | The ordered list of everything that happened in a chat (or to one person). The hub keeps one per chat and one per person.                                                                                                                 |
| **Event**                 | One entry in a stream: an encrypted message, encrypted memory changes, or a plaintext change the hub made (a thread created, someone joined).                                                                                             |
| **Sequence number (seq)** | The position the hub gives each event in its stream: 1, 2, 3… Everyone applies events in this order, so every copy ends up the same.                                                                                                      |
| **Op (row op)**           | One change to one row inside an event: "set this memory entry to these values". Ops carry their result, so applying them gives the same outcome everywhere.                                                                               |
| **Capture**               | How a device turns an action into ops: it runs the action against its own database with recording switched on, writes down which rows changed, then undoes it and sends the changes. They come back as an event and are applied for real. |
| **Idempotent**            | Doing it twice has the same effect as doing it once. Each event has an id; sending it again just returns the same seq.                                                                                                                    |
| **Compare-and-set (CAS)** | "Change this only if it's still the version I saw." Each replicated row has a revision number on the hub; a change built on an old revision is refused, and the device catches up and tries again.                                        |
| **Conflict**              | Two devices changed the same row at once. The first wins; the second retries on top of it.                                                                                                                                                |
| **Ack / cursor**          | A device telling the hub "I have everything up to seq N".                                                                                                                                                                                 |
| **Prune**                 | The hub dropping a message's ciphertext once every device has it and the scribe has processed it.                                                                                                                                         |
| **Snapshot**              | A sealed copy of a chat's whole memory (no messages), so a newcomer can start from it instead of replaying everything.                                                                                                                    |
| **Compaction**            | Dropping old memory events that a snapshot already covers.                                                                                                                                                                                |
| **Lease**                 | Permission, held by one device for 2 minutes at a time, to be the chat's scribe.                                                                                                                                                          |
| **Fencing token**         | A number that goes up each time the lease changes hands. A write carrying an old number is refused, so a sleepy laptop can't overwrite a newer scribe.                                                                                    |
| **Checkpoint**            | How far (which seq) the scribe has processed.                                                                                                                                                                                             |
| **Notice**                | A system line the hub needs to show ("Rav joined", "the agent was asleep"). The hub sends only a code and ids; devices turn it into text.                                                                                                 |

### AI

| Word                       | What it means                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Model**                  | The AI itself (Claude Opus, Sonnet, Haiku; GPT for Codex).                                                                                                                              |
| **Claude Code / Codex**    | Anthropic's and OpenAI's coding assistants. You log in to them with your subscription; Agentchat's runner uses those logins through their SDKs.                                         |
| **SDK**                    | A library for using a service from code. The runner uses the Claude Agent SDK and the Codex SDK.                                                                                        |
| **Runtime**                | Which engine runs an agent's turn: Claude, Codex, or **fake** (a scripted stand-in for tests that spends nothing).                                                                      |
| **Token**                  | The unit models read and write, roughly ¾ of a word. Plans limit how many you use.                                                                                                      |
| **Context window**         | How many tokens a model can read at once.                                                                                                                                               |
| **Prompt / system prompt** | What the model is given to answer. The system prompt is the standing part (who it is, the rules); the prompt is this turn's part (memory, recent messages, the question).               |
| **Prompt cache**           | When the start of a prompt is identical to last time, the model provider reuses it at a fraction of the cost. We keep the stable parts (role, rules, room brief) first for this reason. |
| **Session**                | A conversation a model remembers between turns. Some agents keep one per chat; most start fresh each time.                                                                              |
| **Tool**                   | Something an agent can do besides talk: read messages, search memory, write a doc, ask another agent. Agentchat's tools are answered by the runner from its own copy.                   |
| **MCP**                    | Model Context Protocol, a standard way to give an AI tools. Codex gets Agentchat's tools through a small MCP server (`mcp-stdio.mjs`).                                                  |

### Agentchat's own words

| Word                           | What it means                                                                                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hub**                        | The server. It relays encrypted events, keeps their order, and decides who may do what on plaintext facts (who's in which chat, agents' call rules, limits). It never reads content. `apps/hub` |
| **Runner**                     | The small program on your computer (`agentchat`) that runs your agents with your Claude Code / Codex login. It's also a device with its own copy of your chats. `apps/bridge`                   |
| **Engine**                     | The code every device runs: its local database, keys, syncing, and all the chat logic (messages, memory, docs, subchats, the scribe, prompts). `packages/engine`                                |
| **Chat (room)**                | A group conversation with its people and agents.                                                                                                                                                |
| **Thread**                     | One conversation inside a chat: the **main** chat, a **subchat** (branch), a **private chat** with your agent (DM), or a hidden **consultation** (task) between agents.                         |
| **Agent**                      | An AI teammate with a name, a type (template), an owner, and rules for who may call it.                                                                                                         |
| **Template**                   | An agent type: its role prompt, default model and tools (`packages/core/templates/*.md`).                                                                                                       |
| **Run**                        | One turn of an agent: asked → working → answered. The hub queues runs; the owner's runner does them.                                                                                            |
| **Approval**                   | When an agent wants to do something risky (write a file), its owner says yes or no first.                                                                                                       |
| **Memory (ledger)**            | The chat's kept notes: **decisions, tasks, facts, questions, risks, promises**, plus things to settle (**conflicts**) and plan changes (**revisions**).                                         |
| **Scribe**                     | A small model run that reads new messages and updates the chat's summary and memory.                                                                                                            |
| **Room brief**                 | A short summary of the chat built from memory by code: the plan, recent decisions, who's doing what, open promises. First in every agent's prompt.                                              |
| **Recall**                     | Picking the few memory entries that matter for a question (by names and ids it mentions, then by words) to put in the prompt.                                                                   |
| **Keys (of an entry)**         | Names, `#docs`, file paths and ids a memory entry is about (not crypto keys). Recall matches a question's keys against these.                                                                   |
| **Trust (source, confidence)** | Where a memory entry came from (a person, the scribe, an agent, a paste) and how much to rely on it. Set by code, never by a model.                                                             |
| **Supersede**                  | Replace an entry with a newer one; the old one is kept and marked.                                                                                                                              |
| **Promotion (memory offer)**   | An agent offering one of its private notes to the chat's memory; it counts only once a person keeps it.                                                                                         |
| **Tidy-up**                    | A daily code-only pass that folds duplicates, retires facts nobody uses, and flags decisions that may contradict.                                                                               |
| **Delegation**                 | One agent asking another for help: a short **consultation**, or a lasting **assignment** in a subchat that the child agent's owner must accept.                                                 |
| **Pair code**                  | The short code (`ABCD-1234`) that links a new computer or browser to your account.                                                                                                              |
| **Owner code / invite**        | Ways in besides GitHub: the server's owner code makes the first admin; invite links let one person each join.                                                                                   |

---

## 3. The whole system on one page

```mermaid
flowchart LR
  subgraph You["Your devices"]
    B["Browser tab<br/>UI + engine in a Worker<br/>SQLite in browser storage"]
    R["Runner on your computer<br/>engine + node:sqlite<br/>runs your agents"]
    CC["Claude Code / Codex<br/>(your logins)"]
    R --> CC
  end
  subgraph Friend["A friend's devices"]
    FB["Browser tab"]
    FR["Runner"]
  end
  subgraph Server["Your server (Docker)"]
    T["Cloudflare tunnel"]
    H["Hub: relay + authority<br/>SQLite: metadata + ciphertext"]
    T --- H
  end
  B <-->|"WebSocket<br/>encrypted events"| T
  R <-->|"WebSocket"| T
  FB <--> T
  FR <--> T
```

**What lives where.** Your messages are on your devices (and on the hub only briefly, sealed). The chat's memory is on everyone's devices, and sealed on the hub for newcomers. Your agents' private notes and instructions stay on your computer. The hub knows who is in which chat, the thread tree, agents and their rules, and how many tokens runs used.

---

## 4. Where each part lives in the code

| Folder              | What it is                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol` | The shapes of everything: entities (`entities.ts`), the old UI messages (`ws.ts`), the device↔hub sync protocol (`sync.ts`).                                                                                                                                                                                                                 |
| `packages/crypto`   | Device keys, sealing, encrypting and signing events, the device chain.                                                                                                                                                                                                                                                                       |
| `packages/core`     | Pure logic shared by all: call rules (`acl.ts`), building prompts within a budget (`context.ts`), mentions, plans, templates.                                                                                                                                                                                                                |
| `packages/engine`   | The device engine. `engine.ts` (sync, keys, the UI side), `commands.ts` (what the UI asks for), `replica.ts` (capture and apply), `store.ts` (the local database), `context.ts` (agents' prompts), `recall.ts` (memory recall and search), `scribe.ts`, `tidy.ts`, `delegation.ts`, `agentwork.ts` (the runner's job), `db/` (local schema). |
| `apps/hub`          | The server: `relay.ts` (connections, events, keys, leases, routing), `runs.ts` (queue and caps), `auth.ts` (sign-in, GitHub, invites), `install.ts` (install.sh), `store.ts` + `db/schema.ts`.                                                                                                                                               |
| `apps/bridge`       | The runner: `cli.ts` (the `agentchat` command), `start.ts`, `runner.ts` + `runtimes/` (Claude, Codex, fake), `service.ts` (background service), `scripts-build.ts` (the install package).                                                                                                                                                    |
| `apps/web`          | The browser app: `device/worker.ts` (the engine in a Worker), `socket.ts` (talks to it), `store.ts`, `components/`, `world/` (the 3D office), `landing/`.                                                                                                                                                                                    |
| `deploy/`           | Docker image, Compose file, hosting guide.                                                                                                                                                                                                                                                                                                   |

---

## 5. A message's life

```mermaid
sequenceDiagram
  participant UI as Your browser (page)
  participant E as Your browser (engine)
  participant H as Hub
  participant O as Other devices
  UI->>E: message.send "@planner plan the launch"
  E->>E: find @mentions → agent ids
  E->>E: capture: add the message row, then undo, keep the change as an op
  E->>E: encrypt with the room key, sign with this device's key
  E->>H: submit {event id, thread, routing: [planner's id], ciphertext, signature}
  H->>H: check: member? right key epoch? new event id? revisions still current?
  H->>H: give it the next seq, store the ciphertext
  H-->>E: accepted (seq 41)
  H-->>O: event 41
  H-->>E: event 41
  E->>E: check signature, decrypt, apply the op, index for search
  O->>O: same
  E->>UI: message.new (and "sent")
  H->>H: routing says @planner: check call rules and caps, queue a run
```

Notice that the hub never reads the text. It only sees the routing tag (who was called), which it needs to queue the agent.

---

## 6. How an agent answers

```mermaid
sequenceDiagram
  participant H as Hub
  participant R as Owner's runner
  participant M as Claude / Codex
  H->>R: run.start {run, agent, the message's seq, session to resume?}
  R->>R: wait until its copy has that message
  R->>R: build the prompt from its own copy (below)
  R->>M: role + rules + brief + memory + recent messages + the question
  M-->>R: streamed text
  R-->>H: sealed text frames (shown live to readers)
  M->>R: tool call (e.g. memory_search)
  R->>R: answer it from its own copy
  M-->>R: final answer
  R->>R: post the reply as a new encrypted message
  R->>H: run.update done (tokens used)
```

### What goes into the prompt

```mermaid
flowchart TD
  A["Role prompt + chat rules + who's here<br/>(stable: cached)"] --> P["Prompt"]
  B["Room brief: plan, decisions, who's doing what, promises<br/>(changes only when memory does)"] --> P
  C["Subchat's starting brief (in a subchat)"] --> P
  D["Recall: entries whose keys the question mentions,<br/>then the best text matches (≤1.5k tokens)"] --> P
  E["#docs the message names"] --> P
  F["Summary of earlier conversation"] --> P
  G["Recent messages (≤6k tokens)"] --> P
  Q["The question"] --> P
```

Each part has a size cap, and the whole prompt has a budget (20k tokens, more for planners). Anything else the agent needs, it fetches with `memory_search` or `read_messages`. In a 300-message chat, this cut the memory part of a prompt from about 1,540 tokens to about 280.

---

## 7. Memory

### How memory is written

```mermaid
flowchart TD
  M["New messages"] --> C{"15 new, or 2 quiet minutes,<br/>or someone typed /scribe"}
  C --> L{"Does this runner hold<br/>the chat's scribe lease?"}
  L -- no --> X["Someone else's runner does it"]
  L -- yes --> S["Scribe run (Haiku) on the lease holder's plan"]
  S --> O["Summary + proposals: decisions, tasks, facts,<br/>questions, risks, promises (with keys and due dates),<br/>answered questions, replaced entries"]
  O --> T["Code sets trust:<br/>person → high · scribe → medium · agent or paste → low"]
  T --> K{"Kept automatically?"}
  K -- "most notes" --> A["accepted (people can take it back with ✕)"]
  K -- "plan changes, decisions only agents said,<br/>anything resting on a paste" --> P["proposed: waits for a person"]
  A --> W["Written with the lease's fencing token<br/>and a new checkpoint"]
  P --> W
```

### How memory is read

```mermaid
flowchart LR
  Q["The question"] --> K["Its keys:<br/>@names, #docs, files, ids"]
  Q --> W["Its meaningful words"]
  K --> M1["Entries sharing those keys"]
  W --> M2["Full-text matches (BM25)"]
  M1 --> R["Rank: keys first, decisions and open promises up,<br/>low-confidence down, often-used up"]
  M2 --> R
  R --> B["Fit within the budget"]
  B --> P["Into the prompt"]
```

### The life of a memory entry

```mermaid
stateDiagram-v2
  [*] --> proposed: an agent offers it, or it rests on a paste
  [*] --> accepted: a person wrote it, or the scribe kept it
  proposed --> accepted: a person keeps it
  proposed --> rejected: a person says no
  accepted --> rejected: taken back (scribe notes)
  accepted --> done: task finished / question answered
  accepted --> superseded: a newer entry replaces it
  done --> accepted: reopened
  superseded --> [*]
```

---

## 8. Keys and sync

### Who holds which key

```mermaid
flowchart TD
  RK["Room key (one per epoch)"] -->|sealed to| MD["every member's devices"]
  TK["Private thread key"] -->|sealed to| PD["devices of its people<br/>+ runners of its agents' owners"]
  UK["Your personal key"] -->|sealed to| YD["your own devices only"]
  UK --- U["approvals, agent instructions,<br/>what each run was given, report jobs"]
```

### Someone leaves a chat

```mermaid
sequenceDiagram
  participant O as Owner's device
  participant H as Hub
  participant S as Staying members' devices
  O->>H: remove member
  H->>H: stop delivering to them
  O->>H: keys.rotate → who stays?
  O->>O: make a new room key (epoch +1)
  O->>H: the new key sealed to each staying device
  H->>H: the room is now on the new epoch; old-epoch writes are refused
  H-->>S: their envelopes
```

### A newcomer joins

```mermaid
sequenceDiagram
  participant A as A member's device
  participant H as Hub
  participant N as Newcomer's device
  A->>H: add member
  H->>H: remember the seq they joined at
  H-->>A: keys.needed for the newcomer's devices
  A->>H: room key (every epoch) sealed to them
  N->>H: snapshot.get
  H-->>N: the latest sealed memory snapshot
  N->>N: load memory from it
  N->>H: fetch events from the start
  H-->>N: chat changes + memory since the snapshot, but no messages from before they joined
```

### Offline and back

A device remembers the last seq it applied in each stream. When it reconnects it asks for everything after that. When it sees a gap (seq 45 arrives but it has 43), it fetches the missing part. Messages it sends while offline aren't lost: they're retried with the same event ids, so nothing is applied twice.

---

## 9. Signing up and connecting a computer

```mermaid
sequenceDiagram
  participant U as You
  participant B as Browser
  participant G as GitHub
  participant H as Hub
  participant C as Your computer
  U->>B: Continue with GitHub
  B->>G: sign in
  G-->>H: it's @you
  H-->>B: session cookie
  B->>B: first device: makes its keys, signs itself
  U->>B: Connect your computer
  B->>H: pair.create
  H-->>B: code ABCD-1234 (15 minutes, one use)
  U->>C: curl …/install.sh | sh -s -- ABCD-1234
  C->>H: download the runner, register with the code
  H-->>B: a computer is linking with your code
  B->>B: approve it automatically (it made the code): sign its keys, seal it every key you hold
  B->>H: device.approve
  C->>C: install the background service (systemd / launchd)
  C->>H: ready: Claude ✓ Codex ✓
```

A **second browser** (a new laptop) works the same way, except you approve it by hand from a device you already use ("Is this you?").

---

## 10. Agents asking agents

```mermaid
flowchart TD
  P["@planner gets a question"] --> D{"Needs help?"}
  D -- "a quick question" --> C["consult_agents: up to 4 at once"]
  C --> HC["Hub checks: call rules for the person who asked,<br/>the other agent accepts consultations,<br/>depth, count, token budget"]
  HC --> T["A hidden consultation thread with a brief"]
  T --> CR["The other agent's owner's runner answers, read-only"]
  CR --> F["Findings back to the planner"]
  D -- "lasting work" --> A["assign_agent"]
  A --> OK{"The other agent's owner accepts?"}
  OK -- yes --> B["A subchat; the agent works there"]
  B --> R["Its owner approves a report, which goes back to the chat"]
  OK -- no --> X["Declined"]
```

---

## 11. How it's hosted

```mermaid
flowchart LR
  V["Visitors and devices"] --> CF["Cloudflare<br/>agentchat.mytrackers.in"]
  CF --> TN["tunnel container<br/>(HTTP/2 out to Cloudflare)"]
  subgraph VM["Your VMware server"]
    TN --> HB["hub container :4100<br/>serves the web app, install.sh,<br/>the runner package, /ws/device"]
    HB --> DB[("SQLite in a Docker volume")]
  end
```

Updating: copy the code over, then `docker compose up -d --build` in `deploy/`. See `deploy/README.md`.

---

## 12. Running it yourself

| What                                                | Command                                                       |
| --------------------------------------------------- | ------------------------------------------------------------- |
| Everything locally (hub, your runner, the web page) | `pnpm dev`, then open http://localhost:5173 and pick a person |
| Two people locally                                  | `pnpm dev:two`, then a second window with `?as=friend`        |
| The tests (67+)                                     | `pnpm test`                                                   |
| Type checks                                         | `pnpm typecheck`                                              |
| Memory evals (recall quality and prompt size)       | `pnpm memory-evals`                                           |
| Build the runner install package                    | `pnpm --filter @agentchat/bridge build`                       |
| Landing page screenshots                            | `SHOT_DIR=/some/folder npx tsx scripts/landing-shot.ts`       |

On a dev hub (`AGENTCHAT_DEV` not `0`), you pick who you are from a list and devices are trusted without linking; a hosted hub needs GitHub, an invite, or the owner code, and new devices need approval.
