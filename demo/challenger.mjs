import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { comparePromotion } from './promotion-pilot.mjs';

const run = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const host = 'http://127.0.0.1:18104';
const compose = ['compose', '-p', 'track04-replay', '-f', join(root, 'demo/compose.yml')];
const cli = join(root, 'node_modules/.bin/flagsmith');
const scratch = await mkdtemp(join(tmpdir(), 'track04-challenger-'));
const config = join(scratch, 'flagsmith.json');
const defaults = ['--api-url', host, '--sdk-api-url', host, '--no-input', '--config-path', config];
const string = value => ({ type: 'string', value });
let started = false;

try {
  const existing = await run('docker', [...compose, 'ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', 'The challenger fixture requires an unused Compose project');
  started = true;
  await run('docker', [...compose, 'up', '-d'], { timeout: 90_000 });
  let healthy = false;
  for (let attempt = 0; attempt < 50 && !healthy; attempt += 1) {
    healthy = await fetch(host + '/health', { signal: AbortSignal.timeout(1500) })
      .then(response => response.ok, () => false);
    if (!healthy) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(healthy, 'Disposable Flagsmith did not start');
  const seed = await readFile(join(root, 'demo/challenger-seed.py'), 'utf8');
  const { stdout } = await run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', seed]);
  const fixture = JSON.parse(stdout.split('\n').find(line => line.startsWith('CHALLENGER_FIXTURE ')).slice(19));
  const { source, destination, admin, feature, rollout, variant, segments } = fixture;
  const adminEnv = { PATH: process.env.PATH, FLAGSMITH_API_KEY_127_0_0_1_18104: admin };
  await writeFile(config, '{}', { mode: 0o600 });
  const featurePath = (environment, featureId = feature) => 'api/__future__/environments/' + environment + '/features/' + featureId + '/';
  const state = (id, priority, value, weight, enabled = true) => ({
    segment: { id }, priority, enabled, value: string(value), variants: [{ id: variant, weight }],
  });

  async function request(path, method = 'GET', body) {
    const args = ['api', path, '--method', method, ...defaults];
    if (body) {
      const input = join(scratch, 'patch.json');
      await writeFile(input, JSON.stringify(body), { mode: 0o600 });
      args.push('--input', input);
    }
    const { stdout, stderr } = await run(cli, args, { env: adminEnv, timeout: 10_000 });
    if (!stdout.trim()) throw Object.assign(new Error("CLI API returned no JSON"), { stderr });
    return JSON.parse(stdout);
  }

  async function evaluate(name, identifier, traits = []) {
    const args = ['evaluate', name, '--jq', '{enabled,value,reason}', ...defaults];
    if (identifier) args.push('--identity', identifier);
    for (const trait of traits) args.push('--trait', trait);
    const { stdout } = await run(cli, args, { timeout: 10_000,
      env: { PATH: process.env.PATH, FLAGSMITH_ENVIRONMENT_KEY_127_0_0_1_18104: destination } });
    return JSON.parse(stdout);
  }

  const sourcePath = featurePath(source);
  const target = featurePath(destination);
  const desired = [state(segments.pilot, 3, 'pilot-new', 65), state(segments.new, 9, 'new-cohort', 35)];
  const protectedState = state(segments.protected, 1, 'protected', 0, false);
  const existingState = state(segments.existing, 12, 'existing', 20);
  await request(sourcePath, 'PATCH', { segment_overrides: desired });
  await request(target, 'PATCH', {
    segment_overrides: [protectedState, state(segments.pilot, 7, 'pilot-old', 10), existingState],
  });

  const expected = await request(sourcePath);
  const before = await request(target);
  const overlapTraits = ['protected=yes', 'pilot=yes'];
  const overlapBefore = await evaluate('checkout_promotion', 'overlap', overlapTraits);
  assert.deepEqual({ enabled: overlapBefore.enabled, value: overlapBefore.value },
    { enabled: false, value: 'protected' });
  const patch = { segment_overrides: expected.segment_overrides.map(({ segment, priority, enabled, value, variants }) =>
    ({ segment: { id: segment.id }, priority, enabled, value, variants })) };
  const applied = await request(target, 'PATCH', patch);
  const normalized = rows => rows.map(row => state(row.segment.id, row.priority, row.value.value,
    row.variants[0].weight, row.enabled)).sort((a, b) => a.priority - b.priority);
  assert.deepEqual(normalized(applied.segment_overrides), [protectedState, ...desired, existingState]);
  assert.deepEqual(await request(sourcePath), expected);
  assert.deepEqual(await evaluate('checkout_promotion', 'overlap', overlapTraits), overlapBefore);
  const invalidBody = { environment_default: { value: string('must-not-appear') },
    segment_overrides: [state(segments.pilot, 1, 'invalid-collision', 10)] };
  let rejected = false;
  try {
    await request(target, 'PATCH', invalidBody);
  } catch (error) {
    rejected = /invalid|priority|conflict|400/i.test(error.stderr ?? '');
  }
  assert.ok(rejected, 'Duplicate priority should reject the entire request');
  assert.deepEqual(await request(target), applied);

  const inverse = {
    environment_default: before.environment_default,
    segment_overrides: before.segment_overrides,
  };
  await request(target, 'PUT', inverse);
  assert.deepEqual(await request(target), before);
  assert.deepEqual(await evaluate('checkout_promotion', 'overlap', overlapTraits), overlapBefore);

  // Simulate a competing edit and invalidate the previously approved snapshot without applying it.
  const approvedSnapshot = await request(target);
  await request(target, 'PATCH', { environment_default: { value: string('owner-edit') } });
  const applyAllowed = JSON.stringify(await request(target)) === JSON.stringify(approvedSnapshot);
  assert.equal(applyAllowed, false);
  assert.equal((await request(target)).environment_default.value.value, 'owner-edit');

  // Work only on the two rows written by the promotion. Preserve other owner edits.
  await request(target, 'PUT', inverse);
  const promotionPostimage = await request(target, 'PATCH', patch);
  const ownerDefault = { value: string('owner-edit') };
  const ownerState = state(segments.existing, 12, 'owner-cohort-edit', 22);
  await request(target, 'PATCH', { environment_default: ownerDefault, segment_overrides: [ownerState] });

  const scopedRow = ({ segment, priority, enabled, value, variants }) =>
    ({ segment: { id: segment.id }, priority, enabled, value, variants });
  const row = (snapshot, id) => snapshot.segment_overrides.find(item => item.segment.id === id);
  const unchangedRow = (snapshot, id) =>
    isDeepStrictEqual(scopedRow(row(snapshot, id)), scopedRow(row(promotionPostimage, id)));
  const deleteAdded = target + 'segment-overrides/' + segments.new + '/';
  const snapshotWithOwnerEdits = await request(target);
  const restorePilot = scopedRow(row(before, segments.pilot));
  assert.ok(unchangedRow(snapshotWithOwnerEdits, segments.pilot));
  assert.ok(unchangedRow(snapshotWithOwnerEdits, segments.new));

  // A change to a promoted row invalidates the inverse for that row.
  await request(target, 'PATCH', { segment_overrides: [state(segments.pilot, 3, 'owner-touched-pilot', 65)] });
  const conflictingSnapshot = await request(target);
  const rollbackAllowed = unchangedRow(conflictingSnapshot, segments.pilot);
  assert.equal(rollbackAllowed, false);
  assert.deepEqual(await request(target), conflictingSnapshot);
  await request(target, 'PATCH', { segment_overrides: [desired[0]] });

  // An unrelated row can also block rollback by occupying the saved priority.
  await request(target, 'PATCH', { segment_overrides: [{ ...ownerState, priority: restorePilot.priority }] });
  const priorityConflict = await request(target);
  const priorityOccupied = priorityConflict.segment_overrides.some(item =>
    item.segment.id !== restorePilot.segment.id && item.priority === restorePilot.priority);
  assert.ok(priorityOccupied);
  await request(target, 'PATCH', { segment_overrides: [ownerState] });

  const preInverse = await request(target);
  assert.ok(unchangedRow(preInverse, segments.pilot) && unchangedRow(preInverse, segments.new));
  await request(target, 'PATCH', { segment_overrides: [restorePilot] });
  const interleavedState = { ...ownerState, value: string('owner-edited-between-inverse-steps') };
  await request(target, 'PATCH', { segment_overrides: [interleavedState] });
  assert.ok(unchangedRow(await request(target), segments.new));
  await request(deleteAdded, 'DELETE');
  const scopedRestored = await request(target);
  assert.equal(scopedRestored.environment_default.value.value, 'owner-edit');
  assert.deepEqual(normalized(scopedRestored.segment_overrides), [protectedState, restorePilot, interleavedState]);
  assert.deepEqual(await evaluate('checkout_promotion', 'overlap', overlapTraits), overlapBefore);

  const setApprovalCount = count => run('docker', [...compose, 'exec', '-T', 'flagsmith', 'python',
    'manage.py', 'shell', '-c', 'from environments.models import Environment; Environment.objects.filter(api_key=' +
      JSON.stringify(destination) + ').update(minimum_change_request_approvals=' + count + ')']);
  await setApprovalCount(1);
  assert.deepEqual(await request(target), scopedRestored);
  for (const [route, method, body] of [[target, 'PATCH', patch], [target, 'PUT', inverse],
    [target + 'segment-overrides/' + segments.pilot + '/', 'DELETE']]) {
    await assert.rejects(request(route, method, body), error => /409|change_requests_enabled/i.test(error.stderr ?? ''));
  }
  assert.deepEqual(await request(target), scopedRestored);
  await setApprovalCount('None');

  if (process.env.TRACK04_PROMOTION_PILOT) {
    await comparePromotion({
      output: process.env.TRACK04_PROMOTION_PILOT, request, target, before, expected, applied, inverse,
      drifted: { ...before, environment_default: scopedRestored.environment_default },
      ownerState, overlapBefore, evaluateOverlap: () => evaluate('checkout_promotion', 'overlap', overlapTraits),
      ownerDefault, promotionPostimage, snapshotWithOwnerEdits, conflictingSnapshot, priorityConflict,
      selectedIds: [segments.pilot, segments.new],
    });
  }

  const rolloutPath = featurePath(destination, rollout);
  const rolloutBefore = await request(rolloutPath);
  assert.equal(rolloutBefore.environment_default.enabled, false);
  await request(rolloutPath, 'PATCH', {
    segment_overrides: [{ segment: { id: segments.percent }, priority: 0, enabled: true }],
  });
  const anonymous = await evaluate('checkout_rollout');
  assert.equal(anonymous.enabled, false);
  const ids = Array.from({ length: 48 }, (_, i) => 'fixture-' + i);
  async function evaluateSample() {
    const results = [];
    for (let i = 0; i < ids.length; i += 8) {
      results.push(...await Promise.all(ids.slice(i, i + 8).map(id => evaluate('checkout_rollout', id))));
    }
    return results;
  }
  const sample = await evaluateSample();
  const enabledCount = sample.filter(result => result.enabled).length;
  assert.ok(enabledCount > 0 && enabledCount < sample.length, 'Sample should reach both paths');
  await request(rolloutPath + 'segment-overrides/' + segments.percent + '/', 'DELETE');
  const off = await evaluateSample();
  assert.ok(off.every(result => result.enabled === false));
  assert.deepEqual(await request(rolloutPath), rolloutBefore);

  console.log(JSON.stringify({
    backend: 'Flagsmith 2.295.2', cli: '2.0.0',
    promotion: { prioritiesAfterApply: [1, 3, 9, 12], selectedWeights: [65, 35],
      destinationOnlyStatePreserved: true, overlapStillProtected: true, sourceUnchanged: true,
      invalidCombinedPatchRejectedWithoutMutation: true, exactPreimageRestored: true,
      staleSnapshotDetectedBeforeApply: !applyAllowed, changeRequestGate: { readsAllowed: true, patchPutAndDeleteRejected: true },
      scopedInverse: { ownerDefaultAndOverridePreserved: true, interveningUntargetedEditPreserved: true,
        sameRowConflictRefused: !rollbackAllowed, savedPriorityConflictDetected: priorityOccupied },
      nativeApprovalCompletionAndCompareAndSwap: 'not exercised' },
    rollout: { percentage: 20, identities: sample.length, enabled: enabledCount,
      anonymousDisabled: true, allDisabledAfterRollback: true, exactPreimageRestored: true,
      applicationBranchTestsAndWideningApproval: 'not exercised' },
  }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true });
  if (started) await run('docker', [...compose, 'down', '--volumes'], { timeout: 60_000 });
}
