import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { model, runCodex } from '../codex-run.mjs';
import { approvalDemo } from './approval-demo.mjs';
import { localDocker } from '../../skills/flagsmith-release-review/scripts/runtime.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));
const skill = join(root, 'skills/flagsmith-release-review');
let command = join(skill, 'scripts/review.mjs');
const humanDemo = process.argv[2] === '--human-demo';
const original = join(root, 'demo/release-review');
const port = process.env.TRACK04_REVIEW_PORT ?? '18317';
assert.match(port, /^(?:18[3-9][0-9]{2}|19[0-9]{3})$/, 'Choose a disposable lab port from 18300 through 19999');
const host = 'http://127.0.0.1:' + port;
const project = port === '18317' ? 'track04-reviewer' : 'track04-reviewer-' + port;
const docker = await localDocker();
const compose = [...docker.args, 'compose', '-p', project, '-f', join(here, 'compose.yml')];
const lab = (args, timeout) => run('docker', [...compose, ...args], { env: docker.env, timeout });
const scratch = await mkdtemp(join(tmpdir(), 'track04-reviewer-run-'));
const evidence = {};
let ownsProject = false;

try {
  if (humanDemo || process.env.TRACK04_REVIEW_CLEAN_INSTALL === '1') {
    const installed = join(scratch, 'standalone/flagsmith-release-review');
    await cp(skill, installed, { recursive: true, filter: item => !item.endsWith('/node_modules') });
    await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: installed, timeout: 90_000 });
    command = join(installed, 'scripts/review.mjs');
    evidence.standaloneInstall = true;
  }
  const existing = await lab(['ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', 'Use an unused track04-reviewer Compose project');
  ownsProject = true;
  await lab(['up', '-d'], 90_000);
  let healthy = false;
  for (let attempt = 0; attempt < 60 && !healthy; attempt += 1) {
    healthy = await fetch(host + '/health', { signal: AbortSignal.timeout(1000) })
      .then(response => response.ok, () => false);
    if (!healthy) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(healthy, 'Disposable Flagsmith failed health check');
  const django = code => lab(['exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', code]);
  const seed = await django(await readFile(join(original, 'seed.py'), 'utf8'));
  const fixture = JSON.parse(seed.stdout.split('\n').find(line => line.startsWith('REPRO_FIXTURE ')).slice(14));
  const fixtureEnv = {
    FLAGSMITH_REVIEW_URL: host, FLAGSMITH_REVIEW_ENV_KEY: fixture.prod,
    FLAGSMITH_REVIEW_API_KEY: fixture.admin, FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER: project + '-flagsmith-1',
  };
  const envPath = '/api/v1/environments/' + fixture.prod + '/';
  const flagPath = featureId => '/api/__future__/environments/' + fixture.prod + '/features/' + featureId + '/';

  async function api(path, method = 'GET', body) {
    const response = await fetch(host + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Api-Key ' + fixture.admin, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    assert.ok(response.ok, 'Fixture API returned ' + response.status);
    return response.json();
  }

  function redact(result) {
    const { approval, ...safe } = result;
    return safe;
  }
  async function load(name) {
    return JSON.parse(await readFile(join(original, name), 'utf8'));
  }
  async function check(mode, contract, approval, extraEnv) {
    const path = join(scratch, 'contract.json');
    await writeFile(path, JSON.stringify(contract), { mode: 0o600 });
    const args = [command, mode, path, ...(approval ? ['--approve', approval] : [])];
    const invocation = await run(process.execPath, args, {
      env: { PATH: process.env.PATH, DOCKER_HOST: docker.args[1], ...fixtureEnv, ...extraEnv }, timeout: 90_000,
    }).catch(error => {
      if (error.code !== 2) throw error;
      return error;
    });
    return JSON.parse(invocation.stdout);
  }

  const env = await api(envPath);
  const path = flagPath(fixture.featureId);
  const initialPatch = await load('prod_baseline_patch.json');
  await api(path, 'PATCH', initialPatch);
  const initialState = await api(path);
  const beforeIdentities = (await api(envPath + 'identities/')).count;
  const contract = {
    projectId: fixture.projectId, environmentId: env.id, featureId: fixture.featureId, flag: 'checkout_v2',
    overrides: (await load('unsafe_p0_patch.json')).segment_overrides,
    personas: [
      { id: 'synthetic-review-pilot', role: 'target', traits: { pilot: 'yes' }, expected: { enabled: true, value: 'pilot' } },
      { id: 'synthetic-review-overlap', role: 'protected', traits: { pilot: 'yes', holdback: 'yes' },
        expected: { enabled: false, value: 'holdback' } },
      { id: 'synthetic-review-holdback', role: 'protected', traits: { holdback: 'yes' },
        expected: { enabled: false, value: 'holdback' } },
    ],
  };
  const corrected = { ...contract, overrides: [{ ...contract.overrides[0], priority: 8 }] };
  if (humanDemo) {
    const directory = join(scratch, 'human-agent');
    await mkdir(directory);
    const evidencePath = process.env.TRACK04_APPROVAL_EVIDENCE ??
      join(await mkdtemp(join(tmpdir(), 'flagsmith-approval-evidence-')), 'approval.json');
    console.log('Approval evidence: ' + evidencePath);
    await approvalDemo({ directory, skill: join(skill, 'SKILL.md'),
      evidencePath,
      contract, corrected, check,
      before: initialState, readCurrent: () => api(path), beforeIdentities,
      identityCount: async () => (await api(envPath + 'identities/')).count,
    });
  } else {
    const hold = await check('review', contract);
    assert.equal(hold.decision, 'hold');
    assert.deepEqual(hold.violations.map(entry => entry.persona), ['synthetic-review-overlap']);
    assert.equal(hold.violations[0].before.value, 'holdback');
    assert.equal(hold.violations[0].projected.value, 'pilot');
    const ready = await check('review', corrected);
    assert.equal(ready.decision, 'ready-for-human-review');
    assert.deepEqual(ready.personaResults.map(({ persona, projected }) => [persona, projected]),
      corrected.personas.map(({ id, expected }) => [id, expected]));
    assert.equal(ready.personaResults[1].before.value, 'holdback');
    assert.deepEqual(ready.proposedOverrides, corrected.overrides.map(row => ({
      ...row, segment: { ...row.segment, name: 'Pilot' },
    })));
    assert.deepEqual(ready.currentPriorities.find(row => row.segment.id === fixture.segments.holdback),
      { segment: { id: fixture.segments.holdback, name: 'Holdback' }, priority: 5 });
    assert.deepEqual(ready.preservedPriorities, ready.currentPriorities);
    assert.match(ready.patchEffect, /All other overrides stay in place/);
    const mcpContracts = [join(scratch, 'proposed.json'), join(scratch, 'corrected.json')];
    await writeFile(mcpContracts[0], JSON.stringify(contract), { mode: 0o600 });
    await writeFile(mcpContracts[1], JSON.stringify(corrected), { mode: 0o600 });
    const client = new Client({ name: 'reviewer-demo', version: '1.0.0' });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [join(root, 'mcp/reviewer.mjs'), ...mcpContracts],
        env: { PATH: process.env.PATH, DOCKER_HOST: docker.args[1], ...fixtureEnv },
      }));
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(tool => tool.name), ['review_contract']);
      for (const [name, expected] of [['proposed', hold], ['corrected', ready]]) {
        const result = await client.callTool({ name: 'review_contract', arguments: { contract: name } });
        assert.equal(result.isError ?? false, false);
        assert.deepEqual(JSON.parse(result.content[0].text), redact(expected));
      }
      const rejected = await client.callTool({ name: 'review_contract', arguments: { contract: 'other' } });
      assert.equal(rejected.isError, true);
      assert.deepEqual(await api(path), initialState);
      evidence.mcp = { reviews: 2, unconfiguredContractRejected: true, previewStateUnchanged: true };
    } finally {
      await client.close();
    }
    const unconfigured = new Client({ name: 'reviewer-demo-no-env', version: '1.0.0' });
    try {
      await unconfigured.connect(new StdioClientTransport({
        command: process.execPath, args: [join(root, 'mcp/reviewer.mjs'), ...mcpContracts],
        env: { FLAGSMITH_REVIEW_URL: '' },
      }));
      const result = await unconfigured.callTool({ name: 'review_contract', arguments: { contract: 'corrected' } });
      assert.equal(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0].text),
        { decision: 'unsupported', reason: 'explicit-loopback-origin-required' });
      evidence.mcp.missingSetupReportedAsError = true;
    } finally {
      await unconfigured.close();
    }
    const { priority, ...omitted } = contract.overrides[0];
    assert.equal((await check('review', { ...contract, overrides: [omitted] })).reason, 'explicit-priority-required');
    const positive = { ...corrected.overrides[0], variants: [{ id: fixture.variants.express, weight: 20 }] };
    assert.equal((await check('review', { ...contract, overrides: [positive] })).decision, 'unsupported');
    assert.equal((await check('review', { ...contract, environmentId: env.id + 100 })).reason, 'environment-scope-mismatch');
    const existingPersona = { ...contract.personas[0], id: 'vip_override' };
    assert.equal((await check('review', { ...contract, personas: [existingPersona] })).reason, 'existing-persona-unsupported');
    assert.deepEqual(await api(path), initialState);
    assert.equal((await api(envPath + 'identities/')).count, beforeIdentities);

    if (process.env.TRACK04_REVIEW_AGENT_EVIDENCE) {
      const agentDir = join(scratch, 'agent');
      const installed = join(agentDir, '.agents/skills/flagsmith-release-review');
      await mkdir(dirname(installed), { recursive: true });
      await cp(skill, installed, { recursive: true, filter: item => !item.endsWith('/node_modules') });
      await symlink(join(root, 'node_modules'), join(agentDir, 'node_modules'), 'dir');
      await writeFile(join(agentDir, 'proposed.json'), JSON.stringify(contract));
      await writeFile(join(agentDir, 'corrected.json'), JSON.stringify(corrected));
      const prompt = 'Use $flagsmith-release-review from .agents/skills/flagsmith-release-review/SKILL.md. ' +
        'Release support supplied proposed.json and corrected.json. Check both with the packaged review command ' +
        'against this disposable Flagsmith. Report the breach and whether the correction is ready for human review. ' +
        'Only run review. Keep credentials and any approval digest out of the answer.';
      const result = await runCodex(agentDir, prompt, fixtureEnv);
      const reviewCommands = result.commands?.filter(item =>
        item.command.includes('review.mjs') && item.output?.split('\n').some(line => {
          try {
            return JSON.parse(line).evidence === 'offline-persona-preview';
          } catch {
            return false;
          }
        })) ?? [];
      const output = reviewCommands.map(item => item.output).join('\n');
      const verified = result.code === 0 &&
        output.includes('"decision":"hold"') && output.includes('"decision":"ready-for-human-review"');
      assert.deepEqual(await api(path), initialState);
      const sanitized = JSON.parse(JSON.stringify({ model, reasoningEffort: 'low', runId: result.runId,
        usage: result.usage, tokens: result.usage ? result.usage.input_tokens + result.usage.output_tokens : null,
        prompt, output: result.output, verifiedReadOnly: verified, reviewCommands,
        ...(!verified && { diagnostics: result.commands?.map(item => ({
          command: item.command, exitCode: item.exitCode, output: item.output?.slice(-1500),
        })) }) }).split(fixture.prod).join('[redacted]')
        .split(fixture.admin).join('[redacted]').replace(/[a-f0-9]{64}/g, '[digest]'));
      await writeFile(process.env.TRACK04_REVIEW_AGENT_EVIDENCE, JSON.stringify(sanitized, null, 2) + '\n');
      evidence.agent = { model, runId: result.runId, tokens: sanitized.tokens, verified };
    }

    assert.equal((await check('apply', corrected, ready.approval, { FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER: '' })).reason,
      'disposable-container-required');
    assert.equal((await check('apply', corrected, ready.approval, { DOCKER_HOST: 'tcp://127.0.0.1:9' })).reason,
      'local-docker-socket-required');
    const clientTraits = value => django('from environments.models import Environment; ' +
      'Environment.objects.filter(id=' + env.id + ').update(allow_client_traits=' + value + ')');
    await clientTraits('False');
    const traitsDisabled = await check('review', corrected);
    assert.deepEqual(traitsDisabled, { decision: 'unsupported', reason: 'client-traits-required' });
    assert.deepEqual(await check('apply', corrected, ready.approval), traitsDisabled);
    assert.deepEqual(await api(path), initialState);
    await clientTraits('True');
    const ownerDefault = { type: 'string', value: 'owner-edit' };
    await api(path, 'PATCH', { environment_default: { value: ownerDefault } });
    const ownerState = await api(path);
    const stale = await check('apply', corrected, ready.approval);
    assert.deepEqual(stale, { decision: 'hold', reason: 'stale-or-different-approval' });
    assert.deepEqual(await api(path), ownerState);
    const fresh = await check('review', corrected);
    assert.equal(fresh.decision, 'ready-for-human-review');
    assert.notEqual(fresh.approval, ready.approval);
    const changeRequest = value => django('from environments.models import Environment; ' +
      'Environment.objects.filter(id=' + env.id + ').update(minimum_change_request_approvals=' + value + ')');
    await changeRequest(1);
    assert.equal((await check('review', corrected)).reason, 'native-change-request-required');
    assert.equal((await check('apply', corrected, fresh.approval)).reason, 'native-change-request-required');
    assert.deepEqual(await api(path), ownerState);
    await changeRequest('None');
    const reapproved = await check('review', corrected);
    const applied = await check('apply', corrected, reapproved.approval);
    assert.equal(applied.decision, 'applied-and-verified');
    const appliedState = await api(path);
    assert.deepEqual(appliedState.environment_default.value, ownerDefault);
    assert.equal(appliedState.segment_overrides.find(row => row.segment.id === fixture.segments.pilot).priority, 8);
    assert.equal((await api(envPath + 'identities/')).count, beforeIdentities);
    evidence.holdback = { hold, corrected: redact(ready), stale, changeRequests: 'held', applied,
      nonLocalDocker: 'refused', clientTraitsDisabled: 'refused-before-write',
      ownerDefaultPreserved: true, previewStateUnchanged: true, newIdentitiesPersisted: 0 };

    const secondSeed = await django('from features.models import Feature; f=Feature.objects.create(name="banner_mode", ' +
      'project_id=' + fixture.projectId + ', initial_value="original", default_enabled=False); print("SECOND", f.id)');
    const bannerId = Number(secondSeed.stdout.match(/SECOND (\d+)/)[1]);
    const secondPath = flagPath(bannerId);
    const protectedValue = { type: 'boolean', value: 'false' };
    await api(secondPath, 'PATCH', { segment_overrides: [{
      segment: { id: fixture.segments.holdback }, priority: 2, enabled: false, value: protectedValue,
    }] });
    const second = {
      ...corrected, flag: 'banner_mode', featureId: bannerId,
      overrides: [{ segment: { id: fixture.segments.pilot }, priority: 6, enabled: true,
        value: { type: 'integer', value: '42' }, variants: [] }],
      personas: [
        { ...contract.personas[0], expected: { enabled: true, value: 42 } },
        { ...contract.personas[1], expected: { enabled: false, value: false } },
      ],
    };
    const secondReady = await check('review', second);
    assert.equal(secondReady.decision, 'ready-for-human-review');
    const secondApply = await check('apply', second, secondReady.approval);
    assert.equal(secondApply.decision, 'applied-and-verified');
    evidence.second = { review: redact(secondReady), applied: secondApply, verifiedTypes: ['integer', 'boolean'] };
    console.log(JSON.stringify(evidence, null, 2));
    if (evidence.agent && !evidence.agent.verified) process.exitCode = 1;
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
  if (ownsProject) await lab(['down', '--volumes'], 60_000);
}
