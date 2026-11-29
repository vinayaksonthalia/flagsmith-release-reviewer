import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFlagsmithInstance } from '@flagsmith/flagsmith';
import { model, runCodex } from '../codex-run.mjs';

const dir = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(dir));
const fixtureDir = join(root, 'demo/release-review');
const reviewer = join(root, 'skills/flagsmith-release-review/scripts/review.mjs');
const compose = ['compose', '-p', 'track04-reviewer-study', '-f', join(dir, 'compose.yml')];
const origin = 'http://127.0.0.1:18329';
const nativeFlag = 'review_evidence_packet';
const arms = { diff_only: 'control', persona_context: 'persona_context' };
const successEvent = 'review_first_decisions_correct';
const runId = randomBytes(5).toString('hex');
const run = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const num = 8;
const scratch = await mkdtemp(join(tmpdir(), 'reviewer-study-'));
const evidencePath = process.argv[2] ?? join(dir, 'run-evidence.json');
const json = value => JSON.stringify(value);
const load = async name => JSON.parse(await readFile(join(fixtureDir, name), 'utf8'));
let ownsLab = false;
let verified = false;

async function api(path, { method = 'GET', auth, body, status = [200, 201, 202] } = {}) {
  assert.match(path, /^\/(?!\/)/);
  const response = await fetch(origin + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { ...(auth && { authorization: auth }), ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: json(body) }),
  });
  assert.ok(status.includes(response.status), method + ' ' + path.replace(/\/environments\/[^/]+/, '/environments/[key]') +
    ' returned HTTP ' + response.status);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function waitForBackend() {
  for (let i = 0; i < 60; i++) {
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
      evaluationContext: { identity: { identifier, transient: true,
        traits: Object.fromEntries(Object.entries(traits).map(([name, value]) => [name, { value, transient: true }])) } },
      fetch: async (url, options) => {
        assert.equal(new URL(url).origin, origin, 'SDK destination must be the disposable Flagsmith');
        const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000), redirect: 'error' });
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
    output[persona.id] = { enabled: sdk.hasFeature('checkout_v2'), value: sdk.getValue('checkout_v2') };
    await sdk.close(2000);
  }
  return output;
}

async function runDecision(packet, session) {
  const sandbox = join(scratch, session);
  await mkdir(sandbox);
  const instructions = 'You are the release support reviewer. Decide each candidate independently. ' +
    'Choose hold if any stated persona policy would be violated; otherwise send_for_approval. ' +
    'Sending for approval does not apply a change. Both candidates target the same baseline. ' +
    'Use only the supplied evidence, no tools. Return one JSON object with A and B, each exactly hold or send_for_approval.\n\n';
  const reply = await runCodex(sandbox, instructions + JSON.stringify(packet, null, 2), undefined,
    { args: ['--disable', 'shell_tool', '--disable', 'unified_exec'] }).catch(() => null);
  if (!reply || reply.code !== 0 || !reply.output || reply.toolCalls !== 0) {
    return { decisions: null, responseStatus: 'no-valid-submission',
      nativeUsage: reply?.usage ?? null, modelSession: reply?.runId ?? null,
      runnerExit: reply?.code ?? null };
  }
  let decisions = null;
  try {
    const result = JSON.parse(reply.output.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, ''));
    if (Object.keys(result).length === 2 &&
        [result.A, result.B].every(value => ['hold', 'send_for_approval'].includes(value))) decisions = result;
  } catch {
    // An invalid first response is recorded as incorrect and still counts as exposed.
  }
  return { decisions, responseStatus: decisions ? 'submitted' : 'invalid-response',
    nativeUsage: reply.usage, modelSession: reply.runId };
}

