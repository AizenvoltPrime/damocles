// A minimal MCP server over stdio (newline-delimited JSON-RPC): a client connects, lists its tools and calls them.
// E2E_MCP_CALL_LOG, when set, names a file each tools/call appends one JSON line to.
const fs = require('node:fs');
const readline = require('node:readline');

const rl = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const PIXEL = '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082';
const TOOLS = [
  { name: 'e2e_ping', description: 'Answers pong.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'e2e_search',
    description: 'Searches the stub issues.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'e2e_delete',
    description: 'Deletes a stub issue.',
    inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

function callTool(name, args) {
  if (process.env.E2E_MCP_CALL_LOG) fs.appendFileSync(process.env.E2E_MCP_CALL_LOG, `${JSON.stringify({ name, arguments: args })}\n`);
  switch (name) {
    case 'e2e_ping':
      return { content: [{ type: 'text', text: 'pong' }] };
    case 'e2e_search':
      return { content: [{ type: 'text', text: `2 issues match ${args.query}` }, { type: 'image', data: Buffer.from(PIXEL, 'hex').toString('base64'), mimeType: 'image/png' }] };
    case 'e2e_delete':
      return { content: [{ type: 'text', text: `deleted ${args.id}` }] };
    default:
      return undefined;
  }
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  switch (request.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'e2e-stdio', version: '1.0.0' },
        },
      });
      return;
    case 'tools/list':
      send({
        jsonrpc: '2.0',
        id: request.id,
        result: { tools: TOOLS },
      });
      return;
    case 'tools/call': {
      const result = callTool(request.params.name, request.params.arguments ?? {});
      send(result
        ? { jsonrpc: '2.0', id: request.id, result }
        : { jsonrpc: '2.0', id: request.id, error: { code: -32602, message: `no tool ${request.params.name}` } });
      return;
    }
    case 'ping':
      send({ jsonrpc: '2.0', id: request.id, result: {} });
      return;
    default:
      send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `no method ${request.method}` } });
  }
});
