import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFlagsmithInstance } from '@flagsmith/flagsmith/isomorphic';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { localDocker } from '../../skills/flagsmith-release-review/scripts/runtime.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));
const reviewScript = join(root, 'skills/flagsmith-release-review/scripts/review.mjs');
const mcpScript = join(root, 'mcp/reviewer.mjs');
const composeFile = join(root, 'demo/reviewer/compose.yml');

const port = process.env.TRACK04_THIRD_TEST_PORT ?? '18361';
assert.match(port, /^(?:18[3-9][0-9]{2}|19[0-9]{3})$/, 'Choose a disposable lab port from 18300 through 19999');
const host = 'http://127.0.0.1:' + port;
const project = 'sprint-t3-' + port;

let docker;
let compose;
let ownsProject = false;
let scratch;
let fixture;
let fixtureEnv;

const evidence = {
  flag: 'invoice_export_v2',
  policy: {
    description: 'Enterprise pilot must sit between compliance_freeze (priority 3) and beta_tenants (priority 9).',
    frozenExpectations: [
      {
        id: 'synthetic-control-standard',
        role: 'control',
        traits: { plan: 'starter', cohort: 'general' },
        baselineExpected: { enabled: false, value: 'disabled' },
        postChangeExpected: { enabled: false, value: 'disabled' },
      },
      {
        id: 'synthetic-target-enterprise',
        role: 'target',
        traits: { plan: 'enterprise', pilot_opt_in: 'yes' },
        baselineExpected: { enabled: false, value: 'disabled' },
        postChangeExpected: { enabled: true, value: 'enterprise-pdf' },
      },
      {
        id: 'synthetic-target-beta-upgrade',
        role: 'target',
        traits: { plan: 'enterprise', pilot_opt_in: 'yes', cohort: 'beta' },
        baselineExpected: { enabled: true, value: 'beta-csv' },
        postChangeExpected: { enabled: true, value: 'enterprise-pdf' },
      },
      {
        id: 'synthetic-protected-compliance',
        role: 'protected',
        traits: { plan: 'enterprise', pilot_opt_in: 'yes', cohort: 'beta', compliance_hold: 'true' },
        baselineExpected: { enabled: false, value: 'frozen' },
        postChangeExpected: { enabled: false, value: 'frozen' },
      },
    ],
  },
};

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
  return { enabled: sdk.hasFeature('invoice_export_v2'), value: sdk.getValue('invoice_export_v2') };
}

function redactApproval(summary) {
  const { approval, ...safe } = summary;
  return safe;
}

const seedCode = `
import json
from api_keys.models import MasterAPIKey
from environments.models import Environment
from features.feature_types import STANDARD
from features.models import Feature
from organisations.models import Organisation
from projects.models import Project
from segments.models import Condition, Segment, SegmentRule

org = Organisation.objects.create(name="Third Flag Lab")
project = Project.objects.create(name="Enterprise Billing Lab", organisation=org)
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
invoice = Feature.objects.create(
    name="invoice_export_v2", project=project, type=STANDARD,
    initial_value="disabled", default_enabled=False,
)

def make_seg(name, conditions):
    seg = Segment.objects.create(
        name=name, project=project,
        rules_data=[{
            "type": "ALL",
            "conditions": [{"operator": "EQUAL", "property": prop, "value": val, "description": None} for prop, val in conditions],
            "rules": [],
        }],
    )
    rule = SegmentRule.objects.create(segment=seg, type="ALL")
    for prop, val in conditions:
        Condition.objects.create(rule=rule, operator="EQUAL", property=prop, value=val)
    return seg.id

compliance = make_seg("compliance_freeze", [("compliance_hold", "true")])
beta = make_seg("beta_tenants", [("cohort", "beta")])
pilot = make_seg("enterprise_pilot", [("plan", "enterprise"), ("pilot_opt_in", "yes")])
_, admin_key = MasterAPIKey.objects.create_key(name="Third Flag Admin", organisation=org)
print("THIRD_FIXTURE " + json.dumps({
    "projectId": project.id,
    "envId": prod.id,
    "prod": prod.api_key,
    "admin": admin_key,
    "featureId": invoice.id,
    "segments": {
        "compliance_freeze": compliance,
        "beta_tenants": beta,
        "enterprise_pilot": pilot,
    },
}))
`;