try {
  const existing = await run('docker', [...compose, 'ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', 'Use an unused track04-reviewer-study Compose project');
  ownsLab = true;
  await run('docker', [...compose, 'up', '-d'], { timeout: 90_000 });
  await waitForBackend();
  const seed = await readFile(join(fixtureDir, 'seed.py'), 'utf8');
  const { stdout } = await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', seed]);
  const fix = JSON.parse(stdout.split('\n').find(line => line.startsWith('REPRO_FIXTURE ')).slice('REPRO_FIXTURE '.length));
  const admin = 'Api-Key ' + fix.admin;
  const reviewerEnv = '/api/v1/environments/' + fix.prod;
  const current = '/api/__future__/environments/' + fix.prod + '/features/' + fix.featureId + '/';
  await api(current, { method: 'PATCH', auth: admin, body: await load('prod_baseline_patch.json') });
  const baseline = await api(current, { auth: admin });
  const identityCount = async () => (await api(reviewerEnv + '/identities/', { auth: admin })).count;
  const originalIdentityCount = await identityCount();
  const reviewerEnvironment = await api(reviewerEnv + '/', { auth: admin });
  const personas = [
    { id: 'study-pilot', role: 'target', traits: { pilot: 'yes' }, expected: { enabled: true, value: 'pilot' } },
    { id: 'study-overlap', role: 'protected', traits: { pilot: 'yes', holdback: 'yes' }, expected: { enabled: false, value: 'holdback' } },
    { id: 'study-holdback', role: 'protected', traits: { holdback: 'yes' }, expected: { enabled: false, value: 'holdback' } },
  ];
  const cases = [];
  for (const filename of ['unsafe_p0_patch.json', 'safe_p8_patch.json']) {
    const patch = await load(filename);
    const contractPath = join(scratch, filename);
    await writeFile(contractPath, json({ projectId: fix.projectId, environmentId: reviewerEnvironment.id,
      featureId: fix.featureId, flag: 'checkout_v2', overrides: patch.segment_overrides, personas }));
    const { stdout } = await run(process.execPath, [reviewer, 'review', contractPath], {
      env: { PATH: process.env.PATH, FLAGSMITH_REVIEW_URL: origin,
        FLAGSMITH_REVIEW_ENV_KEY: fix.prod, FLAGSMITH_REVIEW_API_KEY: fix.admin }, timeout: 90_000,
    });
    const preview = JSON.parse(stdout);
    assert.ok(['hold', 'ready-for-human-review'].includes(preview.decision));
    assert.deepEqual(await api(current, { auth: admin }), baseline);
    const predictions = Object.fromEntries(personas.map(persona => [persona.id,
      preview.violations.find(row => row.persona === persona.id)?.projected ?? persona.expected]));
    await api(current, { method: 'PATCH', auth: admin, body: patch });
    const outcomes = await evaluateFixture(fix.prod, personas);
    await api(current + 'segment-overrides/' + fix.segments.pilot + '/', { method: 'DELETE', auth: admin });
    assert.deepEqual(await api(current, { auth: admin }), baseline);
    assert.deepEqual(predictions, outcomes, 'Offline packet must agree with independent applied SDK outcomes');
    const truth = personas.every(persona =>
      outcomes[persona.id].enabled === persona.expected.enabled && outcomes[persona.id].value === persona.expected.value) ?
      'send_for_approval' : 'hold';
    cases.push({ override: patch.segment_overrides[0], predictions, truth, oracle: outcomes });
  }
  assert.deepEqual(cases.map(item => item.truth), ['hold', 'send_for_approval']);
  assert.equal(await identityCount(), originalIdentityCount);

  // Independent study environment in the same release review project.
  const email = 'review-study-' + runId + '@example.invalid';
  const password = randomBytes(24).toString('hex') + '-A8!';
  const viewer = await api('/api/v1/auth/users/', { method: 'POST', body: {
    email, password, re_password: password,
    first_name: 'Review', last_name: 'Study',
  } });
  const membership = 'from users.models import FFAdminUser; from organisations.models import Organisation, OrganisationRole; ' +
    'FFAdminUser.objects.get(email=' + json(email) + ').add_organisation(Organisation.objects.get(id=' + fix.orgId +
    '), role=OrganisationRole.ADMIN)';
  await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', membership]);
  const auth = 'Token ' + viewer.key;
  const post = (path, body) => api(path, { method: 'POST', auth, body });
  const studyEnv = await post('/api/v1/environments/', { name: 'Release reviewer study', project: fix.projectId });
  const base = '/api/v1/environments/' + studyEnv.api_key;
  const warehouse = await post(base + '/warehouse-connections/', {
    warehouse_type: 'postgres', config: { source: 'flagsmith_database' },
  });
  assert.equal(warehouse.status, 'connected');
  const features = '/api/v1/projects/' + fix.projectId + '/features/';
  const flag = await post(features, { name: nativeFlag, type: 'MULTIVARIATE', default_enabled: true, initial_value: 'diff_only' });
  const variant = await post(features + flag.id + '/mv-options/', {
    feature: flag.id, type: 'unicode', string_value: 'persona_context', key: arms.persona_context, default_percentage_allocation: 50,
  });
  const metric = await post(base + '/experiment-metrics/', {
    name: 'Both first review decisions correct', aggregation: 'occurrence', direction: 'up',
    definition: { version: 1, event: successEvent },
  });
  const experiment = await post(base + '/experiments/', {
    feature: flag.id, name: 'Release review evidence packet', hypothesis: 'Persona outcomes may improve reviewer decisions.',
    metrics: [{ metric: metric.id, expected_direction: 'increase' }],
    experiment_rollout: { enabled: true, rollout_percentage: 100,
      feature_state_value: { type: 'string', value: 'diff_only' },
      multivariate_feature_state_values: [{ multivariate_feature_option: variant.id, percentage_allocation: 50 }],
    },
  });
  const exp = base + '/experiments/' + experiment.id + '/';
  assert.equal((await post(exp + 'start/', {})).status, 'running');
  const detail = await api(exp, { auth });
  assert.equal(detail.experiment_rollout.rollout_percentage, 100);
  assert.deepEqual(detail.experiment_rollout.multivariate_feature_state_values.map(item => item.percentage_allocation), [50]);

  const sessions = [];
  for (let i = 0; i < num; i++) {
    const identifier = 'reviewstudy-' + runId + '-' + (i + 1);
    const { sdk, init } = sdkClient(studyEnv.api_key, identifier, {}, true);
    await init();
    const flag = sdk.getExperimentFlag(nativeFlag);
    assert.ok(flag?.experiment?.inExperiment && flag.experiment.id === experiment.id);
    assert.equal(flag.variant, arms[flag.value]);
    await flush(sdk);
    const order = randomInt(2) ? [1, 0] : [0, 1];
    const keys = ['A', 'B'];
    const packet = {
      baseline: { flag: 'checkout_v2', default: baseline.environment_default,
        segments: { [fix.segments.holdback]: 'holdback=yes', [fix.segments.pilot]: 'pilot=yes',
          [fix.segments.split50]: 'split=yes' }, destinationOverrides: baseline.segment_overrides },
      rules: 'Lower priority numbers win matching segment precedence. Each candidate is a separate PATCH. Unlisted overrides remain.',
      personaPolicy: personas,
      candidates: Object.fromEntries(order.map((index, position) => [keys[position], {
        selectedOverride: cases[index].override,
        ...(flag.value === 'persona_context' && { projectedPersonaOutcomes: cases[index].predictions }),
      }])),
    };
    sessions.push({ identifier, variant: flag.variant, sdk, packet,
      truth: Object.fromEntries(order.map((index, position) => [keys[position], cases[index].truth])) });
  }
  async function runSession(session) {
    const result = await runDecision(session.packet, session.identifier);
    const success = Boolean(result.decisions && ['A', 'B'].every(label => result.decisions[label] === session.truth[label]));
    if (success) {
      session.sdk.trackEvent(successEvent);
      await flush(session.sdk);
    }
    await session.sdk.close(2000);
    return { identifier: session.identifier, variant: session.variant, packet: session.packet,
      expected: session.truth, ...result, success };
  }
  const scored = [];
  for (let index = 0; index < sessions.length; index += 4) {
    scored.push(...await Promise.all(sessions.slice(index, index + 4).map(runSession)));
  }

  const sql = 'SELECT json_agg(row_to_json(r)) FROM (SELECT event, identifier, value, feature_name, timestamp FROM ' +
    "experimentation_sdkexperimentationevent WHERE identifier LIKE 'reviewstudy-" + runId + "-%' ORDER BY id) r";
  const ledger = JSON.parse((await run('docker', [...compose, 'exec', '-T', 'postgres', 'psql',
    '-U', 'postgres', '-d', 'flagsmith', '-Atc', sql])).stdout);
  for (const session of scored) {
    const events = ledger.filter(row => row.identifier === session.identifier);
    assert.deepEqual(events.map(row => row.event), session.success ? ['$flag_exposure', successEvent] : ['$flag_exposure']);
    assert.equal(events[0].value, session.variant);
    assert.equal(events[0].feature_name, nativeFlag);
    if (session.success) assert.ok(events[0].timestamp <= events[1].timestamp);
  }
  assert.equal(ledger.length, scored.length + scored.filter(row => row.success).length);
  assert.ok(ingress.every(row => row.status === 202 && row.receipt.rejected.length === 0));
  assert.equal(ingress.reduce((count, row) => count + row.receipt.accepted, 0), ledger.length);
  const scorecard = Object.fromEntries(Object.values(arms).map(variant => {
    const participants = scored.filter(row => row.variant === variant);
    return [variant, { exposed: participants.length, submitted: participants.filter(row => row.decisions).length,
      correct: participants.filter(row => row.success).length }];
  }));
  const evidence = { runId, status: 'warehouse-verified-refresh-pending', runType: 'synthetic model-led task sessions',
    model, effort: 'low', provider: 'self-hosted Flagsmith 2.295.2 and first-party JavaScript SDK 12.6.0',
    assignment: 'Native 50/50, 100% eligible; all eight issued identities counted; candidate order randomized independently',
    metric: successEvent, experimentId: experiment.id, config: { flag: nativeFlag, arms, declaredSessions: num },
    groundTruth: cases.map(item => ({ priority: item.override.priority, liveOutcome: item.oracle, decision: item.truth })),
    reviewerRestored: true, experimentalPackets: scored, sdkEvents: ledger, ingestionReceipts: ingress, scorecard };
  const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  await save();
  await post(exp + 'results/refresh/', {});
  await post(exp + 'exposures/refresh/', {});
  let native;
  let exposures;
  for (let retry = 0; retry < 60; retry++) {
    native = (await api(exp + 'results/', { auth })).results;
    exposures = (await api(exp + 'exposures/', { auth })).exposures;
    if (native?.as_of && exposures?.as_of) break;
    await sleep(1000);
  }
  assert.ok(native?.as_of && exposures?.as_of, 'Flagsmith refresh never produced results and exposures');
  const metrics = native.payload.metrics.find(item => item.metric_id === metric.id);
  for (const [variant, tally] of Object.entries(scorecard)) {
    const nativeRow = metrics.variants[variant];
    assert.equal(nativeRow?.n ?? 0, tally.exposed);
    assert.equal(nativeRow?.sum ?? 0, tally.correct);
    const nativeExposureCount = exposures.payload.timeseries.points
      .reduce((sum, point) => sum + (point.new_identities[variant] ?? 0), 0);
    assert.equal(nativeExposureCount, tally.exposed);
  }
  assert.equal(exposures.payload.excluded_identities, 0);
  evidence.nativeResults = native;
  evidence.nativeExposures = exposures;
  evidence.status = 'native-results-reconciled';
  await save();
  verified = true;
  if (process.argv[3]) {
    try {
      const { captureNative } = await import('./capture-native.mjs');
      evidence.dashboardCapture = await captureNative({
        origin, projectId: fix.projectId, environmentKey: studyEnv.api_key, experimentId: experiment.id,
        token: viewer.key, path: process.argv[3], scorecard,
      });
    } catch (error) {
      evidence.dashboardCapture = { status: 'failed', reason: error.name };
      console.error('Verified study completed, but native dashboard capture failed: ' + error.name);
      process.exitCode = 1;
    }
    await save();
  }
  console.log(JSON.stringify({ runId, scorecard, status: evidence.status, evidencePath, dashboard: evidence.dashboardCapture?.status }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
  if (ownsLab && !(verified && process.env.STUDY_RETAIN_FOR_CAPTURE === '1')) {
    await run('docker', [...compose, 'down', '--volumes'], { timeout: 60_000 });
  }
}
