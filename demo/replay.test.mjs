import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../skills/flagsmith-replay/scripts/replay.mjs', import.meta.url));
const run = promisify(execFile);
const key = 'fixture-client-key';
const flag = 'checkout_copy';
const wire = value => [{ feature: { id: 1, name: flag, type: 'STANDARD' },
  enabled: true, feature_state_value: value }];
const timestamp = '2026-11-27T10:00:00.000Z';

function capture(sdkApiUrl, overrides = {}) {
  return { sdkVersion: '12.6.0', mode: 'anonymous-remote', flag, sdkApiUrl,
    environmentSha256: createHash('sha256').update(key).digest('hex'),
    capturedAt: timestamp, observed: { enabled: true, value: 'old' },
    acquisition: { kind: 'server', responseAt: timestamp }, response: wire('old'), ...overrides };
}

async function scenario(t, responder) {
  const tmp = await mkdtemp(join(tmpdir(), 'track04-test-'));
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, key: req.headers['x-environment-key'] });
    responder?.(req, res, requests.length);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const sdkApiUrl = 'http://127.0.0.1:' + server.address().port + '/api/v1/';
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, FLAGSMITH_SDK_API_URL: sdkApiUrl, TRACK04_SDK_KEY: key };
  return {
    requests, sdkApiUrl,
    call: async (command, artifact) => {
      const path = join(tmp, 'capture.json');
      if (command !== 'capture') await writeFile(path, JSON.stringify(artifact));
      const input = command === 'capture' ? artifact : path;
      const invocation = await run(process.execPath, [script, command, input], { env })
        .catch(error => { if (error.code !== 2) throw error; return error; });
      assert.ok(!invocation.stdout.includes(key));
      return { code: invocation.code ?? 0, ...JSON.parse(invocation.stdout) };
    },
  };
}

test('offline replay makes no HTTP request and recognizes unsupported or inconsistent evidence', async t => {
  const { call, requests, sdkApiUrl } = await scenario(t);
  assert.equal((await call('replay', capture(sdkApiUrl))).status, 'observation-reproduced-offline');
  assert.equal((await call('replay', capture('https://edge.api.flagsmith.com/api/v1/'))).status,
    'observation-reproduced-offline');
  assert.equal((await call('replay', capture(sdkApiUrl, { mode: 'identity-remote' }))).status, 'unsupported-sdk-or-mode');
  assert.equal((await call('replay', capture(sdkApiUrl, { response: wire('different') }))).status, 'observation-not-reproduced');
  assert.equal((await call('replay', capture(sdkApiUrl, { response: [null] }))).status, 'flag-missing-from-response');
  assert.equal((await call('replay', capture(sdkApiUrl, { response: [...wire('old'), ...wire('new')] }))).status,
    'ambiguous-flag-response');
  assert.deepEqual(requests, []);
});

test('wrong key or endpoint is refused before any live requests', async t => {
  const { call, requests, sdkApiUrl } = await scenario(t);
  const result = await call('compare', capture(sdkApiUrl, { environmentSha256: 'a'.repeat(64) }));
  assert.deepEqual(result, { code: 2, status: 'capture-target-mismatch' });
  assert.equal((await call('compare', capture('https://example.org/api/v1/'))).status, 'capture-target-mismatch');
  assert.deepEqual(requests, []);
});

test('compare reports a changing current sample without equating missing and disabled', async t => {
  const { call, requests, sdkApiUrl } = await scenario(t, (_req, res, n) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(wire('fresh-' + n)));
  });
  const evidence = await call('compare', capture(sdkApiUrl));
  assert.equal(evidence.status, 'current-reads-disagree');
  assert.equal(evidence.currentCli.value, 'fresh-1');
  assert.equal(evidence.currentSdk.value, 'fresh-2');
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ({ method: 'GET', path: '/api/v1/flags/', key })));
});

test('redirect stays inside the boundary and emits no credential', async t => {
  const { call, requests, sdkApiUrl } = await scenario(t, (_req, res) => {
    res.writeHead(302, { location: '/unexpected/' }).end();
  });
  const result = await call('compare', capture(sdkApiUrl));
  assert.deepEqual(result, { code: 2, status: 'flagsmith-cli-evaluation-failed' });
  assert.equal(requests.length, 1);
});

test('fallback reproduces the actual configured default on an SDK request error', async t => {
  const { call, requests, sdkApiUrl } = await scenario(t);
  const result = await call('replay', capture(sdkApiUrl, { response: undefined,
    observed: { enabled: false, value: 'safe' },
    acquisition: { kind: 'defaults', httpStatus: 503, defaultFlag: { enabled: false, value: 'safe' } } }));
  assert.equal(result.status, 'observation-reproduced-offline');
  assert.deepEqual(result.replayed, { enabled: false, value: 'safe' });
  assert.deepEqual(requests, []);
});

test('a fresh SDK capture preserves boolean remote configuration', async t => {
  const { call, requests } = await scenario(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(wire(false)));
  });
  const result = await call('capture', flag);
  const { code, ...artifact } = result;
  assert.equal(code, 0);
  assert.deepEqual(artifact.observed, { enabled: true, value: false });
  assert.equal(artifact.environmentSha256, createHash('sha256').update(key).digest('hex'));
  assert.deepEqual((await call('replay', artifact)).replayed, { enabled: true, value: false });
  assert.equal(requests.length, 1);
});
