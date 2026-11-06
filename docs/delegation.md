# Delegation: agents that consult and assign other agents

Status: design, built alongside milestones M4–M6. Date: 2026-11-06.

## Goal

When a person writes `@planner plan ABC`, the planner can:
1. work out which specialists it needs,
2. find the agents in the room it is allowed to use (any owner's, if their owners allow it),
3. send them independent questions in parallel (research, architecture, evaluation),
4. collect and combine the answers,
5. write a structured plan that people approve.

Afterwards, work can be handed to agents as lasting assignments that run in branches and report
back.

## Two kinds of delegation

|                    | Consultation                                                                     | Assignment (execution)                                                    |
| ------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| What it is         | A short question that comes back with findings                                   | A lasting piece of work                                                   |
| Where it runs      | A hidden `task` thread under the asker's thread                                  | A branch under the asker's thread                                         |
| Session            | Stateless: one fresh run                                                         | Kept and resumed per (agent, branch), with handoff at 70%                 |
| Who must agree     | Nobody, if the target's settings allow consults                                  | The target agent's owner, every time (Accept / Decline)                   |
| Tools in the child | At most `read`, never delegation tools (a leaf)                                  | The child's own policy, with owner approvals; may consult, may not assign |
| Result             | Structured findings returned to the waiting parent run, and a card in the thread | A report card in the parent thread; tasks and ledger updated              |
| Lifetime           | Minutes, with a hard deadline                                                    | Until reported or cancelled                                               |

## Words

- **Origin human (H0):** the person whose message started the tree. Every run in a tree carries `originUserId = H0`.
- **Tree:** all runs started, directly or not, by one root run. Runs carry `rootRunId`, `parentRunId`, `depth`.
- **Parent (P) and child (C):** the asking agent and the agent asked. Their owners are `O_P` and `O_C`.

## Rules that make it safe

### Who may delegate to whom

A delegation from P to C is allowed only if **all** of these hold:
1. P's template has the delegation tools (planner, evaluator), and P's owner left delegation on.
2. C is an active agent in the same room, and C ≠ P and C is not already in P's chain of ancestors (no A→B→A).
3. **C's call rule allows H0**, judged exactly as if H0 had mentioned C. A friend can never reach an owner-only agent by asking someone else's agent to call it.
4. C accepts that kind: `acceptsAgentCalls` for consultations, `acceptsAssignments` for assignments. Both are off by default and only C's owner can turn them on.
5. **Never from private places across owners:** if P runs in a DM or a private branch, it may delegate only to agents with the same owner. Private context cannot reach someone else's agent this way.
6. The tree's limits are not exceeded (depth, children, concurrency, tokens, time; see below).

### What the child gets to know

- The child **never** receives the parent's thread, ledger, summaries or private memory.
- It gets its role prompt, a header the hub writes ("You are being consulted by @planner, Atharv's agent, on behalf of Atharv in room HQ"), the **brief** P wrote (capped at 4k tokens), and any **shared items** P asked for by name: `plan`, `decisions`, `open_questions`.
- Shared items are resolved **by the hub**, and only from material C's owner can already read: the main thread's accepted ledger entries and the current plan. Nothing from DMs or private branches.
- The brief is shown in the delegation card in the parent thread. Everyone who can read that thread, including both owners, sees exactly what was passed on.
- The child's findings come back the same way, as a visible card. C's owner can see what their agent disclosed.

### What the child may do

- **Consultation:** effective policy = `min(C.policy, read)`, and the guest ceiling applies if `O_C ≠ H0`. It cannot write, cannot run commands and has no delegation tools.
- **Assignment:** once `O_C` accepts, the child gets `C.policy`. Risky tools still wait for `O_C`'s approval. It may consult (depth permitting), but it cannot create more assignments. Only people and accepted plans create assignments.

### How bridges stay separate

- Agents never talk to each other directly. Every delegation is a tool call to the **hub**, which checks it, records it, and starts the child run on **the child owner's bridge** with `run.start`, like any other run.
- A bridge only ever runs its own owner's agents. The hub checks that every `run.*` and `tool.call` from a bridge is about a run of that bridge's owner (`RunManager.owned`).
- Private memory never leaves its bridge. Memory tools are answered locally per agent, and the hub never stores memory.

## Limits (so nothing runs away)

| Limit                                            | Default                                                       | Where it is set |
| ------------------------------------------------ | ------------------------------------------------------------- | --------------- |
| Depth below the root run                         | 2                                                             | room settings   |
| Children per tree                                | 8                                                             | room settings   |
| Children running at once per parent              | 4                                                             | room settings   |
| Token budget per tree (input + output, all runs) | 400k                                                          | room settings   |
| Consultation deadline                            | 5 min each, 8 min for a whole `consult_agents` call           | hub             |
| Waiting for an asleep or busy agent              | none: asleep fails at once; busy waits at most 2 min to start | hub             |
| Runs per agent per day                           | `dailyRunCap` (existing)                                      | agent settings  |
| Guest runs per agent per day (origin ≠ owner)    | `guestRunCap` (existing)                                      | room settings   |
| Report notifications that wake the parent        | at most 1 per assignment, counted in the tree budget          | hub             |

When a limit is hit, the request is refused with a reason the parent can read. The parent goes on
with what it has.

## Hub orchestration

### New data

- `runs`: `parentRunId`, `rootRunId`, `depth`, `delegationId`.
- `delegations`: `id, roomId, rootRunId, parentRunId, parentAgentId, childAgentId, kind, status, depth, originUserId, title, brief, shared, idempotencyKey (unique), childRunId, threadId, result (json), error, usage, createdAt, deadlineAt, decidedBy, endedAt`.
- Status moves only forward, by compare-and-set inside a transaction:
  `pending_acceptance → queued → running → done | failed | expired | cancelled | declined`.
- `threads.kind` gains `task` (a consultation's own thread). It is hidden from tabs, opened from its card, and has the same audience as its parent thread.

### Consultation flow

1. P calls `consult_agents({ requests: [...] })`. One call can ask several agents. They run in parallel.
2. For each request the hub checks the rules and limits, computes `idempotencyKey = hash(parentRunId, childAgentId, normalised task)`, and either reuses an existing delegation with that key or creates a new one, with a `task` thread and a queued child run.
3. Asleep targets fail at once with `unavailable`. Busy ones wait up to 2 minutes to start.
4. The parent run's status becomes `waiting_children`. **Waiting runs do not count toward their bridge's three-run limit**, so a parent and its same-owner children cannot deadlock.
5. When every child has finished, failed or passed its deadline, the hub answers P's tool call once with all results: `[{agent, status, findings, error, tokens}]`. Children past their deadline are aborted.
6. Consult runs use a JSON schema for their answer (`summary`, `findings[]`, `confidence`, `open_questions[]`, `sources[]`). The card shows the summary and expands to the full findings.

### Assignment flow

1. P calls `assign_agent({ agent, title, brief, share, planTaskId })`. The hub checks it, then records a `pending_acceptance` delegation and posts an assignment card. Accept / Decline goes to **O_C only**.
2. P's tool call returns at once with `{ id, status: "awaiting_acceptance" }`. P never blocks on an assignment.
3. On Accept (compare-and-set, so two clicks cannot both win), the hub:
   - creates a branch under the parent thread, owned by `O_C`, visible to the room,
   - stores the brief as the branch's brief doc,
   - adds C, `O_C` and H0 as members,
   - queues C's first run with the brief as its trigger.
4. C works in the branch and keeps its session. People can talk to it there.
5. C calls `report_back(...)`, or `O_C` presses **Report back**. Either way the report goes through the normal branch-report path: `O_C` approves it, then it is posted as a report card in the parent thread, tasks and ledger are updated, and the delegation is `done`.
6. If the assignment asked to `notify` its parent agent, the approved report queues one run of P in the parent thread, counted in the tree budget.

### Plans and accepted plans

- The planner's usual move: `list_agents` → `consult_agents` (researcher, architect or auditor, evaluator) → `plan_write`. The plan's Tasks table names a human owner and, optionally, an agent per task. The plan card links the consultations that informed it.
- **Start branches** on an accepted plan makes:
  - a human branch for each task without an agent,
  - an assignment (`pending_acceptance` for the agent's owner) for each task with one.
- A unique key on `(planTaskId, childAgentId)` for active delegations stops a second click, or a planner calling `assign_agent` for the same task, from creating a duplicate.

### Scribe and ledger

- Consultation and assignment cards are content like any other. The scribe keeps facts it notes from findings (people can take any back), but a decision supported only by agents' messages **waits for a person** to accept it. A finding never becomes a decision on its own.
- An accepted assignment creates a task entry (assignee: C's owner, with C noted). Its approved report updates that task.

### 3D world

- A consulted agent sits at the table beside its asker when the parent thread is the main one, otherwise at its desk. A thin line links child to parent while it runs.
- An agent with an assignment waiting for its owner shows a "!" like an approval does.
- Working on an assignment means its desk, like any branch work.

## Failure handling

| Failure                                                   | What happens                                                                                                                                                |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Child fails or its bridge drops                           | That delegation is `failed`. The parent still gets the other results, plus this error.                                                                      |
| Child passes its deadline                                 | The child run is aborted, the delegation is `expired`, and the parent gets partial results.                                                                 |
| Parent stopped, failed, or its bridge drops while waiting | Its running consultations are cancelled (aborted). Accepted assignments carry on, because they are independent work, and they report to the thread instead. |
| Hub restarts                                              | Running runs and consultations become `failed`. Assignments waiting for acceptance stay waiting, and accepted ones stay accepted and can be resumed.        |
| Same consultation asked twice in one run (model retry)    | The idempotency key returns the existing delegation and its result.                                                                                         |
| Two people accept, or "Start branches" is clicked twice   | Compare-and-set on status, plus a unique active key per plan task: only one wins.                                                                           |
| Late result after the parent is gone                      | Stored on the delegation and shown on its card, delivered to nobody.                                                                                        |
| Owner stops a child                                       | Same as a failure from the parent's side, with reason "stopped by its owner".                                                                               |
| Owner presses **Stop all** on a root run                  | Every live descendant is aborted and every queued one cancelled.                                                                                            |

## Audit

Below, each risk with its mitigation and what is still left.

**Privacy leaks**
- _Parent pastes private material (its owner's private memory, DM content) into a brief._ Hard rule: no cross-owner delegation from DMs or private branches. Briefs are shown in the parent thread, so the parent's owner sees what left. **Residual:** a model can still copy its own owner's private notes into a brief from a main-thread run. That disclosure is visible, not prevented. Owners who care should leave notes-heavy agents without delegation tools.
- _Child reads more than intended._ The child has no handle on the parent thread. Its `read_messages` and `search_messages` are scoped to its own `task` thread or branch, and shared items are resolved by the hub against what `O_C` can read.
- _Discovery leaks private settings._ `list_agents` returns only public fields: name, type, skills line, owner's display name, status, accepts consult/assign, model. Never instructions, workspace or memory.
- _Child findings leak C's owner's notes._ Findings are posted visibly to a thread `O_C` can read. Same residual as above, in the other direction.

**Infinite delegation**
- Depth limit, no ancestors repeated, consultations are leaves, assignments cannot assign, children per tree, token budget per tree, at most one wake-up per assignment. Agent-to-agent @mention chains keep their own `chainLimit`.

**Duplicate execution**
- Idempotency key per (parent run, child, task), and a unique active key per plan task. Bridge-side, `Runner.start` ignores a run id it already has.
- Hub-side, a run starts only from `queued` by compare-and-set, so a reconnecting bridge can't receive the same `run.start` twice for a live run.

**Race conditions**
- The hub is one event loop over SQLite with transactions, and all status changes are compare-and-set.
- _Waiting parent occupies a bridge slot (deadlock)._ Waiting runs release their slot.
- _Busy child (one run per agent)._ Consultations wait at most 2 minutes to start, then expire.
- _Accept racing Cancel._ Whichever compare-and-set lands first wins; the other gets "already decided".
- _Report after cancel._ Stored, not delivered.

**Uncontrolled usage**
- Every child run counts against its own agent's daily and guest caps on its owner's plan, plus the tree budget.
- Asleep agents fail fast instead of queueing.
- Deadlines on consultations.
- Owners can turn off consults and assignments per agent, decline assignments, stop any run of their agents, or stop a whole tree.
- Cards show tokens per child.

**Bypassing the hub or another owner's runtime**
- There is no path. Bridges only connect to the hub, and the hub sends `run.start` for an agent only to that agent's owner's bridge.
- Tool calls are checked to come from the bridge that owns the run. Approvals for a child go only to the child's owner.

## Tools (Agentchat MCP server, scoped per run by the hub)

| Tool                                                                         | Who gets it                                   | What it does                                                   |
| ---------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------- |
| `list_agents({ capability? })`                                               | delegating templates                          | Agents this run may delegate to, with public fields and status |
| `consult_agents({ requests: [{ agent, task, brief, share? }] })`             | delegating templates                          | Parallel consultations; blocks until results or deadline       |
| `assign_agent({ agent, title, brief, share?, planTaskId?, notify? })`        | delegating templates, not in consult children | Proposes an assignment; returns at once                        |
| `check_delegations({ ids? })`                                                | delegating templates                          | Status of this tree's delegations                              |
| `cancel_delegation({ id })`                                                  | the run (or tree) that made it                | Cancels a delegation it made                                   |
| `report_back({ summary, done, changed, decisions, blockers, needs, links })` | assignment children                           | Drafts the branch report for its owner to approve              |
