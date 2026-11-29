import { execFile } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const paths = process.argv.slice(2).map(path => resolve(path));
const contracts = new Map(paths.map(path => [basename(path, '.json'), path]));
if (!paths.length || paths.length > 20 || contracts.size !== paths.length ||
    paths.some(path => !path.endsWith('.json')) ||
    [...contracts.keys()].some(name => !/^[a-zA-Z0-9_-]{1,64}$/.test(name))) {
  console.error('Pass one to twenty trusted contract JSON paths with unique, simple filenames.');
  process.exit(1);
}

const run = promisify(execFile);
const reviewer = fileURLToPath(new URL('../skills/flagsmith-release-review/scripts/review.mjs', import.meta.url));
const server = new McpServer({ name: 'flagsmith-release-reviewer', version: '1.0.0' });
server.registerTool('review_contract', {
  description: 'Preview an operator-configured Flagsmith contract and report expected outcomes for each persona.',
  inputSchema: z.strictObject({ contract: z.enum([...contracts.keys()]) }),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}, async ({ contract }) => {
  const { PATH, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG,
    FLAGSMITH_REVIEW_URL, FLAGSMITH_REVIEW_ENV_KEY, FLAGSMITH_REVIEW_API_KEY } = process.env;
  try {
    const { stdout } = await run(process.execPath, [reviewer, 'review', contracts.get(contract)], {
      env: { PATH, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG,
        FLAGSMITH_REVIEW_URL, FLAGSMITH_REVIEW_ENV_KEY, FLAGSMITH_REVIEW_API_KEY },
      timeout: 90_000,
      maxBuffer: 1024 * 1024,
    }).catch(error => {
      if (error.code !== 2) throw error;
      return error;
    });
    const { approval, ...result } = JSON.parse(stdout);
    return { isError: result.decision === 'unsupported',
      content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'Flagsmith review failed. Check the local reviewer setup.' }] };
  }
});

await server.connect(new StdioServerTransport());
