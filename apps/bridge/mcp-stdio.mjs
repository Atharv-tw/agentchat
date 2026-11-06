#!/usr/bin/env node
// A minimal MCP server over stdio that exposes one run's Agentchat tools to an engine that only
// speaks MCP (Codex). It forwards every call to the bridge's local gateway, which checks the
// run's token. Plain JavaScript with no dependencies, so any engine can start it with `node`.
import { createInterface } from 'node:readline';

const url = process.env.AGENTCHAT_TOOL_URL;
const token = process.env.AGENTCHAT_TOOL_TOKEN;
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle(msg) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'agentchat', version: '0.1.0' },
      };
    case 'ping':
      return {};
    case 'tools/list': {
      const res = await fetch(`${url}/tools`, { headers });
      if (!res.ok) throw new Error(`gateway answered ${res.status}`);
      return { tools: await res.json() };
    }
    case 'tools/call': {
      const res = await fetch(`${url}/call`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: msg.params?.name, args: msg.params?.arguments ?? {} }),
      });
      if (!res.ok) throw new Error(`gateway answered ${res.status}`);
      const out = await res.json();
      return { content: [{ type: 'text', text: out.text }], isError: !out.ok };
    }
    default:
      throw Object.assign(new Error(`unknown method ${msg.method}`), { code: -32601 });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // a notification
  try {
    send({ id: msg.id, result: await handle(msg) });
  } catch (err) {
    send({ id: msg.id, error: { code: err.code ?? -32000, message: String(err.message ?? err) } });
  }
});
