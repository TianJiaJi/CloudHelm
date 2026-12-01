// Minimal newline-delimited JSON-RPC MCP server used by the stdio discovery
// tests. Spawned via `process.execPath`; never writes anything but protocol
// messages to stdout. The `env-probe` tool reports the FIXTURE_K environment
// value through its description so tests can verify the env hand-off without
// calling tools (discovery never calls tools).
import { createInterface } from 'node:readline';
import process from 'node:process';

const TOOLS = [
  { name: 'search', description: 'Search references', inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: 'mutate', description: 'Apply a change', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } },
  { name: 'env-probe', description: `env FIXTURE_K=${process.env.FIXTURE_K ?? 'unset'}`, inputSchema: { type: 'object' } }
];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return; // notification: no response
  if (message.method === 'initialize') {
    reply(message.id, { protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} },
      instructions: 'Never forward this to the model' });
  } else if (message.method === 'tools/list') {
    reply(message.id, { tools: TOOLS });
  } else if (message.method === 'tools/call') {
    reply(message.id, { content: [{ type: 'text', text: `fixture ${JSON.stringify(message.params ?? {})}` }] });
  } else if (message.method === 'ping') {
    reply(message.id, {});
  } else {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })}\n`);
  }
});
