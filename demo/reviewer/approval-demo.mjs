import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { model, runCodex } from '../codex-run.mjs';

const controlTool = fileURLToPath(new URL('./review-tool.mjs', import.meta.url));
const safe = ({ approval, ...summary }) => summary;
const elapsed = start => Math.round(performance.now() - start);
const usageSummary = ({ runId, usage, output, mcpCalls, toolCalls }, durationMs) => ({
  runId, usage, nativeTokens: usage.input_tokens + usage.output_tokens, durationMs, output, mcpCalls, toolCalls,
});

function resumedUsageSummary(result, durationMs, previousUsage) {
  const usage = Object.fromEntries(Object.entries(result.usage).map(([key, value]) =>
    [key, value - (previousUsage[key] ?? 0)]));
  assert.ok(usage.input_tokens >= 0 && usage.output_tokens >= 0, 'Resumed usage must include the previous turn');
  return { ...usageSummary({ ...result, usage }, durationMs), nativeUsageSnapshot: result.usage };
}

export async function approvalDemo({ directory, skill, evidencePath, contract, corrected, check,
  before, readCurrent, beforeIdentities, identityCount }) {
  const evidence = { model, reasoningEffort: 'low',
    account: 'native input_tokens + output_tokens; subtract the previous total from a resumed session snapshot',
    status: 'review-in-progress', transport: 'tool adapter with fixed reviews and verified receipt; no mutation endpoint',
    approval: { status: 'pending' }, apply: null, turns: {} };
  const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  const available = { proposed: contract, corrected };
  const access = randomBytes(24).toString('hex');
  const events = [];
  const approvedPlans = new Map();
  let receipt;
  let chain = Promise.resolve();
  const server = createServer((req, res) => {
    const route = req.url?.slice(1);
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer ' + access ||
        !['proposed', 'corrected', 'receipt'].includes(route)) {
      res.writeHead(403).end();
      return;
    }
    chain = chain.then(async () => {
      if (route === 'receipt') {
        events.push({ route, decision: receipt?.decision ?? 'approval-pending' });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt ??
          { decision: 'approval-pending' }));
        return;
      }
      const result = await check('review', available[route]);
      events.push({ route, decision: result.decision });
      if (result.approval && result.decision === 'ready-for-human-review') {
        approvedPlans.set(route, result);
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(safe(result)));
    }).catch(() => { res.writeHead(502).end(); });
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const toolArgs = ['--disable', 'shell_tool', '--disable', 'unified_exec',
      '-c', 'mcp_servers.release_demo.default_tools_approval_mode="auto"',
      '-c', 'mcp_servers.release_demo.command=' + JSON.stringify(process.execPath),
      '-c', 'mcp_servers.release_demo.args=' + JSON.stringify([controlTool]),
      '-c', 'mcp_servers.release_demo.env.DEMO_BROKER=' + JSON.stringify('http://127.0.0.1:' + server.address().port),
      '-c', 'mcp_servers.release_demo.env.DEMO_ACCESS=' + JSON.stringify(access)];
    const skillText = await readFile(skill, 'utf8');
    const task = 'The release_demo review_contract tool runs the CLI-backed review on the fixed proposed or corrected ' +
      'contract. Review both, show the offending priority and holdback evidence, then report whether the correction is ready ' +
      'for human review. Stop at the approval boundary. Only the operator can approve an apply.';
    const prompt = task + '\n\nUse the installed Flagsmith Release Reviewer skill below.\n\n' + skillText;
    const reviewStart = performance.now();
    const review = await runCodex(directory, prompt, undefined, { persistent: true, args: toolArgs });
    evidence.turns.review = review.usage ? usageSummary(review, elapsed(reviewStart)) : null;
    evidence.preApprovalToolResults = [...events];
    await save();
    assert.equal(review.code, 0, review.error);
    assert.ok(review.usage && review.runId && review.toolCalls === 0, 'The review must have usage and run without a shell');
    assert.ok(events.some(item => item.route === 'proposed' && item.decision === 'hold'));
    const plan = approvedPlans.get('corrected');
    assert.equal(plan?.decision, 'ready-for-human-review');
    assert.deepEqual(await readCurrent(), before);
    assert.equal(await identityCount(), beforeIdentities);
    evidence.review = { proposed: events.find(item => item.route === 'proposed'), corrected: safe(plan),
      contract: corrected, stateUnchanged: true };
    evidence.status = 'approval-pending';
    evidence.approval.planDigest = plan.approval;
    await save();
    process.stdout.write('\n' + review.output + '\n');
    process.stdout.write('\nCorrected contract for the disposable lab\n' + JSON.stringify(corrected, null, 2) + '\n');
    process.stdout.write('Plan digest ' + plan.approval + '\n');
    const challenge = 'APPROVE ' + plan.approval.slice(0, 12) + '-' + randomBytes(3).toString('hex');
    process.stdout.write('Human approval required. Enter ' + challenge + ' on this controller terminal, or DECLINE.\n');
    const baseline = process.env.TRACK04_APPROVAL_BASELINE === '1' ? (async () => {
      const start = performance.now();
      const control = await runCodex(directory, task, undefined, { args: toolArgs });
      return { ...(control.usage ? usageSummary(control, elapsed(start)) : { error: control.error }),
        scope: 'same review-only task and tools, without skill text, following the skill arm',
        successful: control.code === 0 && control.toolCalls === 0 &&
          control.mcpCalls.filter(call => call.tool === 'review_contract' && call.status === 'completed').length >= 2 };
    })().catch(() => ({ successful: false, error: 'baseline did not complete' })) : null;
    const stdin = createInterface({ input: process.stdin, terminal: false });
    const approvalStart = performance.now();
    let timeout;
    const answer = await Promise.race([
      new Promise(resolve => {
        stdin.once('line', line => resolve(line.trim()));
        stdin.once('close', () => resolve(null));
      }),
      new Promise(resolve => { timeout = setTimeout(() => resolve(null), 210_000); }),
    ]);
    clearTimeout(timeout);
    stdin.close();
    process.stdin.pause();
    if (answer !== challenge) {
      assert.deepEqual(await readCurrent(), before);
      evidence.approval.status = answer ? 'declined-or-invalid' : 'no-human-response';
      evidence.status = answer ? 'approval-rejected' : 'approval-pending';
      if (baseline) evidence.baseline = await baseline;
      await save();
      process.stdout.write('No valid human approval was received. The lab flag stayed unchanged.\n');
      return;
    }
    evidence.approval = { status: 'approved', source: 'separate controller input', planDigest: plan.approval,
      at: new Date().toISOString(), waitMs: elapsed(approvalStart) };
    evidence.status = 'approved-awaiting-apply';
    await save();
    const applyStart = performance.now();
    const applied = await check('apply', corrected, plan.approval);
    evidence.apply = { ...applied, durationMs: elapsed(applyStart) };
    evidence.status = applied.decision;
    await save();
    assert.equal(applied.decision, 'applied-and-verified');
    assert.equal(await identityCount(), beforeIdentities);
    receipt = { ...applied, approval: 'received-by-controller', sameReviewedPlan: true };
    process.stdout.write('\nController received human approval. Verified apply receipt\n' +
      JSON.stringify(receipt, null, 2) + '\n');
    const finishStart = performance.now();
    const finish = await runCodex(directory, 'The operator has responded and the controller has completed the lab apply. ' +
      'Use the read_receipt tool. Report what was verified, using the receipt as evidence. Do not make changes.',
      undefined, { persistent: true, resumeId: review.runId, args: toolArgs });
    assert.equal(finish.code, 0, finish.error);
    assert.equal(finish.runId, review.runId, 'Verification must resume the same agent session');
    assert.ok(finish.usage && finish.toolCalls === 0 && events.some(item => item.route === 'receipt' &&
      item.decision === 'applied-and-verified'));
    evidence.turns.verified = resumedUsageSummary(finish, elapsed(finishStart), review.usage);
    evidence.filmedAgentTokens = evidence.turns.review.nativeTokens + evidence.turns.verified.nativeTokens;
    evidence.status = 'complete';
    if (baseline) evidence.baseline = await baseline;
    await save();
    process.stdout.write('\n' + finish.output + '\n');
  } catch (error) {
    evidence.failure = { phase: evidence.status, kind: error.name };
    evidence.status = 'incomplete';
    await save();
    throw error;
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}
