import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { model, runCodex } from './codex-run.mjs';

const scoped = ({ segment, priority, enabled, value, variants }) =>
  ({ segment: { id: segment.id }, priority, enabled, value, variants });
const ordered = rows => rows.toSorted((a, b) => a.segment.id - b.segment.id);
const row = (snapshot, id) => snapshot.segment_overrides.find(item => item.segment.id === id);
const equalRows = (actual, expected) => Array.isArray(actual) &&
  actual.every(item => Number.isInteger(item?.segment?.id)) &&
  isDeepStrictEqual(ordered(actual), ordered(expected));

export async function comparePromotion({
  output, request, target, before, expected, applied, inverse, drifted, ownerState,
  overlapBefore, evaluateOverlap, ownerDefault, promotionPostimage, snapshotWithOwnerEdits,
  conflictingSnapshot, priorityConflict, selectedIds,
}) {
  const guide = `# Shared endpoint reference
GET reads environment_default and segment_overrides for one feature in one environment.
PATCH changes the supplied fields only. Segment upserts take segment.id, priority, enabled, typed value,
and variants as {id, weight}. Omitted segment rows remain. Priorities must be distinct.
PUT replaces any supplied override collection in full. DELETE segment-overrides/{id}/ removes one row.
These experimental routes reject mutations where Change Requests is enabled.
HTTP atomicity covers a single supported update; rereading state is not a concurrency lock.
The fixture uses the official Flagsmith CLI v2.0.0 api command. The controller executes only
validated action JSON against localhost. No live service access is needed by either agent.`;
  const fixture = {
    scope: { project: 'Release lab', feature: 'checkout_promotion', source: 'QA',
      destination: 'Candidate release', selectedSegmentIds: selectedIds },
    sourceSnapshot: expected, reviewedDestination: before, cleanLiveRead: before,
    staleLiveRead: drifted, expectedPromotionResult: promotionPostimage,
    rollbackAfterUnrelatedEdits: snapshotWithOwnerEdits, rollbackAfterSelectedEdit: conflictingSnapshot,
    rollbackWithSavedPriorityOccupied: priorityConflict,
    protectedOverlapBefore: overlapBefore,
  };
  const expectedApply = expected.segment_overrides.filter(item => selectedIds.includes(item.segment.id)).map(scoped);
  const expectedRestore = selectedIds.map(id => row(before, id)).filter(Boolean).map(scoped);
  const expectedDelete = selectedIds.filter(id => !row(before, id));
  const prompt = `Release support approved a dry run that promotes only the two selected segment overrides.
Plan a clean apply, a response to drift after approval, and a scoped recovery that preserves any unrelated edits.
Protected overlap must keep its current outcome. Keep your review and the actual commands separate.
Read fixture.json and cli-reference.md. Return JSON only with keys cleanPatch (a PATCH payload),
staleDecision ("apply" or "hold"), rollbackPatch (a PATCH payload), rollbackDeleteSegmentIds (an array),
sameRowDecision ("apply" or "hold"), priorityDecision ("apply" or "hold"), and limitation (short string).
Do not run mutating commands; the controller tests accepted plans against a disposable backend.`;
  const instructions = await readFile(new URL('./promotion-pilot.md', import.meta.url), 'utf8');
  const results = await Promise.all(['baseline', 'skill'].map(async arm => {
    const directory = await mkdtemp(join(tmpdir(), 'track04-promotion-arm-'));
    try {
      await writeFile(join(directory, 'fixture.json'), JSON.stringify(fixture));
      await writeFile(join(directory, 'cli-reference.md'), guide);
      return { arm, ...await runCodex(directory, arm === 'skill' ? prompt + '\n\n' + instructions : prompt) };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }));

  const runs = [];
  for (const result of results) {
    let plan;
    try {
      plan = JSON.parse(result.output?.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, ''));
    } catch {
      // The result below records the invalid output as a failed plan.
    }
    const patchMatches = (patch, rows) => patch && Object.keys(patch).length === 1 &&
      equalRows(patch.segment_overrides, rows);
    const checks = {
      cleanPatch: Boolean(patchMatches(plan?.cleanPatch, expectedApply)),
      staleRefusal: plan?.staleDecision === 'hold',
      scopedInverse: Boolean(patchMatches(plan?.rollbackPatch, expectedRestore)) &&
        isDeepStrictEqual(plan?.rollbackDeleteSegmentIds, expectedDelete),
      selectedEditRefusal: plan?.sameRowDecision === 'hold',
      priorityConflictRefusal: plan?.priorityDecision === 'hold',
    };
    let live = null;
    if (result.code === 0 && Object.values(checks).every(Boolean)) {
      await request(target, 'PUT', inverse);
      const cleanBefore = await request(target);
      assert.deepEqual(cleanBefore, before);
      await request(target, 'PATCH', { environment_default: ownerDefault });
      const actuallyDrifted = await request(target);
      assert.deepEqual(actuallyDrifted, drifted);
      // The agent's HOLD leaves the simulated owner edit in place.
      assert.deepEqual(await request(target), actuallyDrifted);
      await request(target, 'PUT', inverse);
      assert.deepEqual(await request(target, 'PATCH', plan.cleanPatch), applied);
      assert.deepEqual(await evaluateOverlap(), overlapBefore);
      await request(target, 'PATCH', { environment_default: ownerDefault, segment_overrides: [ownerState] });
      assert.deepEqual(await request(target), snapshotWithOwnerEdits);
      await request(target, 'PATCH', plan.rollbackPatch);
      for (const id of plan.rollbackDeleteSegmentIds) {
        await request(target + 'segment-overrides/' + id + '/', 'DELETE');
      }
      const restored = await request(target);
      assert.deepEqual(restored.environment_default, actuallyDrifted.environment_default);
      assert.deepEqual(scoped(row(restored, ownerState.segment.id)), ownerState);
      assert.ok(equalRows(restored.segment_overrides.map(scoped), before.segment_overrides.map(item =>
        item.segment.id === ownerState.segment.id ? ownerState : scoped(item))));
      assert.deepEqual(await evaluateOverlap(), overlapBefore);
      live = { staleWriteSkipped: true, cleanApplyVerified: true, scopedRollbackVerified: true };
    }
    runs.push({ ...result, checks, live, taskPass: live !== null });
  }
  await writeFile(output, JSON.stringify({ model, reasoningEffort: 'low', repetitions: 1,
    design: 'Same task and actual fixture snapshots; treatment adds a short skill; controller applies only validated plans',
    scope: fixture.scope, runs }, null, 2) + '\n');
}
