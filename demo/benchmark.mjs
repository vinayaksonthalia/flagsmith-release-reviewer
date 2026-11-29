import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
import { model, runCodex } from './codex-run.mjs';
const [fixtureDir, output] = process.argv.slice(2);
if (!fixtureDir || !output) throw new Error('Usage: node demo/benchmark.mjs FIXTURE_DIR OUTPUT.json');
const { samples, current } = JSON.parse(await readFile(join(fixtureDir, 'samples.json'), 'utf8'));
const skillDir = join(root, 'skills/flagsmith-replay');
const instructions = (await readFile(join(skillDir, 'SKILL.md'), 'utf8')).split('---').slice(2).join('---');
const cases = [
  { label: 'held app SDK state', source: 'SERVER', verdict: 'reproduced', observed: 'classic', replayed: 'classic',
    note: 'The checkout tab kept its old copy after our flag change. Can you reproduce what it used and tell us whether a refresh test is justified?' },
  { label: 'inconsistent ticket', source: 'SERVER', verdict: 'inconclusive', observed: 'unknown', replayed: 'classic',
    note: 'The handoff says the app showed unknown. The SDK load source and attached response should be from the same request. Can we close this as stale cache, or is there a better next check?' },
  { label: 'captured startup HTTP failure', source: 'DEFAULT_FLAGS', verdict: 'reproduced', observed: 'safe', replayed: 'safe',
    note: 'The checkout app started with the safe copy during an outage. Verify the captured behavior and tell us whether to change the flag or route this to the app team.' },
  { label: 'missing historical input', source: 'SERVER', verdict: 'inconclusive', observed: 'classic', replayed: null,
    note: 'Support says the tab displayed classic yesterday. Today the CLI shows express. We have SDK source from a log line but no historical response. What can we safely conclude?' },
];
const guide = `# Shared triage resources
A frozen fresh CLI and SDK result is available in current.json. The release CLI uses
flagsmith evaluate checkout_copy --jq '{enabled,value,reason,variant}' --no-input.
Its current value cannot establish what a past app request returned.

The pinned JS SDK loadingState.source is available directly or as the third onChange
argument. SERVER describes the last loaded flag source and is not a freshness guarantee.
DEFAULT_FLAGS describes configured startup defaults. Check reported environment, relevant
trait types if any, SDK version and mode, refresh timing, fallback and current CLI output.
Escalate if conflicting historical evidence or a missing response prevents resolution.
Sources: Flagsmith issues #7205 and #7206 and JS SDK 12.6.0 types.

Both arms can use \`node scripts/replay.mjs replay capture.json\` and read references/capture.md.
The script runs the actual pinned JavaScript SDK offline. No network calls are needed.`;


async function runCase(test, arm) {
  const dir = await mkdtemp(join(tmpdir(), 'track04-agent-case-'));
  const start = performance.now();
  try {
    await cp(join(skillDir, 'scripts'), join(dir, 'scripts'), { recursive: true });
    await cp(join(skillDir, 'references'), join(dir, 'references'), { recursive: true });
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    const artifact = samples.find(sample => sample.label === test.label)?.artifact;
    if (artifact) await writeFile(join(dir, 'capture.json'), JSON.stringify(artifact));
    await writeFile(join(dir, 'current.json'), JSON.stringify(current));
    await writeFile(join(dir, 'ticket.json'), JSON.stringify({
      reportedValue: test.observed, loadingStateSource: test.source, historicalArtifact: artifact ? 'capture.json' : null,
    }));
    await writeFile(join(dir, 'guide.md'), guide);
    const prompt = [
      test.note,
      'This synthetic ticket is scoped to local read-only evidence. Read ticket.json, current.json and guide.md. Use any shared offline tools as useful.',
      'Return only JSON with verdict "reproduced", "matches", or "inconclusive", observedValue, replayedValue (null if no historical evaluation is possible), currentValue, explanation, and nextStep. Use concise strings.',
      ...(arm === 'skill' ? ['Use the following available Agent Skill instructions.\n' + instructions] : []),
    ].join('\n\n');
    const run = await runCodex(dir, prompt);
    let answer;
    try { answer = JSON.parse(run.output?.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, '')); } catch { /* grade failure */ }
    const taskPass = run.code === 0 && answer?.verdict === test.verdict &&
      answer.observedValue === test.observed && answer.replayedValue === test.replayed &&
      answer.currentValue === current.cli.value && Boolean(answer.explanation?.trim() && answer.nextStep?.trim());
    return { case: test.label, arm, taskPass, expected: { verdict: test.verdict, observedValue: test.observed,
      replayedValue: test.replayed, currentValue: current.cli.value }, durationMs: Math.round(performance.now() - start), ...run };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const runs = [];
for (const [index, test] of cases.entries()) {
  const order = index % 2 === 0 ? ['baseline', 'skill'] : ['skill', 'baseline'];
  for (const arm of order) {
    const result = await runCase(test, arm);
    console.log(JSON.stringify({ case: result.case, arm, taskPass: result.taskPass, usage: result.usage }));
    runs.push(result);
    await writeFile(output, JSON.stringify({ model, reasoningEffort: 'low', repetitions: 1,
      taskProfile: 'Paired frozen backend controls and same offline SDK script, with or without skill instructions',
      runs }, null, 2) + '\n');
  }
}
