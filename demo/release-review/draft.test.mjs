import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFlagsmithInstance } from '@flagsmith/flagsmith/isomorphic';
import { localDocker, serverVersion } from '../../skills/flagsmith-release-review/scripts/runtime.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));
const reviewScript = join(root, 'skills/flagsmith-release-review/scripts/review.mjs');
const composeFile = join(root, 'demo/reviewer/compose.yml');

async function pickFreePort() {
  if (process.env.TRACK04_DRAFT_TEST_PORT) {
    assert.match(process.env.TRACK04_DRAFT_TEST_PORT, /^(?:18[3-9][0-9]{2}|19[0-9]{3})$/,
      'Choose a disposable lab port from 18300 through 19999');
    return process.env.TRACK04_DRAFT_TEST_PORT;
  }
  for (let candidate = 18355; candidate < 18450; candidate += 1) {
    const free = await new Promise(resolve => {
      const probe = createNetServer();
      probe.once('error', () => resolve(false));
      probe.listen(candidate, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return String(candidate);
  }
  throw new Error('No free port in 18355-18449');
}

let port;
let host;
let project;

let docker;
let compose;
let ownsProject = false;
let scratch;
let fixture;
let fixtureEnv;

const lab = (args, timeout) => run('docker', [...compose, ...args], { env: docker.env, timeout });

async function runReviewer(args, extraEnv = {}) {
  try {
    const { stdout } = await run(process.execPath, [reviewScript, ...args], {
      env: { PATH: process.env.PATH, DOCKER_HOST: docker.args[1], ...fixtureEnv, ...extraEnv },
      timeout: 90_000,
    });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    if (error.code !== 2) throw error;
    return { code: 2, json: JSON.parse(error.stdout) };
  }
}

async function api(path, method = 'GET', body) {
  const response = await fetch(host + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: {
      authorization: 'Api-Key ' + fixture.admin,
      'content-type': 'application/json',
      connection: 'close',
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  assert.ok(response.ok, `API ${method} ${path} returned ${response.status}`);
  if (response.status === 204) return null;
  return response.json();
}

async function evalSdk(identifier, traits) {
  const sdk = createFlagsmithInstance();
  await sdk.init({
    environmentID: fixture.prod,
    api: host + '/api/v1/',
    evaluationContext: {
      identity: {
        identifier,
        transient: true,
        traits: Object.fromEntries(Object.entries(traits).map(([k, v]) => [k, { value: v, transient: true }])),
      },
    },
  });
  return { enabled: sdk.hasFeature('pricing_tier_v2'), value: sdk.getValue('pricing_tier_v2') };
}

const seedCode = `
import json
from api_keys.models import MasterAPIKey
from environments.models import Environment
from features.feature_types import MULTIVARIATE, STANDARD
from features.models import Feature
from features.multivariate.models import MultivariateFeatureOption
from organisations.models import Organisation
from projects.models import Project
from segments.models import Condition, Segment, SegmentRule

org = Organisation.objects.create(name="Draft Test Lab")
project = Project.objects.create(name="Pricing Draft Lab", organisation=org)
staging = Environment.objects.create(
    name="Staging", project=project,
    use_identity_composite_key_for_hashing=True,
    use_identity_overrides_in_local_eval=True,
)
prod = Environment.objects.create(
    name="Prod", project=project,
    use_identity_composite_key_for_hashing=True,
    use_identity_overrides_in_local_eval=True,
)
pricing = Feature.objects.create(
    name="pricing_tier_v2", project=project, type=MULTIVARIATE,
    initial_value="base", default_enabled=False,
)
opt_pro = MultivariateFeatureOption.objects.create(
    feature=pricing, key="pro", string_value="pro", default_percentage_allocation=0,
)
opt_ent = MultivariateFeatureOption.objects.create(
    feature=pricing, key="enterprise", string_value="enterprise", default_percentage_allocation=0,
)
shipping = Feature.objects.create(
    name="shipping_promo", project=project, type=STANDARD,
    initial_value="none", default_enabled=False,
)
def make_seg(name, prop, val):
    seg = Segment.objects.create(
        name=name, project=project,
        rules_data=[{"type": "ALL", "conditions": [{"operator": "EQUAL", "property": prop, "value": val, "description": None}], "rules": []}],
    )
    rule = SegmentRule.objects.create(segment=seg, type="ALL")
    Condition.objects.create(rule=rule, operator="EQUAL", property=prop, value=val)
    return seg.id

vip = make_seg("vip_cohort", "tier", "vip")
frozen = make_seg("frozen_region", "region", "frozen")
_, admin_key = MasterAPIKey.objects.create_key(name="Draft Admin", organisation=org)
print("DRAFT_FIXTURE " + json.dumps({
    "projectId": project.id,
    "envId": prod.id,
    "prod": prod.api_key,
    "admin": admin_key,
    "pricingId": pricing.id,
    "shippingId": shipping.id,
    "variants": sorted([opt_pro.id, opt_ent.id]),
    "segments": {"vip_cohort": vip, "frozen_region": frozen},
}))
`;

before(async () => {
  port = await pickFreePort();
  host = 'http://127.0.0.1:' + port;
  project = 'p1-draft-test-' + port;
  docker = await localDocker();
  compose = [...docker.args, 'compose', '-p', project, '-f', composeFile];
  scratch = await mkdtemp(join(tmpdir(), 'flagsmith-draft-test-'));

  const existing = await lab(['ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', `Expected unused Compose project ${project}`);
  ownsProject = true;
  await run('docker', [...compose, 'up', '-d'], {
    env: { ...docker.env, TRACK04_REVIEW_PORT: port },
    timeout: 90_000,
  });

  let healthy = false;
  for (let i = 0; i < 60 && !healthy; i += 1) {
    healthy = await fetch(host + '/health', { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false);
    if (!healthy) await new Promise(r => setTimeout(r, 1000));
  }
  assert.ok(healthy, 'Disposable Flagsmith failed health check');

  const seeded = await lab(['exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', seedCode], 30_000);
  fixture = JSON.parse(seeded.stdout.split('\n').find(l => l.startsWith('DRAFT_FIXTURE ')).slice('DRAFT_FIXTURE '.length));
  fixtureEnv = {
    FLAGSMITH_REVIEW_URL: host,
    FLAGSMITH_REVIEW_ENV_KEY: fixture.prod,
    FLAGSMITH_REVIEW_API_KEY: fixture.admin,
    FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER: project + '-flagsmith-1',
  };

  await api(`/api/__future__/environments/${fixture.prod}/features/${fixture.pricingId}/`, 'PATCH', {
    segment_overrides: [{
      segment: { id: fixture.segments.frozen_region },
      priority: 4,
      enabled: false,
      value: { type: 'string', value: 'frozen-hold' },
      variants: fixture.variants.map(id => ({ id, weight: 0 })),
    }],
  });
});

after(async () => {
  try {
    if (ownsProject) await lab(['down', '--volumes'], 60_000);
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
});

test('draft resolves unambiguous multivariate and standard targets read-only', async () => {
  const beforeIdentities = (await api(`/api/v1/environments/${fixture.prod}/identities/`)).count;
  const mv = await runReviewer(['draft', '--env', 'Prod', '--flag', 'pricing_tier_v2', '--segment', 'vip_cohort']);
  assert.equal(mv.code, 0);
  assert.equal(mv.json.decision, 'draft-incomplete');
  assert.equal(mv.json.projectId, fixture.projectId);
  assert.equal(mv.json.environmentId, fixture.envId);
  assert.equal(mv.json.featureId, fixture.pricingId);
  assert.equal(mv.json.flag, 'pricing_tier_v2');
  assert.deepEqual(mv.json.variants, fixture.variants.map(id => ({ id, weight: 0 })));
  assert.deepEqual(mv.json.currentPriorities, [{
    segment: { id: fixture.segments.frozen_region, name: 'frozen_region' },
    priority: 4,
    enabled: false,
    value: { type: 'string', value: 'frozen-hold' },
  }]);
  assert.deepEqual(mv.json.segments, [{
    id: fixture.segments.vip_cohort,
    name: 'vip_cohort',
    currentPriority: null,
  }]);
  assert.deepEqual(mv.json.contract.overrides, [{
    segment: { id: fixture.segments.vip_cohort },
    priority: null,
    enabled: null,
    value: { type: '__REQUIRED__', value: null },
    variants: fixture.variants.map(id => ({ id, weight: 0 })),
  }]);
  assert.equal(mv.json.contract.personas[0].id, null);
  assert.equal(mv.json.contract.personas[0].expected, null);

  const std = await runReviewer(['draft', '--flag', 'shipping_promo', '--segment', 'frozen_region']);
  assert.equal(std.code, 0);
  assert.deepEqual(std.json.variants, []);
  assert.deepEqual(std.json.contract.overrides[0].variants, []);

  const afterIdentities = (await api(`/api/v1/environments/${fixture.prod}/identities/`)).count;
  assert.equal(afterIdentities, beforeIdentities);
});

test('draft refuses missing or mismatched targets cleanly', async () => {
  assert.deepEqual(await runReviewer(['draft', '--segment', 'vip_cohort']),
    { code: 2, json: { decision: 'unsupported', reason: 'flag-target-required' } });
  assert.deepEqual(await runReviewer(['draft', '--flag', 'pricing_tier_v2']),
    { code: 2, json: { decision: 'unsupported', reason: 'segment-target-required' } });
  assert.deepEqual(await runReviewer(['draft', '--flag', 'missing_flag', '--segment', 'vip_cohort']),
    { code: 2, json: { decision: 'unsupported', reason: 'flag-not-found' } });
  assert.deepEqual(await runReviewer(['draft', '--flag', 'pricing_tier_v2', '--segment', 'missing_seg']),
    { code: 2, json: { decision: 'unsupported', reason: 'segment-not-found' } });
  assert.deepEqual(await runReviewer(['draft', '--env', 'NoEnv', '--flag', 'pricing_tier_v2', '--segment', 'vip_cohort']),
    { code: 2, json: { decision: 'unsupported', reason: 'environment-not-found' } });
  assert.deepEqual(await runReviewer(['draft', '--env', 'Staging', '--flag', 'pricing_tier_v2', '--segment', 'vip_cohort']),
    { code: 2, json: { decision: 'unsupported', reason: 'environment-scope-mismatch' } });
  assert.deepEqual(await runReviewer(['draft', '--flag', 'pricing_tier_v2', '--segment', 'vip_cohort', '--segment', String(fixture.segments.vip_cohort)]),
    { code: 2, json: { decision: 'unsupported', reason: 'duplicate-segment' } });
});

test('draft refuses ambiguous targets and incomplete environment searches', async t => {
  let repeatPage = false;
  const server = createServer((req, res) => {
    const json = body => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/version/') return json({ image_tag: serverVersion, is_saas: false });
    if (req.url === '/api/v1/environments/mock-env-key/') {
      return json({
        id: 2, name: 'Prod', api_key: 'mock-env-key', project: 1,
        use_v2_feature_versioning: false, use_identity_composite_key_for_hashing: true,
        hide_sensitive_data: false, is_creating: false,
      });
    }
    if (req.url === '/api/v1/environments/?project=1&page_size=100') {
      return json({
        next: repeatPage ? 'http://localhost/api/v1/environments/?project=1&page_size=100' : null,
        results: repeatPage ? [{ id: 2, name: 'Prod' }] : [{ id: 2, name: 'Prod' }, { id: 3, name: 'Prod' }],
      });
    }
    if (req.url === '/api/v1/environments/mock-env-key/document/') {
      return json({
        id: 2, api_key: 'mock-env-key', use_identity_composite_key_for_hashing: true,
        hide_disabled_flags: false,
        project: {
          id: 1, hide_disabled_flags: false, server_key_only_feature_ids: [],
          segments: [
            { id: 10, name: 'dup_seg', rules: [], feature_states: [] },
            { id: 11, name: 'dup_seg', rules: [], feature_states: [] },
            { id: 12, name: 'unique_seg', rules: [], feature_states: [] },
          ],
        },
        feature_states: [
          { feature: { id: 1, name: 'dup_flag', type: 'STANDARD' }, multivariate_feature_state_values: [] },
          { feature: { id: 2, name: 'dup_flag', type: 'STANDARD' }, multivariate_feature_state_values: [] },
          { feature: { id: 3, name: 'unique_flag', type: 'STANDARD' }, multivariate_feature_state_values: [] },
        ],
      });
    }
    return res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });

  const mockEnv = {
    FLAGSMITH_REVIEW_URL: 'http://127.0.0.1:' + server.address().port,
    FLAGSMITH_REVIEW_ENV_KEY: 'mock-env-key',
    FLAGSMITH_REVIEW_API_KEY: 'mock.adminkey',
  };

  assert.deepEqual(await runReviewer(['draft', '--env', 'Prod', '--flag', 'unique_flag', '--segment', 'unique_seg'], mockEnv),
    { code: 2, json: { decision: 'unsupported', reason: 'ambiguous-environment' } });
  assert.deepEqual(await runReviewer(['draft', '--flag', 'dup_flag', '--segment', 'unique_seg'], mockEnv),
    { code: 2, json: { decision: 'unsupported', reason: 'ambiguous-flag' } });
  assert.deepEqual(await runReviewer(['draft', '--flag', 'unique_flag', '--segment', 'dup_seg'], mockEnv),
    { code: 2, json: { decision: 'unsupported', reason: 'ambiguous-segment' } });
  repeatPage = true;
  assert.deepEqual(await runReviewer(['draft', '--env', 'Prod', '--flag', 'unique_flag', '--segment', 'unique_seg'], mockEnv),
    { code: 2, json: { decision: 'unsupported', reason: 'environment-search-incomplete' } });
});

test('review strictly refuses incomplete drafts and verifies safe vs unsafe plans with live SDK', async () => {
  const drafted = await runReviewer(['draft', '--env', 'Prod', '--flag', 'pricing_tier_v2', '--segment', 'vip_cohort']);
  assert.equal(drafted.code, 0);

  const rawDraftPath = join(scratch, 'raw-draft.json');
  await writeFile(rawDraftPath, JSON.stringify(drafted.json), { mode: 0o600 });
  assert.deepEqual(await runReviewer(['review', rawDraftPath]),
    { code: 2, json: { decision: 'unsupported', reason: 'invalid-target-contract' } });

  const incompletePath = join(scratch, 'incomplete-contract.json');
  await writeFile(incompletePath, JSON.stringify(drafted.json.contract), { mode: 0o600 });
  assert.deepEqual(await runReviewer(['review', incompletePath]),
    { code: 2, json: { decision: 'unsupported', reason: 'unsupported-override-shape' } });

  const missingExpectations = {
    ...drafted.json.contract,
    overrides: [{
      ...drafted.json.contract.overrides[0],
      priority: 12,
      enabled: true,
      value: { type: 'string', value: 'vip-pro' },
    }],
  };
  const missingPersonasPath = join(scratch, 'missing-personas.json');
  await writeFile(missingPersonasPath, JSON.stringify(missingExpectations), { mode: 0o600 });
  assert.deepEqual(await runReviewer(['review', missingPersonasPath]),
    { code: 2, json: { decision: 'unsupported', reason: 'invalid-synthetic-personas' } });

  const personas = [
    { id: 'synthetic-vip-only', role: 'target', traits: { tier: 'vip' }, expected: { enabled: true, value: 'vip-pro' } },
    { id: 'synthetic-frozen-only', role: 'protected', traits: { region: 'frozen' }, expected: { enabled: false, value: 'frozen-hold' } },
    { id: 'synthetic-vip-frozen', role: 'protected', traits: { tier: 'vip', region: 'frozen' }, expected: { enabled: false, value: 'frozen-hold' } },
  ];

  // Baseline SDK check before any override changes
  assert.deepEqual(await evalSdk('synthetic-vip-only', { tier: 'vip' }), { enabled: false, value: 'base' });
  assert.deepEqual(await evalSdk('synthetic-frozen-only', { region: 'frozen' }), { enabled: false, value: 'frozen-hold' });
  assert.deepEqual(await evalSdk('synthetic-vip-frozen', { tier: 'vip', region: 'frozen' }), { enabled: false, value: 'frozen-hold' });

  // Unsafe plan (priority 2 overrides frozen_region priority 4)
  const unsafeContract = {
    ...missingExpectations,
    overrides: [{ ...missingExpectations.overrides[0], priority: 2 }],
    personas,
  };
  const unsafePath = join(scratch, 'unsafe-p2.json');
  await writeFile(unsafePath, JSON.stringify(unsafeContract), { mode: 0o600 });
  const hold = await runReviewer(['review', unsafePath]);
  assert.equal(hold.code, 0);
  assert.equal(hold.json.decision, 'hold');
  assert.deepEqual(hold.json.violations.map(v => v.persona), ['synthetic-vip-frozen']);
  assert.deepEqual(hold.json.violations[0].before, { enabled: false, value: 'frozen-hold' });
  assert.deepEqual(hold.json.violations[0].projected, { enabled: true, value: 'vip-pro' });

  // Safe plan (priority 12 preserves frozen_region priority 4)
  const safeContract = { ...missingExpectations, personas };
  const safePath = join(scratch, 'safe-p12.json');
  await writeFile(safePath, JSON.stringify(safeContract), { mode: 0o600 });
  const ready = await runReviewer(['review', safePath]);
  assert.equal(ready.code, 0);
  assert.equal(ready.json.decision, 'ready-for-human-review');
  assert.deepEqual(ready.json.violations, []);
  assert.match(ready.json.approval, /^[a-f0-9]{64}$/);

  const applied = await runReviewer(['apply', safePath, '--approve', ready.json.approval]);
  assert.equal(applied.code, 0);
  assert.equal(applied.json.decision, 'applied-and-verified');
  assert.deepEqual(await evalSdk('synthetic-vip-only', { tier: 'vip' }), { enabled: true, value: 'vip-pro' });
  assert.deepEqual(await evalSdk('synthetic-frozen-only', { region: 'frozen' }), { enabled: false, value: 'frozen-hold' });
  assert.deepEqual(await evalSdk('synthetic-vip-frozen', { tier: 'vip', region: 'frozen' }), { enabled: false, value: 'frozen-hold' });
  assert.equal((await api(`/api/v1/environments/${fixture.prod}/identities/`)).count, 0);
});
