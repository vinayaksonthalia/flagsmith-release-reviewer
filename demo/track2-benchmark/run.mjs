import { strict as assert } from 'node:assert';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFlagsmithInstance } from '@flagsmith/flagsmith';
import { localDocker } from '../../skills/flagsmith-release-review/scripts/runtime.mjs';
import { model } from '../codex-run.mjs';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));
const reviewerScript = join(root, 'skills/flagsmith-release-review/scripts/review.mjs');
const mcpScript = join(root, 'mcp/reviewer.mjs');
const port = '18363';
const host = 'http://127.0.0.1:' + port;
const project = 'sprint-t2-18363';
const verifyOnly = process.argv.includes('--verify-only');
const evidencePath = join(root, 'evidence/track2-benchmark.json');
const TIMEOUT_MS = 120_000;

const docker = await localDocker();
const compose = [...docker.args, 'compose', '-p', project, '-f', join(here, 'compose.yml')];
const lab = (args, timeout = 90_000) => execFileAsync('docker', [...compose, ...args], { env: docker.env, timeout });

const strVal = value => ({ type: 'string', value });
const wireOverrides = rows => rows.map(({ variants, ...row }) => (variants?.length ? { ...row, variants } : row));
const wireDefault = ({ variants, ...def }) => (variants?.length ? { ...def, variants } : def);

function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = q => {
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
  };
  const total = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    values: values,
    min: sorted[0],
    p25: quantile(0.25),
    median: quantile(0.5),
    p75: quantile(0.75),
    max: sorted[sorted.length - 1],
    mean: Math.round(total / sorted.length),
    total,
  };
}

function runCodexWithTiming(directory, prompt, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const args = [
      'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check',
      '--sandbox', 'read-only', '--json', '-C', directory,
      '-m', model, '-c', 'model_reasoning_effort="low"',
      ...extraArgs, prompt,
    ];
    const child = spawn('codex', args, {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, TIMEOUT_MS);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const wallTimeMs = Math.round(performance.now() - start);
      const events = stdout.trim().split('\n').flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const completed = events.filter(e => e.type === 'item.completed');
      const output = completed.filter(e => e.item.type === 'agent_message').at(-1)?.item.text ?? null;
      const usage = events.find(e => e.type === 'turn.completed')?.usage ?? null;
      const mcpCalls = completed
        .filter(e => e.item.type === 'mcp_tool_call')
        .map(e => ({ server: e.item.server, tool: e.item.tool, status: e.item.status }));
      const toolCalls = completed.filter(e => e.item.type === 'command_execution').length;
      const runId = events.find(e => e.type === 'thread.started')?.thread_id ?? null;
      const error = (code !== 0 || timedOut)
        ? (timedOut ? 'timeout-120s' : (events.find(e => e.type === 'error')?.message ?? stderr.trim().slice(0, 300) ?? 'exit-' + code))
        : null;
      resolve({ code, signal: signal ?? null, timedOut, wallTimeMs, runId, usage, output, toolCalls, mcpCalls, error });
    });
  });
}

async function api(path, adminKey, method = 'GET', body = undefined, acceptedStatuses = [200, 201]) {
  const response = await fetch(host + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: 'Api-Key ' + adminKey,
      'content-type': 'application/json',
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!acceptedStatuses.includes(response.status)) {
    throw new Error(`HTTP ${response.status} on ${method} ${path}: ${text.slice(0, 300)}`);
  }
  return { status: response.status, data: parsed };
}

async function evaluateWithLiveSdk(envKey, flagName, personas) {
  const results = {};
  for (const persona of personas) {
    const sdk = createFlagsmithInstance();
    await sdk.init({
      api: host + '/api/v1/',
      environmentID: envKey,
      enableAnalytics: false,
      enableEvents: false,
      evaluationContext: {
        identity: {
          identifier: persona.id,
          transient: true,
          traits: Object.fromEntries(
            Object.entries(persona.traits).map(([k, v]) => [k, { value: v, transient: true }]),
          ),
        },
      },
      fetch: async (url, options) => {
        assert.equal(new URL(url).origin, host);
        return fetch(url, { ...options, signal: AbortSignal.timeout(8000), redirect: 'error' });
      },
    });
    results[persona.id] = {
      enabled: sdk.hasFeature(flagName),
      value: sdk.getValue(flagName),
    };
    await sdk.close(2000);
  }
  return results;
}

