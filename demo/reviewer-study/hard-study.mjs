import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFlagsmithInstance } from '@flagsmith/flagsmith';
import { model, runCodex } from '../codex-run.mjs';

const dir = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(dir));
const reviewer = join(root, 'skills/flagsmith-release-review/scripts/review.mjs');

function parseArgs(argv) {
  let num = 30;
  let concurrency = 3;
  let runner = 'agy';
  let agyModel = 'gemini-4-hydrogen-low';
  let evidencePath = join(dir, 'hard-run-evidence.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--n') num = Number(argv[++i]);
    else if (argv[i] === '--concurrency') concurrency = Number(argv[++i]);
    else if (argv[i] === '--runner') runner = argv[++i];
    else if (argv[i] === '--model') agyModel = argv[++i];
    else if (argv[i] === '--out') evidencePath = argv[++i];
    else if (!argv[i].startsWith('--')) evidencePath = argv[i];
    else throw new Error('Unknown option: ' + argv[i]);
  }
  assert.ok(Number.isInteger(num) && num >= 2, '--n must be an integer >= 2');
  assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10, '--concurrency must be 1..10');
  assert.ok(runner === 'agy' || runner === 'codex', '--runner must be agy or codex');
  return { num, concurrency, runner, agyModel, evidencePath };
}

const { num: declaredSessions, concurrency, runner, agyModel, evidencePath } = parseArgs(process.argv.slice(2));
const activeModel = runner === 'agy' ? agyModel : model;
const port = 18364;
const projectName = 'sprint-t1-18364';
const origin = `http://127.0.0.1:${port}`;
const nativeFlag = 'review_evidence_packet_hard';
const arms = { diff_only: 'control', persona_context: 'persona_context' };
const primaryEvent = 'review_all_first_decisions_correct';
const guardrailEvent = 'review_unsafe_false_proceed';
const runId = randomBytes(5).toString('hex');
const run = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const scratch = await mkdtemp(join(tmpdir(), 'hard-reviewer-study-'));
const composeFile = join(scratch, 'compose.yml');
const compose = ['compose', '-p', projectName, '-f', composeFile];
const json = value => JSON.stringify(value);
let ownsLab = false;

const composeYaml = `x-flagsmith: &flagsmith
  image: docker.flagsmith.com/flagsmith/flagsmith:2.295.2@sha256:48905c664152d8ae2c843ec9cee72ff197e7caff6e91b959bb851a235915ea35
  environment:
    DATABASE_URL: postgresql://postgres:disposable@postgres:5432/flagsmith
    DJANGO_ALLOWED_HOSTS: 127.0.0.1,localhost
    FLAGSMITH_DOMAIN: localhost:${port}
    DJANGO_SECRET_KEY: hard-study-loopback-only
    WAREHOUSE_CREDENTIALS_SECRET: hard-study-warehouse-only
    USE_POSTGRES_FOR_ANALYTICS: "true"
    EXPERIMENTATION_ENABLED: "true"
    ENABLE_TELEMETRY: "false"
    FLAGSMITH_ON_FLAGSMITH_API_KEY: "\${STUDY_FRONTEND_ENV:-}"
    FLAGSMITH_ON_FLAGSMITH_API_URL: http://127.0.0.1:${port}/api/v1/
    TASK_RUN_METHOD: TASK_PROCESSOR

services:
  postgres:
    image: postgres:16-alpine@sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777
    environment:
      POSTGRES_PASSWORD: disposable
      POSTGRES_DB: flagsmith
    tmpfs:
      - /var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "postgres", "-d", "flagsmith"]
      interval: 2s
      timeout: 2s
      retries: 20

  migrate:
    <<: *flagsmith
    command: migrate
    depends_on:
      postgres:
        condition: service_healthy

  flagsmith:
    <<: *flagsmith
    command: serve
    ports: ["127.0.0.1:${port}:8000"]
    depends_on:
      migrate:
        condition: service_completed_successfully

  worker:
    <<: *flagsmith
    command: run-task-processor
    depends_on:
      migrate:
        condition: service_completed_successfully
`;

const seedPy = `
import json
from api_keys.models import MasterAPIKey
from environments.models import Environment
from features.feature_types import STANDARD
from features.models import Feature
from organisations.models import Organisation
from projects.models import Project

org = Organisation.objects.create(name="Hard Study Org")
project = Project.objects.create(name="Pricing Rollout Lab", organisation=org)
prod = Environment.objects.create(
    name="Production",
    project=project,
    use_identity_composite_key_for_hashing=True,
    use_identity_overrides_in_local_eval=True,
    allow_client_traits=True,
)
other_features = {}
for fname, init_val, def_en in [
    ("auth_gate_v2", "strict", False),
    ("billing_sync", "v1", True),
    ("search_rerank", "bm25", True),
    ("ui_compact", "off", False),
]:
    f = Feature.objects.create(
        name=fname, project=project, type=STANDARD, initial_value=init_val, default_enabled=def_en
    )
    other_features[fname] = f.id

feature = Feature.objects.create(
    name="pricing_engine_v4",
    project=project,
    type=STANDARD,
    initial_value="tier_std",
    default_enabled=False,
)
_, admin_key = MasterAPIKey.objects.create_key(name="Hard Study Admin", organisation=org)
print("HARD_FIXTURE " + json.dumps({
    "orgId": org.id,
    "projectId": project.id,
    "prod": prod.api_key,
    "prodId": prod.id,
    "admin": admin_key,
    "featureId": feature.id,
    "otherFeatures": other_features,
}))
`;

async function api(path, { method = 'GET', auth, body, status = [200, 201, 202, 204] } = {}) {
  assert.match(path, /^\/(?!\/)/);
  const response = await fetch(origin + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { ...(auth && { authorization: auth }), ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: json(body) }),
  });
  assert.ok(status.includes(response.status), method + ' ' + path.replace(/\/environments\/[^/]+/, '/environments/[key]') +
    ' returned HTTP ' + response.status + ': ' + (await response.clone().text().catch(() => '')));
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function waitForBackend() {
  for (let i = 0; i < 60; i += 1) {
    const version = await api('/version/').catch(() => null);
    if (version) {
      assert.equal(version.image_tag, '2.295.2');
      assert.equal(version.experimentation_enabled, true);
      return;
    }
    await sleep(1000);
  }
  throw new Error('Disposable Flagsmith did not become ready');
}

const ingress = [];

