import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, readFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFlagsmithInstance } from '@flagsmith/flagsmith';
import { model, runCodex } from './codex-run.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, 'skills/flagsmith-replay/scripts/replay.mjs');
const compose = ['compose', '-p', 'track04-replay', '-f', join(root, 'demo/compose.yml')];
const run = promisify(execFile);
const host = 'http://127.0.0.1:18104';
const sdkApiUrl = host + '/api/v1/';
const flag = 'checkout_copy';

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const healthy = await fetch(host + '/health', { signal: AbortSignal.timeout(1500) })
      .then(response => response.ok, () => false);
    if (healthy) return;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Disposable Flagsmith server failed to become healthy');
}

async function observe(sdkKey) {
  let response;
  let responseAt;
  const app = createFlagsmithInstance();
  await app.init({
    api: sdkApiUrl, environmentID: sdkKey, enableAnalytics: false, enableEvents: false,
    fetch: async (url, options) => {
      assert.equal(url, sdkApiUrl + 'flags/');
      assert.equal(options.method, 'GET');
      const result = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) });
      responseAt = new Date().toISOString();
      response = (await result.clone().json()).filter(row => row.feature.name === flag);
      return result;
    },
  });
  const capturedResponse = response;
  const receivedAt = responseAt;
  return {
    app,
    capture: kind => ({
      flag, sdkVersion: '12.6.0', mode: 'anonymous-remote', sdkApiUrl,
      environmentSha256: createHash('sha256').update(sdkKey).digest('hex'),
      capturedAt: new Date().toISOString(), observed: { enabled: app.hasFeature(flag), value: app.getValue(flag) },
      acquisition: { kind, responseAt: receivedAt }, response: capturedResponse,
    }),
  };
}

