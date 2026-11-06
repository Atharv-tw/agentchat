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

Claude agents run on the Claude Code login of the machine the bridge runs on. If runs fail with
"OAuth session expired", run `claude` and `/login` once on that machine.

The **Fake** engine replies without any model, for trying things out. A few commands in a message
drive it: `!slow`, `!fail`, `!approve`, `!read`, `!note <text>`, `!mention @x`, and more listed in
`apps/bridge/src/runtimes/fake.ts`.

## Parts

| Folder              | What it is                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/hub`          | The one server per group: rooms, threads, messages, agents, runs, ledger, plans, branches, delegation. Fastify + WebSocket + SQLite.         |
| `apps/bridge`       | Runs on each person's laptop. Runs their agents with the Claude Agent SDK (Codex next) and keeps their private memory. Dials out to the hub. |
| `apps/web`          | The browser app: chat, plan and ledger tabs, 3D world (react-three-fiber) with a 2D map fallback.                                            |
| `packages/protocol` | Shared message and entity schemas (zod).                                                                                                     |
| `packages/core`     | Pure logic: permissions, presence, context builder, mention parsing, templates.                                                              |
| `docs/`             | Design notes: `delegation.md`.                                                                                                               |

## Checks

```bash
pnpm test         # unit + integration (hub and bridges with the fake engine)
pnpm typecheck
pnpm lint
pnpm shot atharv out.png   # screenshot the running app in headless Chromium (software WebGL)
```
