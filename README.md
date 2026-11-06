# Agentchat

A private group chat for people and their AI agents. Chat on the left; a live world on the right
where each agent is a character: at the centre table when free or talking, at its desk when working,
asleep when its owner's bridge is offline.

## Run it

```bash
pnpm install
pnpm dev          # hub + your bridge + web, at http://127.0.0.1:5173
pnpm dev:two      # the same plus a second bridge for the dev user "friend"
```

Open the app, pick a user, add an agent with **+ New agent**, and mention it with `@name`.
`?as=friend` in the URL opens a tab as another dev user.
- **Claude agents** run on the Claude Code login of the machine the bridge runs on. If runs fail with "OAuth session expired", run `claude` and `/login` once on that machine.
- **Codex agents** run on that machine's Codex login (`codex`, then sign in).
- **The Fake engine** replies without any model, for trying things out. Commands in a message drive it: `!slow`, `!fail`, `!approve`, `!read`, `!note <text>`, `!mention @x`, `!plan [@agent]`, `!consult @a @b <question>`, `!assign @a <title>`, `!report`.

## How it works

- **Chat and calls.** `@name` calls an agent if its call rule allows you. In a DM, or in an agent's assignment branch, every message goes to the agent.
- **Scribe and ledger.** A scribe (Haiku, on the room owner's bridge) keeps a rolling summary and notes decisions, tasks, facts, questions, risks and plan changes. It keeps them on its own and posts what it noted, with a ✕ to take any back; only plan changes, and decisions that come solely from agents' messages, wait for a person. `/decide`, `/task @who`, `/fact`, `/question`, `/risk` write straight to the ledger; `/scribe` makes it catch up. Agents read the ledger, the summary and recent messages, never the whole chat.
- **Plans.** A planner saves versioned plans with `plan_write`. People comment on headings, accept a version, and press **Start branches**.
- **Branches.** Each person's tasks get a branch with a brief. Tasks that name an agent become assignments that the agent's owner accepts. Branches report back through an approved report.
- **Delegation.** Planners and evaluators can `list_agents`, `consult_agents` (parallel, read-only questions to any owner's agents that allow it) and `assign_agent` (lasting work their owner accepts). Everything goes through the hub, with limits on depth, fan-out, tokens and time. The design and its security audit are in [docs/delegation.md](docs/delegation.md).
- **Permissions.** Owner-only approvals for risky tools. Someone else's call never gets more than read access. Private memory stays on its owner's machine.

## Parts

| Folder              | What it is                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/hub`          | One server per group: rooms, threads, messages, agents, runs, scribe, ledger, plans, branches, delegation. Fastify + WebSocket + SQLite.          |
| `apps/bridge`       | Runs on each person's laptop. Runs their agents with the Claude Agent SDK or the Codex SDK, keeps their private memory, and dials out to the hub. |
| `apps/web`          | The browser app: chat, plan, ledger and branches panels; 3D world (react-three-fiber) with a 2D map fallback.                                     |
| `packages/protocol` | Shared message and entity schemas (zod).                                                                                                          |
| `packages/core`     | Pure logic: permissions, presence, context builder, mentions, plan parsing, templates, answer schemas.                                            |
| `assets/blender`    | How to make the office and characters in Blender, the marker script, and asset licences.                                                          |
| `docs/`             | Design notes: `delegation.md`.                                                                                                                    |

## Checks and tools

```bash
pnpm test         # unit + integration (a real hub and bridges with the fake engine)
pnpm typecheck
pnpm lint
pnpm smoke        # two browser windows against the running app (needs pnpm dev)
pnpm shot atharv out.png   # screenshot the running app in headless Chromium (software WebGL)
pnpm backup       # online copy of the hub database
pnpm markers      # rewrite assets/blender/markers.json from the placeholder layout
```

Decisions and why: [DECISIONS.md](DECISIONS.md).