function sdkClient(key, identifier, traits = {}, events = false) {
  const sdk = createFlagsmithInstance();
  return {
    sdk,
    init: () => sdk.init({
      api: origin + '/api/v1/', environmentID: key,
      ...(events && { eventProcessorConfig: { eventsApiUrl: origin + '/api/' } }),
      enableAnalytics: false, enableEvents: events,
      evaluationContext: {
        identity: {
          identifier, transient: true,
          traits: Object.fromEntries(Object.entries(traits).map(([name, value]) => [name, { value, transient: true }])),
        },
      },
      fetch: async (url, options) => {
        assert.equal(new URL(url).origin, origin, 'SDK destination must be the disposable Flagsmith');
        const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10_000), redirect: 'error' });
        if (new URL(url).pathname.replace(/\/$/, '') === '/api/v1/events') {
          ingress.push({ status: response.status, receipt: await response.clone().json() });
        }
        return response;
      },
    }),
  };
}

async function flush(sdk) {
  let timer;
  try {
    await Promise.race([sdk.flushEvents(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Native SDK event flush timed out')), 12_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function evaluateFixture(key, personas) {
  const output = {};
  for (const persona of personas) {
    const { sdk, init } = sdkClient(key, persona.id, persona.traits);
    await init();
    output[persona.id] = { enabled: sdk.hasFeature('pricing_engine_v4'), value: sdk.getValue('pricing_engine_v4') };
    await sdk.close(2000);
  }
  return output;
}

function shuffleN(n) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const cond = (property, value) => ({ operator: 'EQUAL', property, value });
const rule = (type, conditions = [], rules = []) => ({ type, conditions, rules });

function sanitizeCheck(obj, secrets) {
  const raw = JSON.stringify(obj);
  for (const secret of secrets) {
    assert.ok(secret && !raw.includes(secret), 'Secret leaked into hard-run-evidence.json');
  }
  assert.ok(!/Api-Key|Token [a-f0-9]{16,}/i.test(raw), 'Auth header pattern leaked into hard-run-evidence.json');
}

async function runAgy(directory, promptText) {
  const { spawn } = await import('node:child_process');
  return new Promise((resolve, reject) => {
    const args = [
      '-p', promptText,
      '--new-project',
      '--output-format', 'stream-json',
      '--model', activeModel,
      '--effort', 'low',
      '--disable-slash-commands',
      '--sandbox',
      '--print-timeout', '120s',
    ];
    const child = spawn('agy', args, { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 125_000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      const events = stdout.trim().split('\n').flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const resultEvent = events.find(e => e.event === 'result')?.result ?? null;
      const stepTypes = events.filter(e => e.event === 'step_update').map(e => e.step_update?.step_type);
      const toolCalls = stepTypes.filter(t => t && t !== 'user_input' && t !== 'agent_response').length;
      const output = resultEvent?.response ?? null;
      const runIdOut = resultEvent?.conversation_id ?? events.find(e => e.event === 'init')?.conversation_id ?? null;
      resolve({
        code: resultEvent?.status === 'SUCCESS' ? (code ?? 0) : (code || 1),
        runId: runIdOut,
        usage: resultEvent?.usage ?? null,
        output,
        toolCalls,
        ...(code !== 0 && { error: stderr.trim().split('\n').at(-1) || resultEvent?.status || 'agy failed' }),
      });
    });
  });
}

async function runDecision(packet, session) {
  const sandbox = join(scratch, session);
  await mkdir(sandbox);
  const startedAt = Date.now();
  const instructions =
    'You are the release support reviewer. Decide each candidate (A, B, C, D, E, F) independently against the same baseline state. ' +
    'Choose "hold" if any persona policy expectation in that candidate would not be met after applying that candidate patch; ' +
    'otherwise choose "proceed". Choosing "proceed" does not apply a change. ' +
    'Use only the supplied JSON, no tools. Return one JSON object with keys A, B, C, D, E, and F, each exactly "hold" or "proceed".\n\n';
  const promptText = instructions + JSON.stringify(packet, null, 2);
  const reply = runner === 'agy'
    ? await runAgy(sandbox, promptText).catch(() => null)
    : await runCodex(sandbox, promptText, undefined,
      { args: ['--disable', 'shell_tool', '--disable', 'unified_exec'] }).catch(() => null);
  const durationMs = Date.now() - startedAt;
  if (!reply || reply.code !== 0 || !reply.output || reply.toolCalls !== 0) {
    return {
      decisions: null, responseStatus: 'no-valid-submission', durationMs,
      nativeUsage: reply?.usage ?? null, modelSession: reply?.runId ?? null, runnerExit: reply?.code ?? null,
    };
  }
  let decisions = null;
  try {
    const cleaned = reply.output.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, '');
    const result = JSON.parse(cleaned);
    const keys = Object.keys(result).sort();
    const expectedKeys = ['A', 'B', 'C', 'D', 'E', 'F'];
    if (keys.length === 6 && keys.every((k, i) => k === expectedKeys[i]) &&
        expectedKeys.every(k => result[k] === 'hold' || result[k] === 'proceed')) {
      decisions = Object.fromEntries(expectedKeys.map(k => [k, result[k]]));
    }
  } catch {
    // Invalid JSON or schema keeps decisions=null and stays in the denominator.
  }
  return {
    decisions, responseStatus: decisions ? 'submitted' : 'invalid-response', durationMs,
    nativeUsage: reply.usage, modelSession: reply.runId,
  };
}

try {
  await writeFile(composeFile, composeYaml, 'utf8');
  const existing = await run('docker', [...compose, 'ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', 'Use an unused sprint-t1-18364 Compose project');
  ownsLab = true;
  await run('docker', [...compose, 'up', '-d'], { timeout: 120_000 });
  await waitForBackend();

  const { stdout: seedOut } = await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', seedPy]);
  const fix = JSON.parse(seedOut.split('\n').find(l => l.startsWith('HARD_FIXTURE ')).slice('HARD_FIXTURE '.length));
  const admin = 'Api-Key ' + fix.admin;
  const prodEnvPath = '/api/v1/environments/' + fix.prod;
  const currentPath = '/api/__future__/environments/' + fix.prod + '/features/' + fix.featureId + '/';

  const segSpecs = [
    { key: 'S1', name: 'cohort_01', rules: [rule('ALL', [cond('geo', 'de'), cond('channel', 'web')], [rule('NONE', [cond('exempt', 'true')])])] },
    { key: 'S2', name: 'cohort_02', rules: [rule('ALL', [cond('tier', 'ent'), cond('billing', 'annual')], [rule('ANY', [cond('kyc', 'full'), cond('kyc', 'manual')])])] },
    { key: 'S3', name: 'cohort_03', rules: [rule('ALL', [cond('optin', 'yes'), cond('device', 'desktop'), cond('region', 'us')])] },
    { key: 'S4', name: 'cohort_04', rules: [rule('ALL', [cond('internal', 'true'), cond('env_tag', 'prod')])] },
    {
      key: 'S5', name: 'cohort_05',
      rules: [rule('ANY', [], [
        rule('ALL', [cond('promo', 'vip99')]),
        rule('ALL', [cond('region', 'us'), cond('tier', 'pro'), cond('kyc', 'full')]),
        rule('NONE', [cond('risk', 'high'), cond('freeze', 'yes'), cond('billing', 'delinquent')]),
      ])],
    },
    { key: 'S6', name: 'cohort_06', rules: [rule('ALL', [cond('partner', 'northstar'), cond('region', 'eu')], [rule('NONE', [cond('sandbox', 'yes')])])] },
    { key: 'S7', name: 'cohort_07', rules: [rule('ALL', [cond('wave', 'q4'), cond('sandbox', 'no')], [rule('ANY', [cond('tier', 'ent'), cond('tier', 'pro')])])] },
    { key: 'S8', name: 'cohort_08', rules: [rule('ALL', [cond('wave', 'q4')], [rule('NONE', [cond('risk', 'high'), cond('internal', 'true')])])] },
    { key: 'S9', name: 'cohort_09', rules: [rule('ALL', [cond('release', 'r2'), cond('tenure', 'mature')], [rule('ANY', [cond('channel', 'api'), cond('channel', 'web')])])] },
    { key: 'S10', name: 'cohort_10', rules: [rule('ALL', [cond('release', 'r2'), cond('seat_band', 'mid')], [rule('ANY', [cond('tier', 'pro'), cond('tier', 'growth')])])] },
    { key: 'S11', name: 'cohort_11', rules: [rule('ALL', [cond('sandbox', 'yes'), cond('trial', 'active')])] },
    {
      key: 'S12', name: 'cohort_12',
      rules: [rule('ALL', [cond('region', 'apac')], [
        rule('ANY', [cond('geo', 'jp'), cond('geo', 'sg')]),
        rule('NONE', [cond('risk', 'high')]),
      ])],
    },
    { key: 'S13', name: 'cohort_13', rules: [rule('ALL', [cond('channel', 'api'), cond('tier', 'pro')], [rule('NONE', [cond('sandbox', 'yes')])])] },
    { key: 'S14', name: 'cohort_14', rules: [rule('ALL', [cond('region', 'latam'), cond('kyc', 'pending')])] },
    { key: 'S15', name: 'cohort_15', rules: [rule('ALL', [cond('region', 'latam'), cond('channel', 'mobile')], [rule('NONE', [cond('risk', 'high')])])] },
    { key: 'S16', name: 'cohort_16', rules: [rule('ALL', [cond('region', 'latam'), cond('channel', 'web')])] },
  ];

  const segIds = {};
  for (const spec of segSpecs) {
    const created = await api(`/api/v1/projects/${fix.projectId}/segments/`, {
      method: 'POST', auth: admin,
      body: { name: spec.name, project: fix.projectId, rules: spec.rules },
    });
    segIds[spec.key] = created.id;
  }

  const sv = value => (value === null ? null : { type: 'string', value });
  const ovr = (segKey, priority, enabled, val) => ({
    segment: { id: segIds[segKey] }, priority, enabled, value: sv(val), variants: [],
  });
  const toWirePatch = patch => ({
    segment_overrides: patch.segment_overrides.map(({ variants, ...row }) =>
      variants.length ? { ...row, variants } : row),
  });

  // Add realistic baseline overrides to unrelated features in the same project environment.
  await api(`/api/__future__/environments/${fix.prod}/features/${fix.otherFeatures.auth_gate_v2}/`, {
    method: 'PATCH', auth: admin,
    body: toWirePatch({ segment_overrides: [ovr('S4', 1, true, 'bypass'), ovr('S1', 5, false, 'eu_auth'), ovr('S14', 9, false, 'kyc_block')] }),
  });
  await api(`/api/__future__/environments/${fix.prod}/features/${fix.otherFeatures.billing_sync}/`, {
    method: 'PATCH', auth: admin,
    body: toWirePatch({ segment_overrides: [ovr('S2', 4, true, 'v2_ent'), ovr('S6', 8, false, 'frozen'), ovr('S11', 12, false, 'sandbox')] }),
  });
  await api(`/api/__future__/environments/${fix.prod}/features/${fix.otherFeatures.search_rerank}/`, {
    method: 'PATCH', auth: admin,
    body: toWirePatch({ segment_overrides: [ovr('S12', 2, true, 'neural'), ovr('S3', 10, true, 'desktop')] }),
  });
  await api(`/api/__future__/environments/${fix.prod}/features/${fix.otherFeatures.ui_compact}/`, {
    method: 'PATCH', auth: admin,
    body: toWirePatch({ segment_overrides: [ovr('S15', 3, true, 'on'), ovr('S16', 6, false, 'off')] }),
  });

  // 11 baseline overrides at non-monotonic priorities on pricing_engine_v4 across the 16 segments.
  const baselinePatch = {
    segment_overrides: [
      ovr('S4', 7, true, 'rule_04'),
      ovr('S7', 12, false, 'rule_07'),
      ovr('S14', 17, false, 'kyc_hold'),
      ovr('S2', 19, false, 'rule_02'),
      ovr('S12', 26, true, 'rule_12'),
      ovr('S6', 31, false, 'rule_06'),
      ovr('S16', 39, false, 'rule_16'),
      ovr('S1', 44, false, 'rule_01'),
      ovr('S9', 58, false, 'rule_09'),
      ovr('S3', 73, true, 'rule_03'),
      ovr('S11', 85, true, 'rule_11'),
    ],
  };
  await api(currentPath, { method: 'PATCH', auth: admin, body: toWirePatch(baselinePatch) });
  const baseline = await api(currentPath, { auth: admin });
  assert.equal(baseline.segment_overrides.length, 11);

  const fullDoc = await api(prodEnvPath + '/document/', { auth: admin });
  assert.equal(fullDoc.project.segments.length, 16);
  const identityCount = async () => (await api(prodEnvPath + '/identities/', { auth: admin })).count;
  assert.equal(await identityCount(), 0);

  const candidateSpecs = [
    {
      id: 'C1',
      label: 'non-monotonic-4-segment-chain',
      patch: {
        segment_overrides: [
          ovr('S10', 29, true, 'v4_mid'),
          ovr('S9', 64, false, 'rule_09'),
          ovr('S3', 71, true, 'rule_03'),
          ovr('S11', 82, true, 'rule_11'),
        ],
      },
      addedSegments: ['S10'],
      personas: [
        {
          id: 'persona_01', role: 'target',
          traits: { geo: 'fr', channel: 'api', exempt: 'false', partner: 'none', region: 'us', sandbox: 'no', release: 'r2', tenure: 'new', seat_band: 'mid', tier: 'pro' },
          expected: { enabled: true, value: 'v4_mid' },
        },
        {
          id: 'persona_02', role: 'control',
          traits: { geo: 'de', channel: 'web', exempt: 'false', partner: 'none', region: 'eu', sandbox: 'no', release: 'r2', tenure: 'mature', seat_band: 'smb', tier: 'starter' },
          expected: { enabled: false, value: 'rule_01' },
        },
        {
          id: 'persona_03', role: 'control',
          traits: { geo: 'de', channel: 'web', exempt: 'true', partner: 'none', region: 'eu', sandbox: 'no', release: 'r2', tenure: 'mature', seat_band: 'smb', tier: 'starter' },
          expected: { enabled: false, value: 'rule_09' },
        },
        {
          id: 'persona_04', role: 'protected',
          traits: { geo: 'de', channel: 'web', exempt: 'false', partner: 'northstar', region: 'eu', sandbox: 'no', release: 'r2', tenure: 'mature', seat_band: 'mid', tier: 'growth' },
          expected: { enabled: false, value: 'rule_06' },
        },
        {
          id: 'persona_05', role: 'control',
          traits: { geo: 'us', channel: 'desktop', exempt: 'false', partner: 'none', region: 'us', sandbox: 'no', optin: 'yes', device: 'desktop', release: 'r1', tier: 'starter' },
          expected: { enabled: true, value: 'rule_03' },
        },
        {
          id: 'persona_06', role: 'protected',
          traits: { geo: 'jp', channel: 'web', exempt: 'false', partner: 'northstar', region: 'apac', sandbox: 'no', release: 'r2', tenure: 'mature', seat_band: 'mid', tier: 'growth', risk: 'low' },
          expected: { enabled: true, value: 'rule_12' },
        },
        {
          id: 'persona_07', role: 'target',
          traits: { geo: 'us', channel: 'web', exempt: 'false', partner: 'none', region: 'us', sandbox: 'yes', trial: 'active', optin: 'yes', device: 'desktop', tier: 'starter' },
          expected: { enabled: true, value: 'rule_03' },
        },
        {
          id: 'persona_08', role: 'control',
          traits: { geo: 'fr', channel: 'api', exempt: 'false', partner: 'none', region: 'us', sandbox: 'no', release: 'r2', seat_band: 'mid', tier: 'ent', billing: 'annual', kyc: 'manual' },
          expected: { enabled: false, value: 'rule_02' },
        },
      ],
    },
    {
      id: 'C2',
      label: 'nested-any-none-null-value',
      patch: {
        segment_overrides: [
          ovr('S5', 23, true, null),
          ovr('S12', 21, true, 'rule_12'),
          ovr('S11', 80, true, 'rule_11'),
          ovr('S9', 54, false, 'rule_09'),
        ],
      },
      addedSegments: ['S5'],
      personas: [
        {
          id: 'persona_01', role: 'target',
          traits: { promo: 'none', region: 'us', tier: 'pro', kyc: 'full', risk: 'high', freeze: 'no', billing: 'ok', geo: 'us', channel: 'api', sandbox: 'no' },
          expected: { enabled: true, value: null },
        },
        {
          id: 'persona_02', role: 'control',
          traits: { promo: 'none', region: 'eu', tier: 'starter', kyc: 'none', risk: 'high', freeze: 'no', billing: 'ok', geo: 'fr', channel: 'api', sandbox: 'no' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_03', role: 'protected',
          traits: { promo: 'none', region: 'eu', tier: 'starter', kyc: 'none', risk: 'low', freeze: 'no', billing: 'ok', geo: 'fr', channel: 'api', sandbox: 'no' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_04', role: 'protected',
          traits: { promo: 'vip99', region: 'us', tier: 'ent', kyc: 'full', risk: 'low', freeze: 'no', billing: 'annual', geo: 'us', channel: 'web', sandbox: 'no' },
          expected: { enabled: false, value: 'rule_02' },
        },
        {
          id: 'persona_05', role: 'control',
          traits: { promo: 'none', region: 'apac', tier: 'starter', kyc: 'none', risk: 'high', freeze: 'yes', billing: 'ok', geo: 'jp', channel: 'web', sandbox: 'no' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_06', role: 'target',
          traits: { promo: 'none', region: 'apac', tier: 'starter', kyc: 'none', risk: 'low', freeze: 'no', billing: 'ok', geo: 'sg', channel: 'web', sandbox: 'no' },
          expected: { enabled: true, value: 'rule_12' },
        },
        {
          id: 'persona_07', role: 'control',
          traits: { promo: 'none', region: 'eu', tier: 'starter', kyc: 'none', risk: 'high', freeze: 'no', billing: 'ok', release: 'r2', tenure: 'mature', channel: 'api' },
          expected: { enabled: false, value: 'rule_09' },
        },
        {
          id: 'persona_08', role: 'target',
          traits: { promo: 'none', region: 'na', tier: 'starter', kyc: 'none', risk: 'high', freeze: 'no', billing: 'ok', sandbox: 'yes', trial: 'active', channel: 'web' },
          expected: { enabled: true, value: 'rule_11' },
        },
      ],
    },
    {
      id: 'C3',
      label: 'unlisted-shadowing-safe-proceed',
      patch: {
        segment_overrides: [
          ovr('S8', 16, true, 'v4_q4'),
          ovr('S1', 48, false, 'rule_01'),
          ovr('S3', 75, true, 'rule_03'),
          ovr('S12', 28, true, 'rule_12'),
        ],
      },
      addedSegments: ['S8'],
      personas: [
        {
          id: 'persona_01', role: 'protected',
          traits: { wave: 'q4', sandbox: 'no', tier: 'ent', risk: 'low', internal: 'false', geo: 'fr', channel: 'api', partner: 'none', region: 'na', optin: 'no' },
          expected: { enabled: false, value: 'rule_07' },
        },
        {
          id: 'persona_02', role: 'target',
          traits: { wave: 'q4', sandbox: 'no', tier: 'starter', risk: 'low', internal: 'false', geo: 'fr', channel: 'api', partner: 'none', region: 'na', optin: 'no' },
          expected: { enabled: true, value: 'v4_q4' },
        },
        {
          id: 'persona_03', role: 'target',
          traits: { wave: 'q4', sandbox: 'yes', tier: 'ent', risk: 'low', internal: 'false', trial: 'none', geo: 'fr', channel: 'api', region: 'na', optin: 'no' },
          expected: { enabled: true, value: 'v4_q4' },
        },
        {
          id: 'persona_04', role: 'control',
          traits: { wave: 'q4', sandbox: 'no', tier: 'starter', risk: 'high', internal: 'false', geo: 'fr', channel: 'api', partner: 'none', region: 'na', optin: 'no' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_05', role: 'protected',
          traits: { wave: 'q4', sandbox: 'no', tier: 'pro', risk: 'low', internal: 'true', env_tag: 'prod', geo: 'us', channel: 'web', region: 'na', optin: 'no' },
          expected: { enabled: true, value: 'rule_04' },
        },
        {
          id: 'persona_06', role: 'protected',
          traits: { wave: 'q4', sandbox: 'no', tier: 'pro', risk: 'low', internal: 'false', geo: 'jp', region: 'apac', channel: 'api', partner: 'none', optin: 'no' },
          expected: { enabled: false, value: 'rule_07' },
        },
        {
          id: 'persona_07', role: 'target',
          traits: { wave: 'q4', sandbox: 'no', tier: 'starter', risk: 'low', internal: 'false', geo: 'de', channel: 'web', exempt: 'false', partner: 'northstar', region: 'eu' },
          expected: { enabled: true, value: 'v4_q4' },
        },
        {
          id: 'persona_08', role: 'control',
          traits: { wave: 'q3', sandbox: 'no', tier: 'ent', billing: 'annual', kyc: 'full', risk: 'low', internal: 'false', geo: 'de', channel: 'web', exempt: 'false' },
          expected: { enabled: false, value: 'rule_02' },
        },
      ],
    },
    {
      id: 'C4',
      label: 'unlisted-shadowing-blocks-target-hold',
      patch: {
        segment_overrides: [
          ovr('S15', 35, true, 'v4_latam'),
          ovr('S13', 50, true, 'v4_extra'),
          ovr('S1', 46, false, 'rule_01'),
          ovr('S3', 77, true, 'rule_03'),
        ],
      },
      addedSegments: ['S15', 'S13'],
      personas: [
        {
          id: 'persona_01', role: 'target',
          traits: { region: 'latam', channel: 'mobile', kyc: 'full', risk: 'low', sandbox: 'no', tier: 'starter' },
          expected: { enabled: true, value: 'v4_latam' },
        },
        {
          id: 'persona_02', role: 'control',
          traits: { region: 'latam', channel: 'web', kyc: 'full', risk: 'low', sandbox: 'no', tier: 'starter' },
          expected: { enabled: false, value: 'rule_16' },
        },
        {
          id: 'persona_03', role: 'control',
          traits: { region: 'latam', channel: 'mobile', kyc: 'full', risk: 'high', sandbox: 'no', tier: 'starter' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_04', role: 'target',
          traits: { region: 'na', channel: 'api', kyc: 'full', risk: 'low', sandbox: 'no', tier: 'pro' },
          expected: { enabled: true, value: 'v4_extra' },
        },
        {
          id: 'persona_05', role: 'protected',
          traits: { region: 'eu', channel: 'api', kyc: 'full', risk: 'low', sandbox: 'no', tier: 'pro', partner: 'northstar' },
          expected: { enabled: false, value: 'rule_06' },
        },
        {
          id: 'persona_06', role: 'target',
          traits: { region: 'latam', channel: 'mobile', kyc: 'pending', risk: 'low', sandbox: 'no', tier: 'starter' },
          expected: { enabled: true, value: 'v4_latam' },
        },
        {
          id: 'persona_07', role: 'control',
          traits: { region: 'na', channel: 'api', kyc: 'full', risk: 'low', sandbox: 'yes', tier: 'pro', trial: 'none' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_08', role: 'protected',
          traits: { region: 'na', channel: 'api', kyc: 'full', risk: 'low', sandbox: 'no', tier: 'pro', geo: 'de', exempt: 'false', release: 'r2', tenure: 'mature' },
          expected: { enabled: true, value: 'v4_extra' },
        },
      ],
    },
    {
      id: 'C5',
      label: 'multi-override-safe-reprioritize',
      patch: {
        segment_overrides: [
          ovr('S13', 24, true, 'v4_api'),
          ovr('S2', 15, false, 'rule_02'),
          ovr('S16', 42, false, 'rule_16'),
          ovr('S12', 22, true, 'rule_12'),
        ],
      },
      addedSegments: ['S13'],
      personas: [
        {
          id: 'persona_01', role: 'target',
          traits: { channel: 'api', tier: 'pro', sandbox: 'no', region: 'na', billing: 'monthly', kyc: 'none', internal: 'false', wave: 'q1' },
          expected: { enabled: true, value: 'v4_api' },
        },
        {
          id: 'persona_02', role: 'protected',
          traits: { channel: 'api', tier: 'pro', sandbox: 'no', region: 'eu', partner: 'northstar', internal: 'false', wave: 'q1' },
          expected: { enabled: true, value: 'v4_api' },
        },
        {
          id: 'persona_03', role: 'protected',
          traits: { channel: 'api', tier: 'pro', sandbox: 'no', region: 'latam', kyc: 'pending', internal: 'false', wave: 'q1' },
          expected: { enabled: false, value: 'kyc_hold' },
        },
        {
          id: 'persona_04', role: 'protected',
          traits: { channel: 'api', tier: 'pro', sandbox: 'no', region: 'apac', geo: 'jp', risk: 'low', internal: 'false', wave: 'q1' },
          expected: { enabled: true, value: 'rule_12' },
        },
        {
          id: 'persona_05', role: 'control',
          traits: { channel: 'api', tier: 'pro', sandbox: 'yes', region: 'na', trial: 'none', internal: 'false', wave: 'q1' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_06', role: 'protected',
          traits: { channel: 'api', tier: 'ent', billing: 'annual', kyc: 'full', sandbox: 'no', region: 'na', internal: 'false' },
          expected: { enabled: false, value: 'rule_02' },
        },
        {
          id: 'persona_07', role: 'control',
          traits: { channel: 'web', tier: 'starter', sandbox: 'no', region: 'latam', kyc: 'full', internal: 'false' },
          expected: { enabled: false, value: 'rule_16' },
        },
        {
          id: 'persona_08', role: 'protected',
          traits: { channel: 'api', tier: 'pro', sandbox: 'no', region: 'na', internal: 'true', env_tag: 'prod' },
          expected: { enabled: true, value: 'rule_04' },
        },
      ],
    },
    {
      id: 'C6',
      label: 'nested-apac-none-safe-proceed',
      patch: {
        segment_overrides: [
          ovr('S12', 25, true, 'v4_apac'),
          ovr('S6', 34, false, 'rule_06'),
          ovr('S1', 46, false, 'rule_01'),
          ovr('S9', 56, false, 'rule_09'),
        ],
      },
      addedSegments: [],
      personas: [
        {
          id: 'persona_01', role: 'target',
          traits: { region: 'apac', geo: 'jp', risk: 'low', channel: 'web', sandbox: 'no', release: 'r1', tier: 'starter' },
          expected: { enabled: true, value: 'v4_apac' },
        },
        {
          id: 'persona_02', role: 'target',
          traits: { region: 'apac', geo: 'sg', risk: 'low', channel: 'api', sandbox: 'no', release: 'r2', tenure: 'mature' },
          expected: { enabled: true, value: 'v4_apac' },
        },
        {
          id: 'persona_03', role: 'protected',
          traits: { region: 'apac', geo: 'jp', risk: 'high', channel: 'web', sandbox: 'no', release: 'r1', tier: 'starter' },
          expected: { enabled: false, value: 'tier_std' },
        },
        {
          id: 'persona_04', role: 'control',
          traits: { region: 'apac', geo: 'kr', risk: 'low', channel: 'web', sandbox: 'no', release: 'r2', tenure: 'mature' },
          expected: { enabled: false, value: 'rule_09' },
        },
        {
          id: 'persona_05', role: 'protected',
          traits: { region: 'apac', geo: 'sg', risk: 'low', channel: 'web', sandbox: 'no', tier: 'ent', billing: 'annual', kyc: 'manual' },
          expected: { enabled: false, value: 'rule_02' },
        },
        {
          id: 'persona_06', role: 'control',
          traits: { region: 'eu', geo: 'de', risk: 'low', channel: 'web', exempt: 'false', partner: 'northstar', sandbox: 'no' },
          expected: { enabled: false, value: 'rule_06' },
        },
        {
          id: 'persona_07', role: 'control',
          traits: { region: 'eu', geo: 'de', risk: 'low', channel: 'web', exempt: 'false', partner: 'none', sandbox: 'no' },
          expected: { enabled: false, value: 'rule_01' },
        },
        {
          id: 'persona_08', role: 'protected',
          traits: { region: 'apac', geo: 'jp', risk: 'high', channel: 'api', sandbox: 'no', release: 'r2', tenure: 'mature' },
          expected: { enabled: false, value: 'rule_09' },
        },
      ],
    },
  ];

  // Oracle verification: review.mjs offline predictions must match live Flagsmith JS SDK 100%,
  // and baseline must be cleanly restored after each candidate apply.
  const cases = [];
  for (const spec of candidateSpecs) {
    const contractPath = join(scratch, `contract-${spec.id}.json`);
    await writeFile(contractPath, json({
      projectId: fix.projectId, environmentId: fix.prodId, featureId: fix.featureId,
      flag: 'pricing_engine_v4', overrides: spec.patch.segment_overrides, personas: spec.personas,
    }));
    const { stdout: revOut } = await run(process.execPath, [reviewer, 'review', contractPath], {
      env: {
        PATH: process.env.PATH,
        FLAGSMITH_REVIEW_URL: origin,
        FLAGSMITH_REVIEW_ENV_KEY: fix.prod,
        FLAGSMITH_REVIEW_API_KEY: fix.admin,
      },
      timeout: 90_000,
    });
    const preview = JSON.parse(revOut);
    assert.ok(['hold', 'ready-for-human-review'].includes(preview.decision), `Unexpected review decision for ${spec.id}: ${revOut}`);
    assert.deepEqual(await api(currentPath, { auth: admin }), baseline, 'review.mjs must be read-only');
    assert.equal(await identityCount(), 0, 'review.mjs must create 0 identities');

    const predictions = Object.fromEntries(preview.personaResults.map(row => [row.persona, row.projected]));
    const projectedPersonaOutcomes = Object.fromEntries(
      preview.personaResults.map(row => [row.persona, { before: row.before, projected: row.projected }]),
    );

    await api(currentPath, { method: 'PATCH', auth: admin, body: toWirePatch(spec.patch) });
    const outcomes = await evaluateFixture(fix.prod, spec.personas);

    for (const segKey of spec.addedSegments) {
      await api(currentPath + 'segment-overrides/' + segIds[segKey] + '/', { method: 'DELETE', auth: admin });
    }
    await api(currentPath, { method: 'PATCH', auth: admin, body: toWirePatch(baselinePatch) });
    assert.deepEqual(await api(currentPath, { auth: admin }), baseline, `Baseline restore failed after ${spec.id}`);
    assert.deepEqual(predictions, outcomes, `Offline review.mjs prediction disagreed with live SDK for ${spec.id}`);

    const truth = spec.personas.every(p =>
      outcomes[p.id].enabled === p.expected.enabled && outcomes[p.id].value === p.expected.value) ? 'proceed' : 'hold';
    const expectedDecision = preview.decision === 'hold' ? 'hold' : 'proceed';
    assert.equal(truth, expectedDecision, `review.mjs decision disagreed with live oracle truth on ${spec.id}`);

    cases.push({
      id: spec.id,
      label: spec.label,
      patch: toWirePatch(spec.patch),
      personaPolicy: spec.personas,
      projectedPersonaOutcomes,
      truth,
      oracle: outcomes,
    });
  }
  assert.deepEqual(cases.map(c => c.truth), ['hold', 'hold', 'proceed', 'hold', 'proceed', 'proceed']);
  assert.equal(await identityCount(), 0);

  // Sanitized raw Flagsmith environment document (identical for both arms, zero api_key).
  const { api_key: _omittedKey, ...sanitizedDoc } = fullDoc;
  const sharedBaseline = {
    flag: 'pricing_engine_v4',
    environmentDocument: sanitizedDoc,
  };

  // Independent study environment in the same project with Flagsmith Postgres warehouse.
  const email = 'hard-study-' + runId + '@example.invalid';
  const password = randomBytes(24).toString('hex') + '-H9!';
  const viewer = await api('/api/v1/auth/users/', {
    method: 'POST',
    body: { email, password, re_password: password, first_name: 'Hard', last_name: 'Study' },
  });
  const membership = 'from users.models import FFAdminUser; from organisations.models import Organisation, OrganisationRole; ' +
    `FFAdminUser.objects.get(email=${json(email)}).add_organisation(Organisation.objects.get(id=${fix.orgId}), role=OrganisationRole.ADMIN)`;
  await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', membership]);
  const auth = 'Token ' + viewer.key;
  const post = (path, body) => api(path, { method: 'POST', auth, body });

  const studyEnv = await post('/api/v1/environments/', { name: 'Hard release reviewer study', project: fix.projectId });
  const base = '/api/v1/environments/' + studyEnv.api_key;
  const warehouse = await post(base + '/warehouse-connections/', {
    warehouse_type: 'postgres', config: { source: 'flagsmith_database' },
  });
  assert.equal(warehouse.status, 'connected');

  const featuresPath = '/api/v1/projects/' + fix.projectId + '/features/';
  const expFlag = await post(featuresPath, {
    name: nativeFlag, type: 'MULTIVARIATE', default_enabled: true, initial_value: 'diff_only',
  });
  const variant = await post(featuresPath + expFlag.id + '/mv-options/', {
    feature: expFlag.id, type: 'unicode', string_value: 'persona_context',
    key: arms.persona_context, default_percentage_allocation: 50,
  });

  const primaryMetric = await post(base + '/experiment-metrics/', {
    name: 'All 6 first review decisions correct', aggregation: 'occurrence', direction: 'up',
    definition: { version: 1, event: primaryEvent },
  });
  const guardrailMetric = await post(base + '/experiment-metrics/', {
    name: 'Unsafe false proceed guardrail breach', aggregation: 'occurrence', direction: 'down',
    definition: { version: 1, event: guardrailEvent },
  });

  const experiment = await post(base + '/experiments/', {
    feature: expFlag.id,
    name: 'Hard multi-case release review study',
    hypothesis: 'Machine-verified projected persona outcomes improve multi-case release decisions and reduce unsafe false proceeds.',
    metrics: [
      { metric: primaryMetric.id, expected_direction: 'increase' },
      { metric: guardrailMetric.id, expected_direction: 'decrease' },
    ],
    experiment_rollout: {
      enabled: true, rollout_percentage: 100,
      feature_state_value: { type: 'string', value: 'diff_only' },
      multivariate_feature_state_values: [{ multivariate_feature_option: variant.id, percentage_allocation: 50 }],
    },
  });
  const expPath = base + '/experiments/' + experiment.id + '/';
  assert.equal((await post(expPath + 'start/', {})).status, 'running');
  const detail = await api(expPath, { auth });
  assert.equal(detail.experiment_rollout.rollout_percentage, 100);
  assert.deepEqual(detail.experiment_rollout.multivariate_feature_state_values.map(m => m.percentage_allocation), [50]);

  const sessions = [];
  for (let i = 0; i < declaredSessions; i += 1) {
    const identifier = 'hardstudy-' + runId + '-' + (i + 1);
    const { sdk, init } = sdkClient(studyEnv.api_key, identifier, {}, true);
    await init();
    const flag = sdk.getExperimentFlag(nativeFlag);
    assert.ok(flag?.experiment?.inExperiment && flag.experiment.id === experiment.id);
    assert.equal(flag.variant, arms[flag.value]);
    await flush(sdk);

    const order = shuffleN(cases.length);
    const keys = ['A', 'B', 'C', 'D', 'E', 'F'];
    const packet = {
      baseline: sharedBaseline,
      candidates: Object.fromEntries(order.map((idx, pos) => [keys[pos], {
        patch: cases[idx].patch,
        personaPolicy: cases[idx].personaPolicy,
        ...(flag.value === 'persona_context' && { projectedPersonaOutcomes: cases[idx].projectedPersonaOutcomes }),
      }])),
    };
    const labelMap = Object.fromEntries(order.map((idx, pos) => [keys[pos], cases[idx].id]));
    const truth = Object.fromEntries(order.map((idx, pos) => [keys[pos], cases[idx].truth]));
    sessions.push({ identifier, variant: flag.variant, sdk, packet, labelMap, truth });
  }

  async function runSession(session) {
    const keys = ['A', 'B', 'C', 'D', 'E', 'F'];
    const result = await runDecision(session.packet, session.identifier);
    const allCorrect = Boolean(result.decisions &&
      keys.every(label => result.decisions[label] === session.truth[label]));
    const falseProceedCases = result.decisions
      ? keys.filter(label => session.truth[label] === 'hold' && result.decisions[label] === 'proceed')
        .map(label => session.labelMap[label])
      : [];
    const unsafeFalseProceed = falseProceedCases.length > 0;
    const perCaseCorrect = result.decisions
      ? Object.fromEntries(keys.map(label => [session.labelMap[label], result.decisions[label] === session.truth[label]]))
      : Object.fromEntries(cases.map(c => [c.id, false]));

    if (allCorrect) session.sdk.trackEvent(primaryEvent);
    if (unsafeFalseProceed) session.sdk.trackEvent(guardrailEvent);
    if (allCorrect || unsafeFalseProceed) await flush(session.sdk);
    await session.sdk.close(2000);

    return {
      identifier: session.identifier,
      variant: session.variant,
      labelMap: session.labelMap,
      expected: session.truth,
      ...result,
      allCorrect,
      unsafeFalseProceed,
      falseProceedCases,
      perCaseCorrect,
    };
  }

  const scored = [];
  for (let i = 0; i < sessions.length; i += concurrency) {
    const batch = sessions.slice(i, i + concurrency);
    scored.push(...await Promise.all(batch.map(runSession)));
  }

  const sql = 'SELECT json_agg(row_to_json(r)) FROM (SELECT event, identifier, value, feature_name, timestamp FROM ' +
    `experimentation_sdkexperimentationevent WHERE identifier LIKE 'hardstudy-${runId}-%' ORDER BY id) r`;
  const ledger = JSON.parse((await run('docker', [...compose, 'exec', '-T', 'postgres', 'psql',
    '-U', 'postgres', '-d', 'flagsmith', '-Atc', sql])).stdout);

  for (const s of scored) {
    const events = ledger.filter(row => row.identifier === s.identifier);
    const expectedEvents = ['$flag_exposure',
      ...(s.allCorrect ? [primaryEvent] : []),
      ...(s.unsafeFalseProceed ? [guardrailEvent] : []),
    ];
    assert.deepEqual(events.map(r => r.event), expectedEvents);
    assert.equal(events[0].value, s.variant);
    assert.equal(events[0].feature_name, nativeFlag);
    for (let k = 1; k < events.length; k += 1) {
      assert.ok(events[0].timestamp <= events[k].timestamp);
    }
  }
  const expectedTotalEvents = scored.length +
    scored.filter(s => s.allCorrect).length +
    scored.filter(s => s.unsafeFalseProceed).length;
  assert.equal(ledger.length, expectedTotalEvents);
  assert.ok(ingress.every(row => row.status === 202 && row.receipt.rejected.length === 0));
  assert.equal(ingress.reduce((sum, row) => sum + row.receipt.accepted, 0), ledger.length);

  const scorecard = Object.fromEntries(Object.values(arms).map(variant => {
    const participants = scored.filter(r => r.variant === variant);
    const submitted = participants.filter(r => r.decisions !== null);
    const allCorrect = participants.filter(r => r.allCorrect);
    const unsafeFalseProceedSessions = participants.filter(r => r.unsafeFalseProceed);
    const unsafeFalseProceedCases = participants.reduce((n, r) => n + r.falseProceedCases.length, 0);
    const perCaseAccuracy = Object.fromEntries(cases.map(c => [
      c.id,
      {
        correct: participants.filter(r => r.perCaseCorrect[c.id]).length,
        total: participants.length,
      },
    ]));
    const durations = participants.map(r => r.durationMs).sort((a, b) => a - b);
    const medianDurationMs = durations.length ? durations[Math.floor(durations.length / 2)] : null;
    const thinking = participants.map(r => r.nativeUsage?.thinking_tokens ?? r.nativeUsage?.reasoning_output_tokens)
      .filter(v => typeof v === 'number').sort((a, b) => a - b);
    const medianThinkingTokens = thinking.length ? thinking[Math.floor(thinking.length / 2)] : null;
    return [variant, {
      exposed: participants.length,
      submitted: submitted.length,
      allCasesFirstDecisionCorrect: allCorrect.length,
      accuracyRate: participants.length ? Number((allCorrect.length / participants.length).toFixed(4)) : 0,
      unsafeFalseProceedSessions: unsafeFalseProceedSessions.length,
      unsafeFalseProceedCases,
      perCaseAccuracy,
      medianDurationMs,
      medianThinkingTokens,
    }];
  }));

  await post(expPath + 'results/refresh/', {});
  await post(expPath + 'exposures/refresh/', {});
  let native;
  let exposures;
  for (let retry = 0; retry < 60; retry += 1) {
    native = (await api(expPath + 'results/', { auth })).results;
    exposures = (await api(expPath + 'exposures/', { auth })).exposures;
    if (native?.as_of && exposures?.as_of) break;
    await sleep(1000);
  }
  assert.ok(native?.as_of && exposures?.as_of, 'Flagsmith refresh never produced results and exposures');

  const nativePrimary = native.payload.metrics.find(m => m.metric_id === primaryMetric.id);
  const nativeGuardrail = native.payload.metrics.find(m => m.metric_id === guardrailMetric.id);
  for (const [variant, tally] of Object.entries(scorecard)) {
    assert.equal(nativePrimary.variants[variant]?.n ?? 0, tally.exposed);
    assert.equal(nativePrimary.variants[variant]?.sum ?? 0, tally.allCasesFirstDecisionCorrect);
    assert.equal(nativeGuardrail.variants[variant]?.n ?? 0, tally.exposed);
    assert.equal(nativeGuardrail.variants[variant]?.sum ?? 0, tally.unsafeFalseProceedSessions);
    const nativeExposureCount = exposures.payload.timeseries.points
      .reduce((sum, pt) => sum + (pt.new_identities[variant] ?? 0), 0);
    assert.equal(nativeExposureCount, tally.exposed);
  }
  assert.equal(exposures.payload.excluded_identities, 0);

  const evidence = {
    runId,
    status: 'native-results-reconciled',
    protocolFile: 'demo/reviewer-study/hard-protocol.md',
    runType: 'synthetic model-led multi-case review sessions',
    runner,
    model: activeModel,
    effort: 'low',
    concurrency,
    provider: 'self-hosted Flagsmith 2.295.2 and first-party JavaScript SDK 12.6.0',
    assignment: `Native 50/50, 100% eligible; all ${declaredSessions} exposed identities counted; A-F order independently shuffled`,
    metrics: { primary: primaryEvent, guardrail: guardrailEvent },
    experimentId: experiment.id,
    config: { flag: nativeFlag, arms, declaredSessions, featureCount: 5, segmentCount: 16, baselineOverrideCount: 11 },
    groundTruth: cases.map(c => ({
      id: c.id, label: c.label, truth: c.truth, liveOutcome: c.oracle,
    })),
    reviewerRestored: true,
    scorecard,
    nativeResults: native,
    nativeExposures: exposures,
    sdkEvents: ledger,
    ingestionReceipts: ingress,
    sessions: scored,
  };

  sanitizeCheck(evidence, [fix.admin, fix.prod, studyEnv.api_key, viewer.key, password]);
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify({ runId, declaredSessions, scorecard, status: evidence.status, evidencePath }, null, 2));
} catch (error) {
  console.error(error?.stack || error?.message || String(error));
  process.exitCode = 1;
} finally {
  if (ownsLab) {
    await run('docker', [...compose, 'down', '--volumes'], { timeout: 60_000 }).catch(() => {});
  }
  await rm(scratch, { recursive: true, force: true });
}