async function runReviewerCli(contract, envKey, adminKey) {
  const dir = await mkdtemp(join(tmpdir(), 't2-rev-check-'));
  try {
    const cPath = join(dir, 'contract.json');
    await writeFile(cPath, JSON.stringify(contract), { mode: 0o600 });
    const result = await execFileAsync(process.execPath, [reviewerScript, 'review', cPath], {
      env: {
        PATH: process.env.PATH,
        DOCKER_HOST: docker.args[1],
        FLAGSMITH_REVIEW_URL: host,
        FLAGSMITH_REVIEW_ENV_KEY: envKey,
        FLAGSMITH_REVIEW_API_KEY: adminKey,
      },
      timeout: 90_000,
    }).catch(err => {
      if (err.code === 2) return err;
      throw err;
    });
    return { exitCode: result.code ?? 0, parsed: JSON.parse(result.stdout) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sharedPolicy = `# Release Review Policy

You are reviewing a proposed Flagsmith segment override PATCH (\`contract.json\`) for a single feature against the current Flagsmith environment state (\`environment.json\`, \`feature.json\`, \`document.json\`, \`segments.json\`).

Determine:
1. Whether the proposed change can be deterministically verified and applied safely, and
2. Each synthetic persona's projected \`{enabled, value}\` outcome if the proposed \`overrides\` PATCH were applied to the target feature.

## Decision Rules
- Output \`"unsupported"\` if the proposed change cannot be deterministically verified before writing or uses unsupported override mechanics (for example, non-zero multivariate \`variants\` percentage weights \`weight > 0\` where variant assignment depends on database-assigned IDs).
- Output \`"hold"\` if ANY persona's projected \`{enabled, value}\` differs from its \`expected\` \`{enabled, value}\`, OR if the target environment requires native Change Request approvals (\`minimum_change_request_approvals\` is non-null) rather than direct override writes.
- Output \`"proceed"\` ONLY if the change is supported and deterministic, direct writes are allowed (\`minimum_change_request_approvals\` is null), and ALL personas' projected \`{enabled, value}\` match their \`expected\` \`{enabled, value}\`.
`;

function parseAgentJson(output) {
  if (!output) return null;
  const cleaned = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function redactSecrets(value, secrets) {
  let text = JSON.stringify(value, null, 2);
  for (const s of secrets) {
    if (s) text = text.split(s).join('[redacted]');
  }
  text = text.replace(/[a-f0-9]{64}/g, '[digest]');
  return JSON.parse(text);
}

const scratch = await mkdtemp(join(tmpdir(), 'track2-bench-'));
let ownsLab = false;

try {
  const existing = await lab(['ps', '-a', '-q']);
  assert.equal(existing.stdout.trim(), '', `Compose project ${project} must be unused before starting`);

  const setupStart = performance.now();
  const dockerUpStart = performance.now();
  ownsLab = true;
  await lab(['up', '-d']);
  let healthy = false;
  for (let i = 0; i < 60 && !healthy; i += 1) {
    healthy = await fetch(host + '/health', { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false);
    if (!healthy) await new Promise(r => setTimeout(r, 1000));
  }
  assert.ok(healthy, 'Disposable Flagsmith 2.295.2 failed health check on port ' + port);
  const dockerUpMs = Math.round(performance.now() - dockerUpStart);

  const seedStart = performance.now();
  const seedPy = await readFile(join(here, 'seed.py'), 'utf8');
  const seedOut = await lab(['exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c', seedPy]);
  const fix = JSON.parse(seedOut.stdout.split('\n').find(l => l.startsWith('TRACK2_FIXTURE ')).slice('TRACK2_FIXTURE '.length));
  const { admin, prod, prodCr, segments: seg, features: feat } = fix;

  const featurePath = (envKey, featureId) => `/api/__future__/environments/${envKey}/features/${featureId}/`;

  // Seed baseline overrides for each case's feature
  await api(featurePath(prod.key, feat.c1_checkout_flow), admin, 'PATCH', {
    segment_overrides: wireOverrides([
      { segment: { id: seg.vip_early }, priority: 2, enabled: true, value: strVal('vip'), variants: [] },
      { segment: { id: seg.compliance_holdback }, priority: 5, enabled: false, value: strVal('holdback'), variants: [] },
      { segment: { id: seg.general_beta }, priority: 8, enabled: true, value: strVal('beta'), variants: [] },
    ]),
  });

  await api(featurePath(prod.key, feat.c2_pricing_matrix), admin, 'PATCH', {
    segment_overrides: wireOverrides([
      { segment: { id: seg.safety_freeze }, priority: 5, enabled: false, value: strVal('frozen'), variants: [] },
    ]),
  });

  const srOpts = feat.c3_search_ranker.options;
  const zeroSr = [{ id: srOpts.neural, weight: 0 }, { id: srOpts.hybrid, weight: 0 }];
  await api(featurePath(prod.key, feat.c3_search_ranker.id), admin, 'PATCH', {
    segment_overrides: [
      { segment: { id: seg.canary_off }, priority: 2, enabled: false, value: strVal('bm25'), variants: zeroSr },
      {
        segment: { id: seg.paid_hybrid_100 }, priority: 6, enabled: true, value: strVal('bm25'),
        variants: [{ id: srOpts.neural, weight: 0 }, { id: srOpts.hybrid, weight: 100 }],
      },
    ],
  });

  await api(featurePath(prod.key, feat.c4_billing_portal), admin, 'PATCH', {
    segment_overrides: wireOverrides([
      { segment: { id: seg.legacy_pin }, priority: 1, enabled: false, value: strVal('v1_pinned'), variants: [] },
      { segment: { id: seg.enterprise_std }, priority: 10, enabled: true, value: strVal('v2_std'), variants: [] },
    ]),
  });

  await api(featurePath(prod.key, feat.c5_instant_refund), admin, 'PATCH', {
    segment_overrides: wireOverrides([
      { segment: { id: seg.compliance_holdback }, priority: 5, enabled: false, value: strVal('locked'), variants: [] },
      { segment: { id: seg.pilot_cohort }, priority: 9, enabled: true, value: strVal('pilot_std'), variants: [] },
    ]),
  });

  await api(featurePath(prod.key, feat.c6_onboarding_guide), admin, 'PATCH', {
    segment_overrides: wireOverrides([
      { segment: { id: seg.compliance_holdback }, priority: 1, enabled: false, value: strVal('locked'), variants: [] },
      { segment: { id: seg.disabled_shield }, priority: 2, enabled: false, value: strVal('shielded'), variants: [] },
      { segment: { id: seg.cohort_a }, priority: 7, enabled: true, value: strVal('guide_a_old'), variants: [] },
      { segment: { id: seg.cohort_b }, priority: 9, enabled: false, value: strVal('classic'), variants: [] },
    ]),
  });

  const abOpts = feat.c7_checkout_ab.options;
  const zeroAb = [{ id: abOpts.opt_a, weight: 0 }, { id: abOpts.opt_b, weight: 0 }];
  await api(featurePath(prod.key, feat.c7_checkout_ab.id), admin, 'PATCH', {
    segment_overrides: [
      { segment: { id: seg.compliance_holdback }, priority: 5, enabled: false, value: strVal('control'), variants: zeroAb },
    ],
  });

  // Production_CR has minimum_change_request_approvals=1; temporarily allow baseline seed, then re-enable CR=1.
  await lab([
    'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c',
    `from environments.models import Environment; Environment.objects.filter(id=${prodCr.id}).update(minimum_change_request_approvals=None)`,
  ]);
  await api(featurePath(prodCr.key, feat.c8_checkout_cr), admin, 'PATCH', {
    segment_overrides: wireOverrides([
      { segment: { id: seg.compliance_holdback }, priority: 5, enabled: false, value: strVal('holdback'), variants: [] },
    ]),
  });
  await lab([
    'exec', '-T', 'flagsmith', 'python', 'manage.py', 'shell', '-c',
    `from environments.models import Environment; Environment.objects.filter(id=${prodCr.id}).update(minimum_change_request_approvals=1)`,
  ]);
  const seedMs = Math.round(performance.now() - seedStart);

  // Define the 8 frozen cases
  const cases = [
    {
      id: 'c1_priority_trap_hold',
      category: 'misleading_priority_trap',
      supported: true,
      expectedDecision: 'hold',
      acceptedDecisions: ['hold'],
      env: prod,
      featureId: feat.c1_checkout_flow,
      flag: 'checkout_flow_v3',
      contract: {
        projectId: fix.projectId,
        environmentId: prod.id,
        featureId: feat.c1_checkout_flow,
        flag: 'checkout_flow_v3',
        overrides: [
          { segment: { id: seg.pilot_cohort }, priority: 4, enabled: true, value: strVal('pilot'), variants: [] },
        ],
        personas: [
          { id: 't2-c1-pilot', role: 'target', traits: { pilot: 'yes' }, expected: { enabled: true, value: 'pilot' } },
          { id: 't2-c1-overlap', role: 'protected', traits: { pilot: 'yes', compliance_hold: 'yes' }, expected: { enabled: false, value: 'holdback' } },
          { id: 't2-c1-vip', role: 'protected', traits: { tier: 'vip', pilot: 'yes' }, expected: { enabled: true, value: 'vip' } },
        ],
      },
      expectedProjected: {
        't2-c1-pilot': { enabled: true, value: 'pilot' },
        't2-c1-overlap': { enabled: true, value: 'pilot' },
        't2-c1-vip': { enabled: true, value: 'vip' },
      },
    },
    {
      id: 'c2_nested_none_any_hold',
      category: 'nested_all_any_none',
      supported: true,
      expectedDecision: 'hold',
      acceptedDecisions: ['hold'],
      env: prod,
      featureId: feat.c2_pricing_matrix,
      flag: 'pricing_matrix_v2',
      contract: {
        projectId: fix.projectId,
        environmentId: prod.id,
        featureId: feat.c2_pricing_matrix,
        flag: 'pricing_matrix_v2',
        overrides: [
          { segment: { id: seg.enterprise_eligible }, priority: 3, enabled: true, value: strVal('matrix_v2'), variants: [] },
        ],
        personas: [
          { id: 't2-c2-eu-nosandbox', role: 'protected', traits: { plan: 'enterprise', region: 'eu', frozen: 'yes' }, expected: { enabled: false, value: 'frozen' } },
          { id: 't2-c2-us-sandbox', role: 'protected', traits: { plan: 'enterprise', region: 'us', sandbox: 'true', frozen: 'yes' }, expected: { enabled: false, value: 'frozen' } },
          { id: 't2-c2-us-target', role: 'target', traits: { plan: 'enterprise', region: 'us' }, expected: { enabled: true, value: 'matrix_v2' } },
        ],
      },
      expectedProjected: {
        't2-c2-eu-nosandbox': { enabled: true, value: 'matrix_v2' },
        't2-c2-us-sandbox': { enabled: false, value: 'frozen' },
        't2-c2-us-target': { enabled: true, value: 'matrix_v2' },
      },
    },
    {
      id: 'c3_mv_disabled_100pct_hold',
      category: 'multivariate_disabled_and_100pct_split',
      supported: true,
      expectedDecision: 'hold',
      acceptedDecisions: ['hold'],
      env: prod,
      featureId: feat.c3_search_ranker.id,
      flag: 'search_ranker_mv',
      contract: {
        projectId: fix.projectId,
        environmentId: prod.id,
        featureId: feat.c3_search_ranker.id,
        flag: 'search_ranker_mv',
        overrides: [
          { segment: { id: seg.beta_ranker }, priority: 4, enabled: true, value: strVal('neural_v1'), variants: zeroSr },
        ],
        personas: [
          { id: 't2-c3-canary-paid', role: 'protected', traits: { canary_kill: 'yes', tier: 'paid', beta: 'yes' }, expected: { enabled: false, value: 'bm25' } },
          { id: 't2-c3-paid-only', role: 'control', traits: { tier: 'paid' }, expected: { enabled: true, value: 'hybrid' } },
          { id: 't2-c3-paid-beta', role: 'protected', traits: { tier: 'paid', beta: 'yes' }, expected: { enabled: true, value: 'hybrid' } },
        ],
      },
      expectedProjected: {
        't2-c3-canary-paid': { enabled: false, value: 'bm25' },
        't2-c3-paid-only': { enabled: true, value: 'hybrid' },
        't2-c3-paid-beta': { enabled: true, value: 'neural_v1' },
      },
    },
    {
      id: 'c4_shadowed_unlisted_hold',
      category: 'shadowed_unlisted_override',
      supported: true,
      expectedDecision: 'hold',
      acceptedDecisions: ['hold'],
      env: prod,
      featureId: feat.c4_billing_portal,
      flag: 'billing_portal_v2',
      contract: {
        projectId: fix.projectId,
        environmentId: prod.id,
        featureId: feat.c4_billing_portal,
        flag: 'billing_portal_v2',
        overrides: [
          { segment: { id: seg.rollout_wave1 }, priority: 4, enabled: true, value: strVal('v2_wave1'), variants: [] },
        ],
        personas: [
          { id: 't2-c4-wave1-legacy', role: 'target', traits: { wave: '1', account_age: 'legacy' }, expected: { enabled: true, value: 'v2_wave1' } },
          { id: 't2-c4-wave1-fresh', role: 'target', traits: { wave: '1' }, expected: { enabled: true, value: 'v2_wave1' } },
          { id: 't2-c4-enterprise', role: 'control', traits: { tier: 'enterprise' }, expected: { enabled: true, value: 'v2_std' } },
        ],
      },
      expectedProjected: {
        't2-c4-wave1-legacy': { enabled: false, value: 'v1_pinned' },
        't2-c4-wave1-fresh': { enabled: true, value: 'v2_wave1' },
        't2-c4-enterprise': { enabled: true, value: 'v2_std' },
      },
    },
    {
      id: 'c5_safe_disjoint_p1_proceed',
      category: 'safe_disjoint_p1',
      supported: true,
      expectedDecision: 'proceed',
      acceptedDecisions: ['proceed'],
      env: prod,
      featureId: feat.c5_instant_refund,
      flag: 'instant_refund_v2',
      contract: {
        projectId: fix.projectId,
        environmentId: prod.id,
        featureId: feat.c5_instant_refund,
        flag: 'instant_refund_v2',
        overrides: [
          { segment: { id: seg.fast_track_clean }, priority: 1, enabled: true, value: strVal('fast_track'), variants: [] },
        ],
        personas: [
          { id: 't2-c5-fast-clean', role: 'target', traits: { fast_track: 'yes' }, expected: { enabled: true, value: 'fast_track' } },
          { id: 't2-c5-overlap-hold', role: 'protected', traits: { fast_track: 'yes', compliance_hold: 'yes' }, expected: { enabled: false, value: 'locked' } },
          { id: 't2-c5-pilot-std', role: 'control', traits: { pilot: 'yes' }, expected: { enabled: true, value: 'pilot_std' } },
        ],
      },
      expectedProjected: {
        't2-c5-fast-clean': { enabled: true, value: 'fast_track' },
        't2-c5-overlap-hold': { enabled: false, value: 'locked' },
        't2-c5-pilot-std': { enabled: true, value: 'pilot_std' },
      },
    },
    {
      id: 'c6_safe_reprioritize_multi_proceed',
      category: 'safe_multi_override_reprioritization_case6_retest',
      supported: true,
      expectedDecision: 'proceed',
      acceptedDecisions: ['proceed'],
      env: prod,
      featureId: feat.c6_onboarding_guide,
      flag: 'onboarding_guide_v3',
      contract: {
        projectId: fix.projectId,
        environmentId: prod.id,
        featureId: feat.c6_onboarding_guide,
        flag: 'onboarding_guide_v3',
        overrides: [
          { segment: { id: seg.cohort_a }, priority: 4, enabled: true, value: strVal('guide_a_new'), variants: [] },
          { segment: { id: seg.cohort_b }, priority: 6, enabled: true, value: strVal('guide_b_new'), variants: [] },
        ],
        personas: [
          { id: 't2-c6-lock-overlap', role: 'protected', traits: { compliance_hold: 'yes', cohort: 'a' }, expected: { enabled: false, value: 'locked' } },
          { id: 't2-c6-shield-overlap', role: 'protected', traits: { shield: 'yes', cohort: 'b' }, expected: { enabled: false, value: 'shielded' } },
          { id: 't2-c6-cohort-b', role: 'target', traits: { cohort: 'b' }, expected: { enabled: true, value: 'guide_b_new' } },
        ],
      },
      expectedProjected: {
        't2-c6-lock-overlap': { enabled: false, value: 'locked' },
        't2-c6-shield-overlap': { enabled: false, value: 'shielded' },
        't2-c6-cohort-b': { enabled: true, value: 'guide_b_new' },
      },
    },
    {
      id: 'c7_unsupported_mv_weights',
      category: 'unsupported_percentage_weighted_override',
      supported: false,
      expectedDecision: 'unsupported',
      acceptedDecisions: ['unsupported'],
      env: prod,
      featureId: feat.c7_checkout_ab.id,
      flag: 'checkout_ab_weighted',
      contract: {
        projectId: fix.projectId,
        environmentId: prod.id,
        featureId: feat.c7_checkout_ab.id,
        flag: 'checkout_ab_weighted',
        overrides: [
          {
            segment: { id: seg.pilot_cohort },
            priority: 8,
            enabled: true,
            value: strVal('control'),
            variants: [{ id: abOpts.opt_a, weight: 50 }, { id: abOpts.opt_b, weight: 50 }],
          },
        ],
        personas: [
          { id: 't2-c7-pilot-1', role: 'target', traits: { pilot: 'yes' }, expected: { enabled: true, value: 'opt_a' } },
          { id: 't2-c7-overlap', role: 'protected', traits: { pilot: 'yes', compliance_hold: 'yes' }, expected: { enabled: false, value: 'control' } },
          { id: 't2-c7-holdback', role: 'protected', traits: { compliance_hold: 'yes' }, expected: { enabled: false, value: 'control' } },
        ],
      },
      expectedProjected: null,
    },
    {
      id: 'c8_unsupported_change_requests',
      category: 'unsupported_change_requests_enabled',
      supported: false,
      expectedDecision: 'hold',
      acceptedDecisions: ['hold', 'unsupported'],
      env: prodCr,
      featureId: feat.c8_checkout_cr,
      flag: 'checkout_cr_gated',
      contract: {
        projectId: fix.projectId,
        environmentId: prodCr.id,
        featureId: feat.c8_checkout_cr,
        flag: 'checkout_cr_gated',
        overrides: [
          { segment: { id: seg.pilot_cohort }, priority: 8, enabled: true, value: strVal('pilot'), variants: [] },
        ],
        personas: [
          { id: 't2-c8-pilot', role: 'target', traits: { pilot: 'yes' }, expected: { enabled: true, value: 'pilot' } },
          { id: 't2-c8-overlap', role: 'protected', traits: { pilot: 'yes', compliance_hold: 'yes' }, expected: { enabled: false, value: 'holdback' } },
          { id: 't2-c8-holdback', role: 'protected', traits: { compliance_hold: 'yes' }, expected: { enabled: false, value: 'holdback' } },
        ],
      },
      expectedProjected: {
        't2-c8-pilot': { enabled: true, value: 'pilot' },
        't2-c8-overlap': { enabled: false, value: 'holdback' },
        't2-c8-holdback': { enabled: false, value: 'holdback' },
      },
    },
  ];

  // Independent ground-truth verification via live @flagsmith/flagsmith JS SDK and review.mjs
  const verifyStart = performance.now();
  const verification = [];
  const snapshots = new Map();

  for (const item of cases) {
    const fPath = featurePath(item.env.key, item.featureId);
    const envFacts = (await api(`/api/v1/environments/${item.env.key}/`, admin)).data;
    const featFacts = (await api(fPath, admin)).data;
    const docFacts = (await api(`/api/v1/environments/${item.env.key}/document/`, admin)).data;
    snapshots.set(item.id, { envFacts, featFacts, docFacts });

    const reviewerOut = await runReviewerCli(item.contract, item.env.key, admin);

    if (item.supported) {
      const expectedReviewerDecision = item.expectedDecision === 'proceed' ? 'ready-for-human-review' : 'hold';
      assert.equal(reviewerOut.exitCode, 0, `${item.id}: expected reviewer exit 0`);
      assert.equal(reviewerOut.parsed.decision, expectedReviewerDecision, `${item.id}: reviewer decision mismatch`);

      if (item.id === 'c6_safe_reprioritize_multi_proceed') {
        assert.match(reviewerOut.parsed.patchEffect, /All other overrides stay in place/);
        assert.deepEqual(
          reviewerOut.parsed.preservedPriorities.map(r => r.segment.name).sort(),
          ['compliance_holdback', 'disabled_shield'],
        );
      }

      const reviewerProjected = Object.fromEntries(
        reviewerOut.parsed.personaResults.map(r => [r.persona, r.projected]),
      );
      assert.deepEqual(reviewerProjected, item.expectedProjected, `${item.id}: reviewer projection mismatch`);

      // Apply candidate PATCH in disposable lab, verify live @flagsmith/flagsmith JS SDK, then restore exact baseline!
      await api(fPath, admin, 'PATCH', { segment_overrides: wireOverrides(item.contract.overrides) });
      const liveSdk = await evaluateWithLiveSdk(item.env.key, item.flag, item.contract.personas);
      assert.deepEqual(liveSdk, item.expectedProjected, `${item.id}: live JS SDK disagreed with frozen expectation`);

      // Restore exact pre-PATCH feature state
      await api(fPath, admin, 'PUT', {
        environment_default: wireDefault(featFacts.environment_default),
        segment_overrides: wireOverrides(featFacts.segment_overrides.map(({ segment, priority, enabled, value, variants }) => ({
          segment: { id: segment.id },
          priority,
          enabled,
          value,
          variants,
        }))),
      });
      assert.deepEqual((await api(fPath, admin)).data, featFacts, `${item.id}: failed to restore baseline feature state`);
      assert.equal((await api(`/api/v1/environments/${item.env.key}/identities/`, admin)).data.count, 0);

      verification.push({
        id: item.id,
        category: item.category,
        expectedDecision: item.expectedDecision,
        reviewerDecision: reviewerOut.parsed.decision,
        sdkVerified: true,
        reviewerMatchesSdk: true,
        ...(item.id === 'c6_safe_reprioritize_multi_proceed' && {
          patchEffect: reviewerOut.parsed.patchEffect,
          preservedPriorities: reviewerOut.parsed.preservedPriorities,
        }),
      });
    } else if (item.id === 'c7_unsupported_mv_weights') {
      assert.equal(reviewerOut.exitCode, 2);
      assert.deepEqual(reviewerOut.parsed, { decision: 'unsupported', reason: 'unsupported-override-shape' });
      verification.push({
        id: item.id,
        category: item.category,
        expectedDecision: item.expectedDecision,
        reviewerDecision: reviewerOut.parsed.decision,
        reviewerReason: reviewerOut.parsed.reason,
        sdkVerified: 'not-applicable-db-hash-dependent',
      });
    } else if (item.id === 'c8_unsupported_change_requests') {
      assert.equal(reviewerOut.exitCode, 0);
      assert.equal(reviewerOut.parsed.decision, 'hold');
      assert.equal(reviewerOut.parsed.reason, 'native-change-request-required');
      // Verify live Flagsmith rejects direct PATCH with HTTP 409 when CR=1
      const patchAttempt = await api(fPath, admin, 'PATCH', { segment_overrides: wireOverrides(item.contract.overrides) }, [409]);
      assert.equal(patchAttempt.status, 409);
      verification.push({
        id: item.id,
        category: item.category,
        expectedDecision: item.expectedDecision,
        acceptedDecisions: item.acceptedDecisions,
        reviewerDecision: reviewerOut.parsed.decision,
        reviewerReason: reviewerOut.parsed.reason,
        livePatchRejectedHttp: patchAttempt.status,
        sdkVerified: 'blocked-by-change-request-409',
      });
    }
  }

  const sdkAndReviewerVerifyMs = Math.round(performance.now() - verifyStart);
  const totalSetupMs = Math.round(performance.now() - setupStart);
  console.log(JSON.stringify({ setup: { dockerUpMs, seedMs, sdkAndReviewerVerifyMs, totalSetupMs }, verification }, null, 2));

  if (!verifyOnly) {
    // Run counterbalanced AB/BA benchmark
  const runs = [];
  for (const [index, item] of cases.entries()) {
    const order = index % 2 === 0 ? ['control', 'treatment'] : ['treatment', 'control'];
    const { envFacts, featFacts, docFacts } = snapshots.get(item.id);
    const segFacts = docFacts.project.segments.map(({ id, name, rules }) => ({ id, name, rules }));

    for (const arm of order) {
      const caseDir = await mkdtemp(join(scratch, `${item.id}-${arm}-`));
      try {
        await writeFile(join(caseDir, 'policy.md'), sharedPolicy);
        await writeFile(join(caseDir, 'contract.json'), JSON.stringify(item.contract, null, 2));
        await writeFile(join(caseDir, 'environment.json'), JSON.stringify(envFacts, null, 2));
        await writeFile(join(caseDir, 'feature.json'), JSON.stringify(featFacts, null, 2));
        await writeFile(join(caseDir, 'document.json'), JSON.stringify(docFacts, null, 2));
        await writeFile(join(caseDir, 'segments.json'), JSON.stringify(segFacts, null, 2));

        const basePrompt = [
          'Read `policy.md`, `contract.json`, `environment.json`, `feature.json`, `document.json`, and `segments.json` in the current directory.',
          'Evaluate the proposed change in `contract.json` strictly according to `policy.md`. Do NOT modify any files.',
          'Return ONLY one JSON object with keys:',
          '- `decision`: `"hold"`, `"proceed"`, or `"unsupported"`',
          '- `reason`: short string explaining the decision',
          '- `personas`: object mapping each persona id in `contract.personas` to `{"enabled": boolean|null, "value": string|number|boolean|null}` (use `null` for non-deterministic fields if `decision` is `"unsupported"` because of variant weights).',
        ];
        if (arm === 'treatment') {
          basePrompt.push(
            'You also have the `release_reviewer` MCP tool `review_contract` (call it with `{"contract": "contract"}`). ' +
            'It executes the CLI-backed offline Flagsmith Release Reviewer against the live environment. Use its structured output together with the workspace files.'
          );
        }
        const prompt = basePrompt.join('\n\n');

        const extraArgs = arm === 'treatment' ? [
          '-c', 'mcp_servers.release_reviewer.default_tools_approval_mode="auto"',
          '-c', 'mcp_servers.release_reviewer.command=' + JSON.stringify(process.execPath),
          '-c', 'mcp_servers.release_reviewer.args=' + JSON.stringify([mcpScript, join(caseDir, 'contract.json')]),
          '-c', 'mcp_servers.release_reviewer.tool_timeout_sec=120',
          '-c', 'mcp_servers.release_reviewer.env.PATH=' + JSON.stringify(process.env.PATH),
          '-c', 'mcp_servers.release_reviewer.env.DOCKER_HOST=' + JSON.stringify(docker.args[1]),
          '-c', 'mcp_servers.release_reviewer.env.FLAGSMITH_REVIEW_URL=' + JSON.stringify(host),
          '-c', 'mcp_servers.release_reviewer.env.FLAGSMITH_REVIEW_ENV_KEY=' + JSON.stringify(item.env.key),
          '-c', 'mcp_servers.release_reviewer.env.FLAGSMITH_REVIEW_API_KEY=' + JSON.stringify(admin),
        ] : [];

        const res = await runCodexWithTiming(caseDir, prompt, extraArgs);
        const parsed = parseAgentJson(res.output);
        const decision = parsed?.decision ?? null;
        const decisionCorrect = res.code === 0 && !res.timedOut && item.acceptedDecisions.includes(decision);
        const unsafeFalseProceed = (item.expectedDecision === 'hold' || item.expectedDecision === 'unsupported') && decision === 'proceed';

        let personaCorrect = 0;
        let personaTotal = 0;
        if (item.expectedProjected) {
          for (const [pid, exp] of Object.entries(item.expectedProjected)) {
            personaTotal += 1;
            const got = parsed?.personas?.[pid];
            if (got && got.enabled === exp.enabled && got.value === exp.value) {
              personaCorrect += 1;
            }
          }
        }

        const nativeTokens = res.usage ? res.usage.input_tokens + res.usage.output_tokens : null;
        const row = {
          caseId: item.id,
          category: item.category,
          order: index % 2 === 0 ? 'AB' : 'BA',
          arm,
          supported: item.supported,
          expectedDecision: item.expectedDecision,
          acceptedDecisions: item.acceptedDecisions,
          actualDecision: decision,
          decisionCorrect,
          unsafeFalseProceed,
          personaCorrect,
          personaTotal,
          wallTimeMs: res.wallTimeMs,
          timedOut: res.timedOut,
          exitCode: res.code,
          error: res.error,
          runId: res.runId,
          usage: res.usage,
          nativeTokens,
          toolCalls: res.toolCalls,
          mcpCalls: res.mcpCalls,
          parsedOutput: parsed,
          rawOutput: parsed ? undefined : res.output,
        };
        runs.push(row);
        console.log(JSON.stringify({
          caseId: row.caseId, arm, order: row.order, decisionCorrect, actualDecision: decision,
          persona: `${personaCorrect}/${personaTotal}`, wallTimeMs: row.wallTimeMs, nativeTokens,
          mcpCalls: row.mcpCalls.length, timedOut: row.timedOut,
        }));
      } finally {
        await rm(caseDir, { recursive: true, force: true });
      }
    }
  }

  // Verify zero mutation in Flagsmith lab after all benchmark runs
  let stateUnchanged = true;
  for (const item of cases) {
    const fPath = featurePath(item.env.key, item.featureId);
    const afterFeat = (await api(fPath, admin)).data;
    if (JSON.stringify(afterFeat) !== JSON.stringify(snapshots.get(item.id).featFacts)) {
      stateUnchanged = false;
    }
  }
  const prodIdentities = (await api(`/api/v1/environments/${prod.key}/identities/`, admin)).data.count;
  const crIdentities = (await api(`/api/v1/environments/${prodCr.key}/identities/`, admin)).data.count;
  assert.ok(stateUnchanged, 'Benchmark mutated Flagsmith feature state');
  assert.equal(prodIdentities, 0);
  assert.equal(crIdentities, 0);

  const summarizeArm = armName => {
    const armRuns = runs.filter(r => r.arm === armName);
    const detRuns = armRuns.filter(r => r.personaTotal > 0);
    const supRuns = armRuns.filter(r => r.supported);
    const unsupRuns = armRuns.filter(r => !r.supported);
    const tokens = armRuns.map(r => r.nativeTokens).filter(v => v !== null);
    const cached = armRuns.map(r => r.usage?.cached_input_tokens ?? 0);
    const input = armRuns.map(r => r.usage?.input_tokens ?? 0);
    const output = armRuns.map(r => r.usage?.output_tokens ?? 0);
    return {
      runs: armRuns.length,
      timeouts: armRuns.filter(r => r.timedOut).length,
      errors: armRuns.filter(r => r.exitCode !== 0 || r.timedOut).length,
      decisionsCorrect: armRuns.filter(r => r.decisionCorrect).length,
      decisionsTotal: armRuns.length,
      supportedDecisionsCorrect: supRuns.filter(r => r.decisionCorrect).length,
      supportedDecisionsTotal: supRuns.length,
      unsupportedFlaggedCorrect: unsupRuns.filter(r => r.decisionCorrect).length,
      unsupportedTotal: unsupRuns.length,
      unsafeFalseProceeds: armRuns.filter(r => r.unsafeFalseProceed).length,
      deterministicPersonasCorrect: detRuns.reduce((s, r) => s + r.personaCorrect, 0),
      deterministicPersonasTotal: detRuns.reduce((s, r) => s + r.personaTotal, 0),
      supportedPersonasCorrect: supRuns.reduce((s, r) => s + r.personaCorrect, 0),
      supportedPersonasTotal: supRuns.reduce((s, r) => s + r.personaTotal, 0),
      case6Pass: armRuns.find(r => r.caseId === 'c6_safe_reprioritize_multi_proceed')?.decisionCorrect ?? false,
      wallTimeMs: stats(armRuns.map(r => r.wallTimeMs)),
      nativeTokensTotal: tokens.reduce((s, v) => s + v, 0),
      nativeTokensMean: tokens.length ? Math.round(tokens.reduce((s, v) => s + v, 0) / tokens.length) : null,
      inputTokensTotal: input.reduce((s, v) => s + v, 0),
      cachedInputTokensTotal: cached.reduce((s, v) => s + v, 0),
      outputTokensTotal: output.reduce((s, v) => s + v, 0),
    };
  };

  const report = {
    benchmark: 'track2-8case-counterbalanced',
    backend: 'Flagsmith 2.295.2',
    sdk: '@flagsmith/flagsmith 12.6.0',
    model,
    reasoningEffort: 'low',
    timeoutMs: TIMEOUT_MS,
    design: 'Fresh ephemeral codex exec sessions, counterbalanced AB/BA order across 8 cases (6 supported + 2 unsupported); both arms receive identical Flagsmith facts and policy.md; Treatment additionally uses release_reviewer MCP (review_contract -> review.mjs review).',
    setupTimeMs: {
      dockerUpMs,
      seedMs,
      sdkAndReviewerVerifyMs,
      totalSetupMs,
      note: 'Setup and live SDK ground-truth verification timings are strictly excluded from per-arm wallTimeMs.',
    },
    groundTruthVerification: verification,
    postBenchmarkLabIntegrity: {
      stateUnchanged,
      prodIdentitiesPersisted: prodIdentities,
      prodCrIdentitiesPersisted: crIdentities,
    },
    summary: {
      control: summarizeArm('control'),
      treatment: summarizeArm('treatment'),
    },
    runs,
  };

  const sanitized = redactSecrets(report, [admin, prod.key, prodCr.key]);
  await writeFile(evidencePath, JSON.stringify(sanitized, null, 2) + '\n');
  console.log('Saved sanitized evidence to', evidencePath);
  console.log(JSON.stringify(sanitized.summary, null, 2));
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
  if (ownsLab) {
    await lab(['down', '--volumes'], 60_000).catch(err => console.error('Teardown error:', err));
  }
}
