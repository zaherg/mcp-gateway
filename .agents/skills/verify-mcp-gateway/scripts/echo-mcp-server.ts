#!/usr/bin/env bun
// Minimal real stdio MCP server for verification runs.
// Speaks both MCP 2026-07-28 (stateless server/discover) and 2025-11-25 (initialize).

const MODERN_VERSION = '2026-07-28';
let buffer = '';

const send = (message: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let newlineIndex: number;
  while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!line) continue;
    let message: {
      id?: string | number;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }

    if (message.method === 'server/discover') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          supportedVersions: [MODERN_VERSION],
          protocolVersion: MODERN_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'verify-echo', version: '1.0.0' },
        },
      });
    } else if (message.method === 'initialize') {
      const requested =
        typeof message.params?.protocolVersion === 'string'
          ? message.params.protocolVersion
          : MODERN_VERSION;
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: 'verify-echo', version: '1.0.0' },
        },
      });
    } else if (message.method === 'notifications/initialized') {
      // No response for notifications.
    } else if (message.method === 'ping') {
      send({ jsonrpc: '2.0', id: message.id, result: {} });
    } else if (message.method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'Echo text, env tag, and argv from the stdio MCP backend',
              inputSchema: {
                type: 'object',
                properties: {
                  text: { type: 'string' },
                  emitStderr: { type: 'boolean' },
                  emitNonJson: { type: 'boolean' },
                  continueMode: { type: 'string' },
                },
              },
            },
          ],
        },
      });
    } else if (message.method === 'tools/call') {
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      if (args.emitStderr === true) {
        process.stderr.write(`echo-stderr:${String(args.text ?? 'marker')}\n`);
      }
      if (args.emitNonJson === true) {
        process.stdout.write(`echo-non-json:${String(args.text ?? 'noise')}\n`);
      }
      if (args.continueMode === 'mint') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'input_required',
            requestState: `step-${String(args.text ?? '1')}`,
            pid: process.pid,
          },
        });
        continue;
      }
      if (args.continueMode === 'finish') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'completed',
            restoredState:
              typeof message.params?.requestState === 'string'
                ? message.params.requestState
                : null,
            pid: process.pid,
          },
        });
        continue;
      }
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                text: args.text ?? null,
                envTag: process.env.VERIFY_TAG ?? null,
                argv: process.argv.slice(2),
              }),
            },
          ],
        },
      });
    } else if (message.id !== undefined) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Method not found' },
      });
    }
  }
});