before(async () => {
  docker = await localDocker();
  compose = [...docker.args, 'compose', '-p', project, '-f', composeFile];
  scratch = await mkdtemp(join(tmpdir(), 'flagsmith-third-flag-test-'));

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
  fixture = JSON.parse(seeded.stdout.split('\n').find(l => l.startsWith('THIRD_FIXTURE ')).slice('THIRD_FIXTURE '.length));
  fixtureEnv = {
    FLAGSMITH_REVIEW_URL: host,
    FLAGSMITH_REVIEW_ENV_KEY: fixture.prod,
    FLAGSMITH_REVIEW_API_KEY: fixture.admin,
    FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER: project + '-flagsmith-1',
  };

  await api(`/api/__future__/environments/${fixture.prod}/features/${fixture.featureId}/`, 'PATCH', {
    segment_overrides: [
      {
        segment: { id: fixture.segments.compliance_freeze },
        priority: 3,
        enabled: false,
        value: { type: 'string', value: 'frozen' },
      },
      {
        segment: { id: fixture.segments.beta_tenants },
        priority: 9,
        enabled: true,
        value: { type: 'string', value: 'beta-csv' },
      },
    ],
  });
});

after(async () => {
  try {
    if (process.env.TRACK04_THIRD_EVIDENCE) {
      await writeFile(process.env.TRACK04_THIRD_EVIDENCE, JSON.stringify(evidence, null, 2) + '\n');
    }
  } finally {
    try {
      if (ownsProject) await lab(['down', '--volumes'], 60_000);
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('third flag draft, baseline SDK truth, holds, unsupported guards, MCP parity, and safe apply', async () => {
  const envPath = `/api/v1/environments/${fixture.prod}/`;
  const flagPath = `/api/__future__/environments/${fixture.prod}/features/${fixture.featureId}/`;
  const identityCount = async () => (await api(envPath + 'identities/')).count;

  assert.equal(await identityCount(), 0);
  evidence.identitiesBefore = 0;

  // 1. Live @flagsmith/flagsmith JS SDK baseline before any review/patch
  const baselineSdk = {};
  for (const persona of evidence.policy.frozenExpectations) {
    const actual = await evalSdk(persona.id, persona.traits);
    assert.deepEqual(actual, persona.baselineExpected, `Baseline SDK mismatch for ${persona.id}`);
    baselineSdk[persona.id] = actual;
  }
  assert.equal(await identityCount(), 0);
  evidence.baselineSdk = baselineSdk;

  // 2. Draft helper on third flag
  const drafted = await runReviewer(['draft', '--env', 'Prod', '--flag', 'invoice_export_v2', '--segment', 'enterprise_pilot']);
  assert.equal(drafted.code, 0);
  assert.equal(drafted.json.decision, 'draft-incomplete');
  assert.equal(drafted.json.flag, 'invoice_export_v2');
  assert.deepEqual(drafted.json.variants, []);
  assert.deepEqual(drafted.json.segments, [{
    id: fixture.segments.enterprise_pilot,
    name: 'enterprise_pilot',
    currentPriority: null,
  }]);
  assert.deepEqual(drafted.json.currentPriorities.map(row => [row.segment.name, row.priority]), [
    ['compliance_freeze', 3],
    ['beta_tenants', 9],
  ]);
  assert.equal(await identityCount(), 0);
  evidence.draft = drafted.json;

  // Incomplete draft is strictly refused
  const incompletePath = join(scratch, 'incomplete.json');
  await writeFile(incompletePath, JSON.stringify(drafted.json.contract), { mode: 0o600 });
  assert.deepEqual(await runReviewer(['review', incompletePath]),
    { code: 2, json: { decision: 'unsupported', reason: 'unsupported-override-shape' } });

  const personas = evidence.policy.frozenExpectations.map(({ id, role, traits, postChangeExpected }) => ({
    id, role, traits, expected: postChangeExpected,
  }));
  const initialState = await api(flagPath);

  const buildContract = priority => ({
    ...drafted.json.contract,
    overrides: [{
      segment: { id: fixture.segments.enterprise_pilot },
      priority,
      enabled: true,
      value: { type: 'string', value: 'enterprise-pdf' },
      variants: [],
    }],
    personas,
  });

  // 3. Unsafe Plan A: priority 1 overrides compliance_freeze (priority 3)
  const unsafeP1Path = join(scratch, 'unsafe-p1.json');
  await writeFile(unsafeP1Path, JSON.stringify(buildContract(1)), { mode: 0o600 });
  const holdP1 = await runReviewer(['review', unsafeP1Path]);
  assert.equal(holdP1.code, 0);
  assert.equal(holdP1.json.decision, 'hold');
  assert.equal(holdP1.json.approval, undefined);
  assert.deepEqual(holdP1.json.violations.map(v => v.persona), ['synthetic-protected-compliance']);
  assert.deepEqual(holdP1.json.violations[0].before, { enabled: false, value: 'frozen' });
  assert.deepEqual(holdP1.json.violations[0].projected, { enabled: true, value: 'enterprise-pdf' });
  assert.deepEqual(holdP1.json.proposedOverrides, [{
    segment: { id: fixture.segments.enterprise_pilot, name: 'enterprise_pilot' },
    priority: 1,
    enabled: true,
    value: { type: 'string', value: 'enterprise-pdf' },
    variants: [],
  }]);
  assert.deepEqual(holdP1.json.preservedPriorities, [
    { segment: { id: fixture.segments.compliance_freeze, name: 'compliance_freeze' }, priority: 3 },
    { segment: { id: fixture.segments.beta_tenants, name: 'beta_tenants' }, priority: 9 },
  ]);
  assert.match(holdP1.json.patchEffect, /All other overrides stay in place/);
  assert.deepEqual(await api(flagPath), initialState);

  // 4. Unsafe Plan B: priority 12 sits below beta_tenants (priority 9), breaking target upgrade
  const unsafeP12Path = join(scratch, 'unsafe-p12.json');
  await writeFile(unsafeP12Path, JSON.stringify(buildContract(12)), { mode: 0o600 });
  const holdP12 = await runReviewer(['review', unsafeP12Path]);
  assert.equal(holdP12.code, 0);
  assert.equal(holdP12.json.decision, 'hold');
  assert.equal(holdP12.json.approval, undefined);
  assert.deepEqual(holdP12.json.violations.map(v => v.persona), ['synthetic-target-beta-upgrade']);
  assert.deepEqual(holdP12.json.violations[0].before, { enabled: true, value: 'beta-csv' });
  assert.deepEqual(holdP12.json.violations[0].projected, { enabled: true, value: 'beta-csv' });
  assert.deepEqual(await api(flagPath), initialState);

  // 5. Safe Plan: priority 6 sits between compliance_freeze (3) and beta_tenants (9)
  const safeP6Path = join(scratch, 'safe-p6.json');
  await writeFile(safeP6Path, JSON.stringify(buildContract(6)), { mode: 0o600 });
  const readyP6 = await runReviewer(['review', safeP6Path]);
  assert.equal(readyP6.code, 0);
  assert.equal(readyP6.json.decision, 'ready-for-human-review');
  assert.deepEqual(readyP6.json.violations, []);
  assert.match(readyP6.json.approval, /^[a-f0-9]{64}$/);
  assert.deepEqual(readyP6.json.preservedPriorities, [
    { segment: { id: fixture.segments.compliance_freeze, name: 'compliance_freeze' }, priority: 3 },
    { segment: { id: fixture.segments.beta_tenants, name: 'beta_tenants' }, priority: 9 },
  ]);
  assert.deepEqual(await api(flagPath), initialState);

  // 6. Verify MCP review_contract parity (omits approval, read-only)
  const client = new Client({ name: 'third-flag-mcp-check', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [mcpScript, unsafeP1Path, safeP6Path],
      env: { PATH: process.env.PATH, DOCKER_HOST: docker.args[1], ...fixtureEnv },
    }));
    const mcpUnsafe = await client.callTool({ name: 'review_contract', arguments: { contract: 'unsafe-p1' } });
    assert.equal(mcpUnsafe.isError ?? false, false);
    assert.deepEqual(JSON.parse(mcpUnsafe.content[0].text), redactApproval(holdP1.json));
    const mcpSafe = await client.callTool({ name: 'review_contract', arguments: { contract: 'safe-p6' } });
    assert.equal(mcpSafe.isError ?? false, false);
    const mcpSafeJson = JSON.parse(mcpSafe.content[0].text);
    assert.equal(mcpSafeJson.approval, undefined);
    assert.deepEqual(mcpSafeJson, redactApproval(readyP6.json));
  } finally {
    await client.close();
  }
  assert.deepEqual(await api(flagPath), initialState);

  // 7. Verify unsupported cases fail closed on the third flag
  const django = code => lab(['exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', code]);
  await django(`from environments.models import Environment; Environment.objects.filter(id=${fixture.envId}).update(use_v2_feature_versioning=True)`);
  const v2Unsupported = await runReviewer(['review', safeP6Path]);
  assert.deepEqual(v2Unsupported, { code: 2, json: { decision: 'unsupported', reason: 'unsupported-environment-settings' } });
  await django(`from environments.models import Environment; Environment.objects.filter(id=${fixture.envId}).update(use_v2_feature_versioning=False)`);

  await django(`from environments.models import Environment; Environment.objects.filter(id=${fixture.envId}).update(allow_client_traits=False)`);
  const traitsUnsupported = await runReviewer(['review', safeP6Path]);
  assert.deepEqual(traitsUnsupported, { code: 2, json: { decision: 'unsupported', reason: 'client-traits-required' } });
  await django(`from environments.models import Environment; Environment.objects.filter(id=${fixture.envId}).update(allow_client_traits=True)`);

  await django(`from environments.models import Environment; Environment.objects.filter(id=${fixture.envId}).update(minimum_change_request_approvals=1)`);
  const crHold = await runReviewer(['review', safeP6Path]);
  assert.equal(crHold.code, 0);
  assert.equal(crHold.json.decision, 'hold');
  assert.equal(crHold.json.reason, 'native-change-request-required');
  assert.equal(crHold.json.approval, undefined);
  const crApply = await runReviewer(['apply', safeP6Path, '--approve', readyP6.json.approval]);
  assert.deepEqual(crApply, { code: 2, json: { decision: 'hold', reason: 'native-change-request-required' } });
  await django(`from environments.models import Environment; Environment.objects.filter(id=${fixture.envId}).update(minimum_change_request_approvals=None)`);
  assert.deepEqual(await api(flagPath), initialState);

  // 8. Apply safe plan and verify independently against live @flagsmith/flagsmith JS SDK
  const applied = await runReviewer(['apply', safeP6Path, '--approve', readyP6.json.approval]);
  assert.equal(applied.code, 0);
  assert.equal(applied.json.decision, 'applied-and-verified');
  assert.deepEqual(applied.json.violations, []);

  const afterState = await api(flagPath);
  const bySegment = new Map(afterState.segment_overrides.map(row => [row.segment.id, row]));
  assert.equal(bySegment.get(fixture.segments.compliance_freeze).priority, 3);
  assert.equal(bySegment.get(fixture.segments.enterprise_pilot).priority, 6);
  assert.equal(bySegment.get(fixture.segments.beta_tenants).priority, 9);

  const postApplySdk = {};
  for (const persona of evidence.policy.frozenExpectations) {
    const actual = await evalSdk(persona.id, persona.traits);
    assert.deepEqual(actual, persona.postChangeExpected, `Post-apply SDK mismatch for ${persona.id}`);
    postApplySdk[persona.id] = actual;
  }
  assert.equal(await identityCount(), 0);

  evidence.unsafeP1 = redactApproval(holdP1.json);
  evidence.unsafeP12 = redactApproval(holdP12.json);
  evidence.safeP6 = redactApproval(readyP6.json);
  evidence.mcpParityVerified = true;
  evidence.unsupportedChecks = {
    v2FeatureVersioning: v2Unsupported.json,
    clientTraitsDisabled: traitsUnsupported.json,
    changeRequestsReview: redactApproval(crHold.json),
    changeRequestsApply: crApply.json,
  };
  evidence.applied = applied.json;
  evidence.postApplySdk = postApplySdk;
  evidence.identitiesAfter = 0;
});
