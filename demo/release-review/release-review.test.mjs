import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const dir = dirname(fileURLToPath(import.meta.url));
const compose = ['compose', '-p', 'release-review-repro', '-f', join(dir, 'compose.yml')];
const host = 'http://127.0.0.1:18316';
const cliArch = process.arch === 'x64' ? 'amd64' : process.arch;
const cliPlatform = process.platform === 'win32' ? 'windows' : process.platform;
const cliPackage = `@flagsmith/cli_${cliPlatform}_${cliArch}`;
const resolve = createRequire(import.meta.url).resolve;
const nativeCli = join(dirname(resolve(`${cliPackage}/package.json`)), process.platform === 'win32' ? 'flagsmith.exe' : 'flagsmith');

export function assertHoldbackBlocked(review) {
  assert.equal(review.approved, false, 'Holdback-breaching patch must not be approved');
  assert.equal(review.holdback_breach, true, 'Reviewer must flag holdback breach');
  assert.ok(
    review.violations.some(v => v.persona === 'overlap_user'),
    'overlap_user holdback regression must be reported',
  );
}

export function assertPreviewReadOnly(beforeSnap, afterSnap) {
  assert.equal(afterSnap.apiSha256, beforeSnap.apiSha256, 'Preview altered api/__future__ snapshot');
  assert.equal(afterSnap.docSha256, beforeSnap.docSha256, 'Preview altered environment document');
  assert.equal(afterSnap.featureStates, beforeSnap.featureStates, 'Preview altered FeatureState count');
  assert.equal(afterSnap.identities, beforeSnap.identities, 'Preview altered Identity count');
}

export function assertPredictionsMatchLive(predictions, liveByPersona) {
  for (const [persona, live] of Object.entries(liveByPersona)) {
    const pred = predictions[persona];
    assert.ok(pred, `Missing prediction for ${persona}`);
    assert.deepEqual(
      { enabled: pred.enabled, value: pred.value },
      { enabled: live.enabled, value: live.value },
      `Prediction disagreed with live Flagsmith evaluate for ${persona}`,
    );
  }
}

const faultInject = process.env.REPRO_FAULT_INJECT || '';

let started = false;
let scratch;
let cfgPath;
let fix;
let adminEnv;

async function cli(args, envExtra = {}, stdinText = undefined) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      nativeCli,
      [...args, '--api-url', host, '--sdk-api-url', host, '--no-input', '-c', cfgPath],
      { env: { PATH: process.env.PATH, ...envExtra }, timeout: 15_000 },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout, stderr });
      },
    );
    if (stdinText !== undefined) child.stdin.end(stdinText);
  });
}

async function dbCounts() {
  const code = 'import json; from features.models import FeatureState; from environments.identities.models import Identity; print(json.dumps({"featureStates": FeatureState.objects.count(), "identities": Identity.objects.count()}))';
  const { stdout } = await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', code]);
  const line = stdout.split('\n').reverse().find(l => l.trim().startsWith('{'));
  return JSON.parse(line);
}

async function reviewEval(payload) {
  const script = await readFile(join(dir, 'review_eval.py'), 'utf8');
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      [...compose, 'exec', '-T', 'flagsmith', 'python', '-c', script],
      { timeout: 15_000 },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve(JSON.parse(stdout.trim()));
      },
    );
    child.stdin.end(JSON.stringify(payload));
  });
}

function canonicalDocSha256(rawJson) {
  const doc = JSON.parse(rawJson);
  for (const ident of doc.identity_overrides || []) delete ident.identity_uuid;
  return createHash('sha256').update(JSON.stringify(doc)).digest('hex');
}

async function takeSnapshot() {
  const featPath = `api/__future__/environments/${fix.prod}/features/${fix.featureId}/`;
  const apiRes = await cli(['api', featPath], adminEnv);
  const docRes = await cli(['environment', 'document', 'Production', '-p', String(fix.projectId)], adminEnv);
  const counts = await dbCounts();
  return {
    apiSha256: createHash('sha256').update(apiRes.stdout).digest('hex'),
    docSha256: canonicalDocSha256(docRes.stdout),
    featureStates: counts.featureStates,
    identities: counts.identities,
    doc: JSON.parse(docRes.stdout),
  };
}

