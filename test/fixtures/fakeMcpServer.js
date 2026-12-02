'use strict';

// A tiny stdio MCP server for tests: newline-delimited JSON-RPC on stdin/stdout.
const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

process.stdout.write('fake server starting (not JSON)\n');
process.stdin.setEncoding('utf8');
let buffer = '';
let pinged = false;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) handle(JSON.parse(line));
  }
});

function handle(msg) {
  if (msg.id == null) return; // notifications
  if (msg.method === undefined) return; // our ping answered
  switch (msg.method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fake', version: '1.0.0' }
      } });
      return;
    case 'tools/list':
      if (!pinged) { pinged = true; send({ jsonrpc: '2.0', id: 'srv-1', method: 'ping' }); }
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
        { name: 'echo', description: 'Echo the text back. Second sentence.',
          inputSchema: { type: 'object', properties: { text: { type: 'string' }, times: { type: 'number' } }, required: ['text'] } },
        { name: 'pixel', description: 'Return a 1x1 image.', inputSchema: { type: 'object', properties: {} } },
        { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } }
      ] } });
      return;
    case 'tools/call': {
      const { name, arguments: args } = msg.params;
      if (name === 'echo') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(args.text).repeat(args.times || 1) }] } });
      } else if (name === 'pixel') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [
          { type: 'text', text: 'one pixel' },
          { type: 'image', data: PNG_1x1, mimeType: 'image/png' }
        ] } });
      } else if (name === 'fail') {
        send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'it broke' }] } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool: ' + name } });
      }
      return;
    }
    default:
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
}
