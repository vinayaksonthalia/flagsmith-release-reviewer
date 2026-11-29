import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
const { chromium } = await import(process.env.STUDY_PLAYWRIGHT_MODULE || 'playwright-core')
  .catch(() => import('../../../track-01-local-mvp/node_modules/playwright-core/index.mjs'));

export async function captureNative({ origin, projectId, environmentKey, experimentId, token, path, scorecard }) {
  const compose = fileURLToPath(new URL('./compose.yml', import.meta.url));
  // Point Flagsmith's dashboard feature-flag client at this lab too, so the
  // native UI can initialise without contacting the shared frontend service.
  await promisify(execFile)('docker', ['compose', '-p', 'track04-reviewer-study', '-f', compose,
    'up', '-d', '--no-deps', '--force-recreate', 'flagsmith'], {
    env: { ...process.env, STUDY_FRONTEND_ENV: environmentKey }, timeout: 60000,
  });
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    ready = await fetch(origin + '/version/', { signal: AbortSignal.timeout(1000) })
      .then(response => response.ok, () => false);
    if (!ready) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(ready, 'Dashboard API restart did not come up');
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.STUDY_CHROME && { executablePath: process.env.STUDY_CHROME }),
  });
  let stage = 'initialise';
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1180 }, deviceScaleFactor: 1 });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === origin ? route.continue() : route.abort();
    });
    await context.addCookies([{ name: 't', value: token, url: origin + '/' }]);
    const page = await context.newPage();
    stage = 'load native results';
    const resultsRequest = page.waitForResponse(response => response.ok() &&
      new URL(response.url()).pathname.endsWith('/experiments/' + experimentId + '/results/'),
    { timeout: 30000 });
    await page.goto(origin + '/project/' + projectId + '/environment/' + environmentKey + '/experiments/' + experimentId);
    const response = await resultsRequest;
    const native = (await response.json()).results;
    for (const [arm, counts] of Object.entries(scorecard)) {
      const row = native.payload.metrics[0].variants[arm];
      assert.equal(row?.n ?? 0, counts.exposed);
      assert.equal(row?.sum ?? 0, counts.correct);
    }
    stage = 'render small-sample status and scorecard';
    await page.getByText('Collecting data', { exact: true }).waitFor({ timeout: 25000 });
    const table = page.locator('.experiment-results__scorecard-table').first();
    await table.waitFor({ state: 'visible', timeout: 25000 });
    const rows = await table.locator('tbody tr').allTextContents();
    assert.ok(rows.length >= 2 && rows.every(row => !row.includes(environmentKey) && !row.includes(token)));
    stage = 'validate crop and exclude credentials';
    const content = page.locator('.app-container').filter({ hasText: 'Release review evidence packet' }).last();
    const text = await content.innerText();
    assert.ok(!text.includes(environmentKey) && !text.includes(token), 'Refusing to capture credential-bearing content');
    const status = page.getByText('Collecting data', { exact: true });
    const first = await status.boundingBox();
    const last = await table.boundingBox();
    assert.ok(first && last);
    const crop = { x: Math.max(0, Math.floor(last.x) - 20), y: Math.max(0, Math.floor(first.y) - 58),
      width: Math.min(1440 - Math.max(0, Math.floor(last.x) - 20), Math.ceil(last.width) + 40),
      height: Math.ceil(last.y + last.height - Math.max(0, Math.floor(first.y) - 58)) + 20 };
    await page.screenshot({ path, clip: crop, captureBeyondViewport: true });
    return { nativeView: 'experiment detail, results and analysis', status: 'Collecting data', tableRows: rows };
  } catch (error) {
    console.error('Native dashboard capture stopped at ' + stage);
    throw error;
  } finally {
    await browser.close();
  }
}