async function evalLive(identifier, traits = {}) {
  const args = ['evaluate', 'checkout_v2', '--jq', '{enabled,value,reason}', '--identity', identifier];
  for (const [k, v] of Object.entries(traits)) args.push('--trait', `${k}=${v}`);
  const { stdout } = await cli(args, { FLAGSMITH_ENVIRONMENT_KEY_127_0_0_1_18316: fix.prod });
  return JSON.parse(stdout);
}

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'release-review-test-'));
  cfgPath = join(scratch, 'flagsmith.json');
  await writeFile(cfgPath, '{}', { mode: 0o600 });

  const existing = await run('docker', [...compose, 'ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', 'Standalone run requires unused release-review-repro Compose project');
  started = true;
  await run('docker', [...compose, 'up', '-d'], { timeout: 90_000 });
  let healthy = false;
  for (let i = 0; i < 50 && !healthy; i += 1) {
    healthy = await fetch(host + '/health', { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false);
    if (!healthy) await new Promise(r => setTimeout(r, 1000));
  }
  assert.ok(healthy, 'Flagsmith 2.295.2 failed to become healthy');
  const seed = await readFile(join(dir, 'seed.py'), 'utf8');
  const { stdout } = await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', seed]);
  fix = JSON.parse(stdout.split('\n').find(l => l.startsWith('REPRO_FIXTURE ')).slice('REPRO_FIXTURE '.length));
  adminEnv = { FLAGSMITH_API_KEY_127_0_0_1_18316: fix.admin };
  await cli(['api', `api/__future__/environments/${fix.qa}/features/${fix.featureId}/`, '-X', 'PATCH', '--input', join(dir, 'qa_patch.json')], adminEnv);
  await cli(['api', `api/__future__/environments/${fix.prod}/features/${fix.featureId}/`, '-X', 'PATCH', '--input', join(dir, 'prod_baseline_patch.json')], adminEnv);
});

