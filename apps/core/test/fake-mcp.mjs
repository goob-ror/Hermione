// A small MCP server for the tests. `node fake-mcp.mjs` talks over stdin; imported, `answer` is
// also used behind an HTTP server.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const schema = (properties = {}) => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties });

const tools = [
  { name: 'add', description: 'Adds two numbers.', inputSchema: schema({ a: { type: 'number' }, b: { type: 'number' } }), annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'delete_note', description: 'Deletes a note.', inputSchema: schema({ id: { type: 'string' } }) },
  { name: 'picture', description: 'Draws.', inputSchema: schema() },
  { name: 'env', description: 'Tells what it was started with.', inputSchema: schema() },
  { name: 'fail', description: 'Never works.', inputSchema: schema() },
  { name: 'wait', description: 'Never answers.', inputSchema: schema() },
];
if (process.env.MANY) for (let i = 0; i < 60; i++) tools.push({ name: `many_${i}`, description: `Does thing number ${i}. ${'And more about it. '.repeat(20)}`, inputSchema: schema() });

const text = (t) => ({ content: [{ type: 'text', text: t }] });

/** The answer to one message, or nothing. */
export function answer({ id, method, params }) {
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return ok({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
  if (method === 'tools/list') return ok({ tools });
  if (method === 'tools/call') {
    const { name, arguments: a } = params;
    if (name === 'add') return ok(text(String(a.a + a.b)));
    if (name === 'picture') return ok({ content: [{ type: 'image', mimeType: 'image/png', data: PNG }] });
    if (name === 'env') return ok(text(JSON.stringify({ mine: process.env.MY_KEY, leaked: process.env.HERMIONE_TEST_SECRET, pid: process.pid })));
    if (name === 'fail') return ok({ ...text('The service is closed on Sundays.'), isError: true });
    if (name === 'wait') return undefined;
    return ok(text(`did ${name}`));
  }
  return id === undefined ? undefined : { jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method' } };
}

if (process.argv[1]?.endsWith('fake-mcp.mjs')) {
  if (process.env.BROKEN) {
    console.error('Error: MY_KEY is missing');
    process.exit(1);
  }
  let rest = '';
  process.stdin.setEncoding('utf8').on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    for (const l of lines) {
      const a = l.trim() && answer(JSON.parse(l));
      if (a) process.stdout.write(`${JSON.stringify(a)}\n`);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
