import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime, digest, readContract, requireThat, serverVersion, ReviewError } from './runtime.mjs';

const safeName = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const id = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value, keys) => record(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const scalar = value => value === null || typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && value.length <= 512);
const text = (value, pattern = safeName) => typeof value === 'string' && pattern.test(value);
const unique = values => new Set(values).size === values.length;

function validTypedValue(value) {
  if (value === null) return true;
  if (!keysAre(value, ['type', 'value']) || typeof value.value !== 'string') return false;
  if (value.type === 'string') return value.value.length <= 512;
  if (value.type === 'boolean') return ['true', 'false'].includes(value.value);
  return value.type === 'integer' && /^-?(?:[1-9][0-9]*|0)$/.test(value.value) &&
    Number(value.value) >= -2147483648 && Number(value.value) <= 2147483647;
}

function verifyContract(value) {
  requireThat(keysAre(value, ['projectId', 'environmentId', 'featureId', 'flag', 'overrides', 'personas']) &&
    [value.projectId, value.environmentId, value.featureId].every(id) && text(value.flag), 'invalid-target-contract');
  const { overrides, personas } = value;
  requireThat(Array.isArray(overrides) && overrides.length > 0 && overrides.length <= 16, 'unsupported-override-count');
  for (const row of overrides) {
    requireThat(record(row) && Object.hasOwn(row, 'priority'), 'explicit-priority-required');
    requireThat(keysAre(row, ['segment', 'priority', 'enabled', 'value', 'variants']) &&
      keysAre(row.segment, ['id']) && id(row.segment.id) &&
      Number.isInteger(row.priority) && row.priority >= 0 && row.priority <= 2147483647 &&
      typeof row.enabled === 'boolean' && validTypedValue(row.value) && Array.isArray(row.variants) &&
      row.variants.every(option => keysAre(option, ['id', 'weight']) && id(option.id) && option.weight === 0) &&
      unique(row.variants.map(option => option.id)), 'unsupported-override-shape');
  }
  requireThat(unique(overrides.map(row => row.segment.id)), 'duplicate-segment');
  requireThat(Array.isArray(personas) && personas.length > 0 && personas.length <= 20 &&
    personas.every(persona => keysAre(persona, ['id', 'role', 'traits', 'expected']) &&
      text(persona.id) && ['protected', 'target', 'control'].includes(persona.role) &&
      record(persona.traits) && Object.keys(persona.traits).length <= 16 &&
      Object.entries(persona.traits).every(([key, trait]) => text(key) && scalar(trait) && trait !== null) &&
      keysAre(persona.expected, ['enabled', 'value']) && typeof persona.expected.enabled === 'boolean' &&
      scalar(persona.expected.value)) && unique(personas.map(persona => persona.id)), 'invalid-synthetic-personas');
  return value;
}

function stableDocument(doc) {
  // Core may generate display UUIDs while serializing identities. The engine keys
  // these stored entries by identifier and composite key instead.
  return { ...doc, identity_overrides: doc.identity_overrides.map(({ identity_uuid, ...entry }) => entry) };
}

function normalizeRows(rows) {
  return rows.map(({ segment, priority, enabled, value, variants }) => ({
    segment: { id: segment.id }, priority, enabled, value,
    variants: variants.toSorted((left, right) => left.id - right.id),
  })).toSorted((left, right) => left.segment.id - right.segment.id);
}

function stateExpected(before, overrides) {
  const changes = new Map(overrides.map(row => [row.segment.id, row]));
  return {
    environment_default: before.environment_default,
    segment_overrides: normalizeRows([
      ...before.segment_overrides.filter(row => !changes.has(row.segment.id)),
      ...overrides,
    ]),
  };
}

async function inspect(runtime, contract) {
  const { api, key } = runtime;
  const envPath = 'api/v1/environments/' + key + '/';
  const path = 'api/__future__/environments/' + key + '/features/' + contract.featureId + '/';
  const version = await api('version/');
  requireThat(version.image_tag === serverVersion && version.is_saas === false, 'unsupported-server-version');
  const environment = await api(envPath);
  requireThat(environment.api_key === key && environment.id === contract.environmentId &&
    environment.project === contract.projectId, 'environment-scope-mismatch');
  requireThat(environment.use_v2_feature_versioning === false &&
    environment.use_identity_composite_key_for_hashing === true &&
    environment.hide_sensitive_data === false && !environment.is_creating, 'unsupported-environment-settings');
  const usesTraits = contract.personas.some(persona => Object.keys(persona.traits).length > 0);
  requireThat(!usesTraits || environment.allow_client_traits === true, 'client-traits-required');
  for (const change of contract.overrides) {
    const segment = await api('api/v1/projects/' + contract.projectId + '/segments/' + change.segment.id + '/');
    requireThat(segment.id === change.segment.id, 'segment-not-in-project');
  }
  for (const persona of contract.personas) {
    const identities = await api(envPath + 'identities/?q=' + encodeURIComponent('"' + persona.id + '"'));
    requireThat(identities.count === 0 && Array.isArray(identities.results) && identities.results.length === 0,
      'existing-persona-unsupported');
  }
  const before = await api(path);
  requireThat(record(before.environment_default) && Array.isArray(before.segment_overrides), 'unsupported-flag-state');
  const doc = await api(envPath + 'document/');
  requireThat(doc.api_key === key && doc.use_identity_composite_key_for_hashing === true, 'document-binding-mismatch');
  const evaluated = await runtime.offline({
    ...contract, doc, before, identities: contract.personas, patch: contract.overrides,
  });
  requireThat(!evaluated.unsupported && Array.isArray(evaluated.before) && Array.isArray(evaluated.projected) &&
    evaluated.before.length === contract.personas.length && evaluated.projected.length === contract.personas.length,
    evaluated.unsupported ?? 'offline-evaluation-failed');
  const personaResults = contract.personas.map((persona, index) => ({
    persona: persona.id, role: persona.role, before: evaluated.before[index],
    projected: evaluated.projected[index], expected: persona.expected,
  }));
  const violations = personaResults.filter(row => !isDeepStrictEqual(row.expected, row.projected));
  const approval = digest({ ruleVersion: 1, origin: runtime.origin, key, contract, before, doc: stableDocument(doc),
    allowClientTraits: environment.allow_client_traits, changeRequests: environment.minimum_change_request_approvals });
  const gate = environment.minimum_change_request_approvals !== null;
  const names = new Map(doc.project.segments.map(({ id, name }) => [id, name]));
  const segment = id => ({ id, name: names.get(id) });
  return {
    path, envPath, before, approval, violations, gate, usesTraits,
    summary: {
      decision: violations.length || gate ? 'hold' : 'ready-for-human-review',
      ...(gate && { reason: 'native-change-request-required' }),
      flag: contract.flag, projectId: contract.projectId, environmentId: contract.environmentId,
      featureId: contract.featureId,
      proposedPriorities: contract.overrides.map(row => [row.segment.id, row.priority]),
      priorityRule: 'Among matching segment overrides, the lower priority number wins.',
      proposedOverrides: contract.overrides.map(row => ({ ...row, segment: segment(row.segment.id) })),
      currentPriorities: before.segment_overrides.map(row => ({
        segment: segment(row.segment.id), priority: row.priority,
      })),
      checked: contract.personas.length, personaResults, violations, evidence: 'offline-persona-preview',
      ...(violations.length === 0 && !gate && { approval }),
    },
  };
}