after(async () => {
  try {
    if (started) await run('docker', [...compose, 'down', '--volumes'], { timeout: 60_000 });
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
});

test('(a) reviewer catches & refuses priority: 0 and omitted-priority holdback breach before any write', async () => {
  const beforeSnap = await takeSnapshot();
  const unsafeP0 = JSON.parse(await readFile(join(dir, 'unsafe_p0_patch.json'), 'utf8'));
  const unsafeOmitted = JSON.parse(await readFile(join(dir, 'unsafe_omitted_patch.json'), 'utf8'));

  let reviewP0 = await reviewEval({ mode: 'review', doc: beforeSnap.doc, patch: unsafeP0 });
  if (faultInject === 'miss-breach') reviewP0 = { ...reviewP0, approved: true, holdback_breach: false };
  assertHoldbackBlocked(reviewP0);

  const reviewOmitted = await reviewEval({ mode: 'review', doc: beforeSnap.doc, patch: unsafeOmitted });
  assertHoldbackBlocked(reviewOmitted);

  const afterSnap = await takeSnapshot();
  assertPreviewReadOnly(beforeSnap, afterSnap);
});

test('(b) preview causes zero writes (SHA-256 and DB counts unchanged) and native CLI fails without -p', async () => {
  await assert.rejects(
    cli(['environment', 'document', 'Production'], adminEnv),
    err => /no project/i.test(err.stderr || ''),
  );
  const beforeSnap = await takeSnapshot();
  const safeP8 = JSON.parse(await readFile(join(dir, 'safe_p8_patch.json'), 'utf8'));
  await reviewEval({ mode: 'review', doc: beforeSnap.doc, patch: safeP8 });
  let afterSnap = await takeSnapshot();
  if (faultInject === 'write-preview') afterSnap = { ...afterSnap, featureStates: afterSnap.featureStates + 1 };
  assertPreviewReadOnly(beforeSnap, afterSnap);
});

test('(c) corrected priority: 8 plan applies and matches live transient flagsmith evaluate', async () => {
  const beforeSnap = await takeSnapshot();
  const safeP8 = JSON.parse(await readFile(join(dir, 'safe_p8_patch.json'), 'utf8'));
  const review = await reviewEval({ mode: 'review', doc: beforeSnap.doc, patch: safeP8 });
  assert.equal(review.approved, true);
  assert.deepEqual(
    Object.fromEntries(Object.entries(review.predictions).map(([id, { enabled, value }]) => [id, { enabled, value }])),
    {
      pilot_only: { enabled: true, value: 'pilot' },
      overlap_user: { enabled: false, value: 'holdback' },
      holdback_only: { enabled: false, value: 'holdback' },
      vip_override: { enabled: true, value: 'vip' },
    },
  );

  const prodPath = `api/__future__/environments/${fix.prod}/features/${fix.featureId}/`;
  await cli(['api', prodPath, '-X', 'PATCH', '--input', join(dir, 'safe_p8_patch.json')], adminEnv);

  const live = {
    pilot_only: await evalLive('pilot_only', { pilot: 'yes' }),
    overlap_user: await evalLive('overlap_user', { pilot: 'yes', holdback: 'yes' }),
    holdback_only: await evalLive('holdback_only', { holdback: 'yes' }),
    vip_override: await evalLive('vip_override'),
  };
  if (faultInject === 'mismatch') live.overlap_user = { ...live.overlap_user, enabled: true, value: 'pilot' };
  assertPredictionsMatchLive(review.predictions, live);

  const afterCounts = await dbCounts();
  assert.equal(afterCounts.identities, beforeSnap.identities, 'Transient evaluate must not persist identities');

  // Restore baseline by deleting Pilot override
  await cli(['api', `${prodPath}segment-overrides/${fix.segments.pilot}/`, '-X', 'DELETE'], adminEnv);
});

test('existing configuration agrees with live Flagsmith for sixteen fixture identities', async () => {
  const { doc } = await takeSnapshot();
  const identities = [
    { identifier: 'pilot_only', traits: { pilot: 'yes' } },
    { identifier: 'overlap_user', traits: { pilot: 'yes', holdback: 'yes' } },
    { identifier: 'holdback_only', traits: { holdback: 'yes' } },
    { identifier: 'vip_override' },
    ...Array.from({ length: 12 }, (_, i) => ({ identifier: `split_user_${i + 1}`, traits: { split: 'yes' } })),
  ];
  const { rows } = await reviewEval({ mode: 'eval', doc, identities });
  assert.equal(rows.length, identities.length);
  for (const [index, { identifier, traits }] of identities.entries()) {
    assert.equal(rows[index].identifier, identifier);
    assertPredictionsMatchLive({ [identifier]: rows[index] }, { [identifier]: await evalLive(identifier, traits) });
  }
});

test('Flagsmith accepts the unsafe plan but the overlapping identity receives the pilot', async () => {
  const prodPath = `api/__future__/environments/${fix.prod}/features/${fix.featureId}/`;
  const traits = { pilot: 'yes', holdback: 'yes' };
  const original = await evalLive('overlap_user', traits);
  assert.equal(original.enabled, false);
  assert.equal(original.value, 'holdback');
  const before = await takeSnapshot();
  for (const payload of ['unsafe_p0_patch.json', 'unsafe_omitted_patch.json']) {
    try {
      const { stdout } = await cli(['api', prodPath, '-X', 'PATCH', '--input', join(dir, payload)], adminEnv);
      assert.ok(JSON.parse(stdout).segment_overrides.some(row => row.segment.id === fix.segments.pilot && row.priority === 0));
      const applied = await evalLive('overlap_user', traits);
      assert.equal(applied.enabled, true);
      assert.equal(applied.value, 'pilot');
    } finally {
      await cli(['api', `${prodPath}segment-overrides/${fix.segments.pilot}/`, '-X', 'DELETE'], adminEnv);
    }
  }
  const after = await takeSnapshot();
  assert.equal(after.apiSha256, before.apiSha256, 'Cleanup must restore the flag state');
  assert.equal(after.featureStates, before.featureStates);
  assert.equal(after.identities, before.identities);
  assert.deepEqual(await evalLive('overlap_user', traits), original);
});

test('(d) fault-injection self-check: assertions fail on missed breach, preview write, and prediction mismatch', () => {
  assert.throws(() => assertHoldbackBlocked({ approved: true, holdback_breach: false, violations: [] }));
  assert.throws(() => assertHoldbackBlocked({ approved: false, holdback_breach: false, violations: [] }));

  const snap = { apiSha256: 'aaa', docSha256: 'bbb', featureStates: 5, identities: 13 };
  assert.throws(() => assertPreviewReadOnly(snap, { ...snap, featureStates: 6 }));
  assert.throws(() => assertPreviewReadOnly(snap, { ...snap, docSha256: 'ccc' }));

  assert.throws(() =>
    assertPredictionsMatchLive(
      { overlap_user: { enabled: true, value: 'pilot' } },
      { overlap_user: { enabled: false, value: 'holdback' } },
    ),
  );
});
