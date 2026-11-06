# Decisions

Newest last. Each: the decision, why, and what else was considered.
- **Hub + one bridge per person, from day one, even locally.** The hub is the only thing browsers talk to and the only place permissions are decided; bridges run agents on their owner's machine with that machine's Claude Code / Codex login. Considered: one local server that also runs agents (simpler now, rewrite later for friends) and a hosted runner holding everyone's credentials (not allowed for plan logins, and a credential honeypot).
- **Plan login, not API keys, by default.** The bridge strips `ANTHROPIC_API_KEY` unless `AGENTCHAT_CLAUDE_AUTH=apikey`. Anthropic counts Agent SDK use against plan limits but bars third-party _products_ from offering claude.ai login without approval, so this stays a private tool.
- **Agents' default settings never inherit the owner's global Claude setup** (`settingSources: []`, `['project']` for coders), so agents don't pick up personal CLAUDE.md files, skills or hooks.
- **Runtime session ids live on the hub's runs table**, not in a bridge-side `sessions.json` as first planned: one source of truth, and the hub already decides when to resume.
- **Agentchat tools pass through `canUseTool`, not `allowedTools`.** The SDK warns that bare `allowedTools` entries skip the permission callback; routing everything through one callback keeps one place that decides.
- **Default agent workspaces live in `<home>/workspaces/<id>`, apart from `<home>/agents/`,** so the file-tool deny rule can cover all private memory without blocking an agent's own folder.
- **Name tags in the 3D world are one DOM layer positioned every frame,** not drei `<Html>`: with React 19 those per-tag React roots were dropped at random during mount. Corner names are painted on the floor as textures.
- **A 2D map renders the same placements when WebGL is missing,** and on request. The built-in browser pane has WebGL turned off, and some laptops will too.
- **Delegation goes through the hub only, with two kinds:** consultations (short, read-only leaves, blocking, parallel) and assignments (branches, accepted by the child's owner every time). Rules, limits and the audit are in `docs/delegation.md`.
- **When a message mentions an agent that can delegate (planner, evaluator), the other agents it names are not called directly;** the delegating agent consults them. Otherwise "@planner ask @researcher" ran the researcher twice and spent its owner's quota for nothing.
- **The scribe runs every 15 messages or after 2 quiet minutes, not before every agent run** as first planned. Agent contexts keep the last 8 summarised messages verbatim plus everything after the checkpoint, so continuity holds without a scribe call per mention.
