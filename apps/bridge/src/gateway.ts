import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import type { ToolSpec } from './tools';

/**
 * Agentchat's tools for engines that can only reach tools over MCP (Codex). Each run gets a token
 * that unlocks exactly its own tools, on 127.0.0.1 only, for as long as the run lasts.
 * `mcp-stdio.mjs` is the MCP server the engine starts; it forwards here.
 */
export class ToolGateway {
  private server: Server | null = null;
  private port = 0;
  private readonly runs = new Map<string, ToolSpec[]>();

  private async listen(): Promise<number> {
    if (this.server) return this.port;
    this.server = createServer((req, res) => {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const tools = this.runs.get(token);
      if (!tools) {
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/tools') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify(
            tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: z.toJSONSchema(z.object(t.shape)),
            })),
          ),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/call') {
        let body = '';
        req.on('data', (c) => {
          body += c;
        });
        req.on('end', async () => {
          try {
            const { name, args } = JSON.parse(body) as {
              name: string;
              args: Record<string, unknown>;
            };
            const tool = tools.find((t) => t.name === name);
            if (!tool) throw new Error(`unknown tool ${name}`);
            const text = await tool.handler(args ?? {});
            res
              .writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify({ ok: true, text }));
          } catch (err) {
            res
              .writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify({ ok: false, text: (err as Error).message }));
          }
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    this.server.unref();
    return this.port;
  }

  /** Opens the gate for one run; call the returned function when the run ends. */
  async open(tools: ToolSpec[]): Promise<{ url: string; token: string; close: () => void }> {
    const port = await this.listen();
    const token = randomBytes(24).toString('base64url');
    this.runs.set(token, tools);
    return { url: `http://127.0.0.1:${port}`, token, close: () => this.runs.delete(token) };
  }
}