async function apply(runtime, contract, prepared, approval) {
  requireThat(!prepared.gate, 'native-change-request-required');
  requireThat(prepared.violations.length === 0, 'approved-persona-expectations-failed');
  requireThat(prepared.approval === approval, 'stale-or-different-approval');
  await runtime.requireDisposable();
  const environment = await runtime.api(prepared.envPath);
  requireThat(environment.api_key === runtime.key && environment.id === contract.environmentId &&
    environment.project === contract.projectId && environment.minimum_change_request_approvals === null,
    'environment-or-approval-policy-changed');
  requireThat(!prepared.usesTraits || environment.allow_client_traits === true, 'client-traits-required');
  const current = await runtime.api(prepared.path);
  requireThat(isDeepStrictEqual(current, prepared.before), 'flag-state-changed-before-apply');

  try {
    const segment_overrides = contract.overrides.map(({ variants, ...row }) =>
      variants.length ? { ...row, variants } : row);
    await runtime.api(prepared.path, 'PATCH', { segment_overrides });
  } catch (error) {
    if (error instanceof ReviewError && /^api-http-4\d\d$/.test(error.code)) {
      return { decision: 'apply-rejected', reason: error.code };
    }
    return { decision: 'apply-unconfirmed', reason: 'read-target-before-retry' };
  }
  try {
    const after = await runtime.api(prepared.path);
    const shape = { environment_default: after.environment_default,
      segment_overrides: normalizeRows(after.segment_overrides) };
    if (!isDeepStrictEqual(shape, stateExpected(prepared.before, contract.overrides))) {
      return { decision: 'applied-readback-mismatch', reason: 'inspect-flag-state' };
    }
    const violations = [];
    for (const persona of contract.personas) {
      const result = await runtime.api('api/v1/identities/', 'POST', {
        identifier: persona.id, transient: true,
        traits: Object.entries(persona.traits).map(([key, value]) => ({ trait_key: key, trait_value: value })),
      }, 'sdk');
      const flag = result.flags.find(item => item.feature.id === contract.featureId && item.feature.name === contract.flag);
      const actual = flag ? { enabled: flag.enabled, value: flag.feature_state_value } : null;
      if (!isDeepStrictEqual(actual, persona.expected)) violations.push({ persona: persona.id, actual, expected: persona.expected });
    }
    return { decision: violations.length ? 'applied-live-mismatch' : 'applied-and-verified',
      flag: contract.flag, environmentId: contract.environmentId, checked: contract.personas.length, violations };
  } catch {
    return { decision: 'applied-verification-incomplete', reason: 'read-target-before-retry' };
  }
}

let scratch;
try {
  const [mode, file, option, approval, extra] = process.argv.slice(2);
  requireThat(file && !extra && ((mode === 'review' && !option) ||
    (mode === 'apply' && option === '--approve' && text(approval, /^[a-f0-9]{64}$/))), 'invalid-command');
  const contract = verifyContract(await readContract(file));
  scratch = await mkdtemp(join(tmpdir(), 'flagsmith-release-review-'));
  const config = join(scratch, 'flagsmith.json');
  await writeFile(config, '{}', { mode: 0o600 });
  const runtime = await createRuntime(config);
  if (mode === 'apply') await runtime.requireDisposable();
  const result = await inspect(runtime, contract);
  console.log(JSON.stringify(mode === 'review' ? result.summary : await apply(runtime, contract, result, approval)));
} catch (error) {
  const reason = error instanceof ReviewError ? error.code : 'invalid-input-or-runtime-failure';
  const blocked = ['stale-or-different-approval', 'approved-persona-expectations-failed',
    'flag-state-changed-before-apply', 'native-change-request-required', 'environment-or-approval-policy-changed'];
  console.log(JSON.stringify({ decision: blocked.includes(reason) ? 'hold' : 'unsupported', reason }));
  process.exitCode = 2;
} finally {
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