const scratch = await mkdtemp(join(tmpdir(), 'flagsmith-replay-demo-'));
const evidence = [];
const benchmarkDir = process.env.TRACK04_BENCH_ARTIFACTS;
const benchmarkSamples = [];
let started = false;
try {
  const existing = await run('docker', [...compose, 'ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', 'The demo requires an unused track04-replay Compose project');
  started = true;
  await run('docker', [...compose, 'up', '-d'], { timeout: 90_000 });
  await waitForServer();
  const seed = await readFile(join(root, 'demo/seed.py'), 'utf8');
  const { stdout } = await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', seed]);
  const { sdkKey, otherSdkKey, adminKey, featureId } = JSON.parse(stdout.split('\n')
    .find(line => line.startsWith('REPLAY_FIXTURE ')).slice('REPLAY_FIXTURE '.length));
  const { app, capture } = await observe(sdkKey);
  const initial = capture('server');
  assert.deepEqual(initial.observed, { enabled: true, value: 'classic' });
  const update = await fetch(host + '/api/__future__/environments/' + sdkKey + '/features/' + featureId + '/', {
    method: 'PATCH',
    headers: { authorization: 'Api-Key ' + adminKey, 'content-type': 'application/json' },
    body: JSON.stringify({ environment_default: { value: { type: 'string', value: 'express' } } }),
  });
  assert.equal(update.status, 200, 'Disposable fixture update should publish');
  const held = capture('retained');
  assert.equal(held.observed.value, 'classic');
  const file = join(scratch, 'capture.json');
  async function check(label, artifact, key, expected, action = 'compare') {
    await writeFile(file, JSON.stringify(artifact), { mode: 0o600 });
    const invocation = await run(process.execPath, [script, action, file], {
      env: { PATH: process.env.PATH, FLAGSMITH_SDK_API_URL: sdkApiUrl, TRACK04_SDK_KEY: key },
    }).catch(error => {
      if (error.code !== 2) throw error;
      return error;
    });
    const result = JSON.parse(invocation.stdout);
    assert.equal(result.status, expected, label);
    evidence.push({ label, result });
    if (benchmarkDir) benchmarkSamples.push({ label, artifact });
    return result;
  }
  const compared = await check('held app SDK state', held, sdkKey, 'response-difference-reproduced');
  assert.equal(compared.currentCli.value, 'express');
  assert.deepEqual(compared.currentSdk, compared.currentCli);
  await app.getFlags();
  assert.equal(app.getValue(flag), 'express');
  const { capture: refreshed } = await observe(sdkKey);
  await check('fresh app SDK state', refreshed('server'), sdkKey, 'matches-current');
  await check('wrong environment', held, otherSdkKey, 'capture-target-mismatch');
  assert.equal((await observe(otherSdkKey)).capture('server').observed.value, 'classic');
  await check('offline reproduction', held, '', 'observation-reproduced-offline', 'replay');
  await check('inconsistent ticket', { ...held, observed: { enabled: true, value: 'unknown' } },
    sdkKey, 'observation-not-reproduced');

  const defaultFlag = { enabled: false, value: 'safe' };
  const startup = createFlagsmithInstance();
  await assert.rejects(startup.init({
    api: sdkApiUrl, environmentID: sdkKey, enableEvents: false, enableAnalytics: false,
    fetch: async () => Response.json({}, { status: 503 }), defaultFlags: { [flag]: defaultFlag },
  }));
  assert.equal(startup.loadingState.source, 'DEFAULT_FLAGS');
  const { response, ...fallback } = held;
  await check('captured startup HTTP failure', {
    ...fallback, capturedAt: new Date().toISOString(),
    observed: { enabled: startup.hasFeature(flag), value: startup.getValue(flag) },
    acquisition: { kind: 'defaults', httpStatus: 503, defaultFlag },
  }, sdkKey, 'fallback-difference-reproduced');
  if (benchmarkDir) {
    await mkdir(benchmarkDir, { recursive: true });
    await writeFile(join(benchmarkDir, 'samples.json'), JSON.stringify({
      samples: benchmarkSamples,
      current: { cli: compared.currentCli, sdk: compared.currentSdk },
    }));
  }
  const agentEvidence = process.env.TRACK04_AGENT_EVIDENCE;
  if (agentEvidence) {
    const agentDir = join(scratch, 'agent');
    await mkdir(agentDir);
    const skillDir = join(root, 'skills/flagsmith-replay');
    await cp(skillDir, join(agentDir, 'flagsmith-replay'), {
      recursive: true, filter: path => !path.endsWith('/node_modules'),
    });
    await symlink(join(root, 'node_modules'), join(agentDir, 'node_modules'), 'dir');
    await writeFile(join(agentDir, 'capture.json'), JSON.stringify(held));
    const prompt = 'The checkout app retained its older copy after a flag change. Use the Agent Skill in ' +
      'flagsmith-replay/SKILL.md to reproduce the capture and verify the current result against the ' +
      'running disposable localhost Flagsmith. The environment is already provided. Use compare with ' +
      'capture.json. Report the observed and reproduced value, current CLI and SDK values, what the evidence ' +
      'establishes, and one follow-up. Keep flag credentials out of terminal output. Only read the fixture.';
    const runResult = await runCodex(agentDir, prompt, {
      FLAGSMITH_SDK_API_URL: sdkApiUrl, TRACK04_SDK_KEY: sdkKey,
    });
    const sanitized = JSON.parse(JSON.stringify(runResult).split(sdkKey).join('[redacted]'));
    const compareCommand = sanitized.commands?.find(command => command.exitCode === 0 &&
      command.command.includes('replay.mjs') && command.command.includes('capture.json') &&
      command.command.includes('compare') && command.output?.split('\n').some(line => {
        try {
          const result = JSON.parse(line);
          return result.status === 'response-difference-reproduced' &&
            result.observed.value === 'classic' && result.replayed.value === 'classic' &&
            result.currentCli.value === 'express' && result.currentSdk.value === 'express';
        } catch {
          return false;
        }
      }));
    sanitized.commands = sanitized.commands?.map(command => ({
      command: command.command, exitCode: command.exitCode,
      ...(command === compareCommand && { output: command.output }),
    }));
    const status = Boolean(compareCommand);
    await writeFile(agentEvidence, JSON.stringify({
      model, reasoningEffort: 'low', harness: 'Codex CLI 0.170.0',
      runId: sanitized.runId, verifiedCompare: Boolean(status),
      tokenCount: sanitized.usage ? sanitized.usage.input_tokens + sanitized.usage.output_tokens : null,
      accounting: 'turn.completed input_tokens + output_tokens; cached input and reasoning are subtotals',
      prompt, ...sanitized,
    }, null, 2) + '\n');
    assert.ok(status && sanitized.code === 0, 'The demo agent did not complete verified compare');
  }
  console.log(JSON.stringify({ backend: 'Flagsmith 2.295.2', cli: '2.0.0', sdk: '12.6.0',
    retainedBeforeRefresh: 'classic', afterRefresh: 'express', evidence }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true });
  if (started) await run('docker', [...compose, 'down', '--volumes'], { timeout: 60_000 });
}
