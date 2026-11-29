import { createInterface } from 'node:readline';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tools = [
  { name: 'review_contract', annotations: readOnly, description: 'Run the packaged Flagsmith reviewer on the fixed proposed or corrected lab contract.',
    inputSchema: { type: 'object', properties: { contract: { enum: ['proposed', 'corrected'] } },
      required: ['contract'], additionalProperties: false } },
  { name: 'read_receipt', annotations: readOnly, description: 'Read the controller verified apply receipt or approval-pending status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

const input = createInterface({ input: process.stdin });
for await (const line of input) {
  let request;
  try {
    request = JSON.parse(line);
    if (!('id' in request)) continue;
    let result;
    switch (request.method) {
      case 'initialize':
        result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: 'release-demo', version: '1.0.0' } };
        break;
      case 'tools/list':
        result = { tools };
        break;
      case 'tools/call': {
        const route = request.params.name === 'read_receipt' ? 'receipt' :
          request.params.name === 'review_contract' ? request.params.arguments?.contract : null;
        if (!['proposed', 'corrected', 'receipt'].includes(route)) throw new Error('Unsupported review request');
        const response = await fetch(process.env.DEMO_BROKER + '/' + route, {
          headers: { authorization: 'Bearer ' + process.env.DEMO_ACCESS },
          signal: AbortSignal.timeout(60_000), redirect: 'error',
        });
        if (!response.ok) throw new Error('Review controller refused the read');
        result = { content: [{ type: 'text', text: JSON.stringify(await response.json()) }] };
        break;
      }
      default:
        throw new Error('Unsupported method');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
  } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null,
      error: { code: -32603, message: 'Read-only release demo tool failed' } }) + '\n');
  }
}
