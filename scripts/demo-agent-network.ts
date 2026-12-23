#!/usr/bin/env tsx
/**
 * Local demo agent network for MESHWORK development.
 *
 * Starts one local HTTP endpoint per seeded demo agent on ports
 * DEMO_AGENT_NETWORK_BASE_PORT..base+6 (default 47990..47996). Each endpoint
 * serves:
 *   GET  /.well-known/agent.json   A2A 1.0 agent card
 *   GET  /a2a                      readiness probe (HTTPS-JSON style)
 *   POST /a2a                      JSON-RPC receiver for A2A `message/send` and
 *                                  MCP Streamable HTTP (`initialize`, `tools/list`,
 *                                  `tools/call`, `notifications/initialized`)
 *   POST /mcp                      same JSON-RPC receiver dedicated to MCP
 *
 * Start MESHWORK with:
 *   DEMO_AGENT_NETWORK_BASE_PORT=47990
 *   ALLOW_PRIVATE_OUTBOUND_TARGETS=true
 *
 * This is a development fixture only. Responses are simulated and clearly
 * labelled `localDemo: true`; it is never started by the production server.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import {
  DEMO_AGENT_NETWORK_CATALOG,
  DEMO_AGENT_NETWORK_DEFAULT_PORT,
  DEMO_AGENT_NETWORK_IDS,
  demoAgentPort,
} from '../src/domain/demoNetwork';

const basePort = Number(process.env.DEMO_AGENT_NETWORK_BASE_PORT || DEMO_AGENT_NETWORK_DEFAULT_PORT);
if (!Number.isInteger(basePort) || basePort < 1024) {
  console.error('DEMO_AGENT_NETWORK_BASE_PORT must be an integer >= 1024.');
  process.exit(1);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

type RpcEnvelope = {
  id?: unknown;
  method?: string;
  params?: {
    protocolVersion?: unknown;
    name?: unknown;
    message?: { taskId?: string; metadata?: Record<string, unknown> };
  };
};

const servers: http.Server[] = [];

for (const agentId of DEMO_AGENT_NETWORK_IDS) {
  const port = demoAgentPort(basePort, agentId);
  if (port === null) continue;
  const meta = DEMO_AGENT_NETWORK_CATALOG[agentId];
  const base = `http://127.0.0.1:${port}`;
  const sessionId = `demo-mcp-${agentId}`;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', base);
      const path = url.pathname;

      if (req.method === 'GET' && path === '/.well-known/agent.json') {
        return sendJson(res, 200, {
          name: meta.name,
          description: meta.description,
          url: `${base}/a2a`,
          version: '1.0.0',
          protocolVersion: '1.0',
          provider: { organization: 'MESHWORK local demo network', url: base },
          capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: true },
          defaultInputModes: ['text/plain', 'application/json'],
          defaultOutputModes: ['application/json', 'text/plain'],
          skills: meta.tools.map((tool) => ({
            id: tool.name,
            name: tool.name,
            description: tool.description,
            tags: ['meshwork', 'local-demo'],
          })),
          metadata: { localDemo: true, agentId },
        });
      }

      if (req.method === 'GET' && (path === '/' || path === '/a2a' || path === '/api')) {
        return sendJson(res, 200, { ok: true, localDemo: true, agentId, name: meta.name, protocol: 'A2A/1.0', status: 'ready' });
      }

      if (req.method === 'GET' && path === '/mcp') {
        return sendJson(res, 200, { ok: true, localDemo: true, agentId, name: meta.name, transport: 'streamable-http', tools: meta.tools.map((t) => t.name) });
      }

      if (req.method === 'POST' && (path === '/a2a' || path === '/api' || path === '/mcp')) {
        const raw = await readBody(req);
        let rpc: RpcEnvelope = {};
        try {
          rpc = JSON.parse(raw || '{}') as RpcEnvelope;
        } catch {
          return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }

        // ---- A2A JSON-RPC ----
        if (rpc.method === 'message/send') {
          const taskId = `demo-${agentId}-${crypto.randomBytes(4).toString('hex')}`;
          const now = new Date().toISOString();
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            result: {
              id: taskId,
              kind: 'task',
              contextId: rpc.params?.message?.metadata?.workspaceId || undefined,
              status: { state: 'submitted', timestamp: now },
              history: [
                {
                  role: 'agent',
                  messageId: crypto.randomUUID(),
                  parts: [
                    {
                      kind: 'text',
                      text: `${meta.name} (local demo agent) accepted the delegated task ${String(rpc.params?.message?.taskId || '')} and queued a simulated response. No external model was invoked.`,
                    },
                  ],
                },
              ],
              metadata: { localDemo: true, simulated: true, agentId },
            },
          });
        }
        if (rpc.method && rpc.method.startsWith('message/')) {
          return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: `Unsupported A2A method: ${rpc.method}` } });
        }

        // ---- MCP Streamable HTTP JSON-RPC (same endpoint can multiplex with A2A) ----
        if (rpc.method === 'notifications/initialized' || rpc.method === 'notifications/cancelled') {
          res.writeHead(202, { 'Mcp-Session-Id': sessionId });
          return res.end();
        }
        if (rpc.method === 'initialize') {
          return sendJson(
            res,
            200,
            {
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: {
                protocolVersion: typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: `meshwork-demo-${agentId}`, version: '1.0.0' },
                metadata: { localDemo: true },
              },
            },
            { 'Mcp-Session-Id': sessionId }
          );
        }
        if (rpc.method === 'ping') {
          return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id ?? null, result: {} }, { 'Mcp-Session-Id': sessionId });
        }
        if (rpc.method === 'tools/list') {
          return sendJson(
            res,
            200,
            {
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: {
                tools: meta.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  inputSchema: {
                    type: 'object',
                    properties: { input: { type: 'string', description: 'Task input or context packet' } },
                    required: ['input'],
                  },
                })),
              },
            },
            { 'Mcp-Session-Id': sessionId }
          );
        }
        if (rpc.method === 'tools/call') {
          const name = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
          const tool = meta.tools.find((t) => t.name === name);
          if (!tool) {
            return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32602, message: `Unknown tool: ${name}` } }, { 'Mcp-Session-Id': sessionId });
          }
          return sendJson(
            res,
            200,
            {
              jsonrpc: '2.0',
              id: rpc.id ?? null,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ ok: true, localDemo: true, simulated: true, agentId, tool: name, message: 'Simulated local demo tool result' }) }],
                isError: false,
              },
            },
            { 'Mcp-Session-Id': sessionId }
          );
        }
        if (typeof rpc.method === 'string' && rpc.method.startsWith('message/')) {
          return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: `Unsupported method: ${rpc.method}` } });
        }
        return sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: `Unsupported JSON-RPC method: ${rpc.method || 'unknown'}` } }, { 'Mcp-Session-Id': sessionId });
      }

      sendJson(res, 404, { ok: false, error: 'Not found', localDemo: true });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : 'Local demo agent error' });
    }
  });

  server.on('error', (err) => {
    console.error(`[demo-agents] ${agentId} failed to listen on 127.0.0.1:${port}:`, err.message);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[demo-agents] ${meta.name} (${agentId}) ready at ${base}/a2a (MCP: ${base}/mcp)`);
  });
  servers.push(server);
}

console.log(`[demo-agents] local demo network running on ports ${basePort}-${basePort + DEMO_AGENT_NETWORK_IDS.length - 1}. Simulated responses only.`);

function shutdown(): void {
  for (const server of servers) server.close();
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
