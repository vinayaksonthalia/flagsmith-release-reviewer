import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual, promisify } from 'node:util';
import { createFlagsmithInstance } from '@flagsmith/flagsmith';

const sdkVersion = '12.6.0';
const mode = 'anonymous-remote';
const deadline = 5_000;
const maxBytes = 1_048_576;
const flagPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const exec = promisify(execFile);
const resolve = createRequire(import.meta.url).resolve;
const cliArch = process.arch === 'x64' ? 'amd64' : process.arch;
const cliPlatform = process.platform === 'win32' ? 'windows' : process.platform;

class ReplayError extends Error {
  constructor(status) {
    super(status);
    this.status = status;
  }
}

function insist(condition, status) {
  if (!condition) throw new ReplayError(status);
}

function captureEndpoint(value) {
  const url = typeof value === 'string' && URL.canParse(value) && new URL(value);
  insist(url && ['http:', 'https:'].includes(url.protocol) && !url.username &&
    !url.password && !url.search && !url.hash && url.pathname === '/api/v1/', 'invalid-captured-sdk-endpoint');
  return url;
}

function safeEndpoint(value) {
  const url = captureEndpoint(value);
  insist(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port,
    'need-explicit-loopback-sdk-endpoint');
  return url.href;
}

function fingerprint(key) {
  return createHash('sha256').update(key).digest('hex');
}

function validState(state) {
  return state && typeof state.enabled === 'boolean' && 'value' in state &&
    (state.value === null || ['string', 'boolean', 'number'].includes(typeof state.value));
}

function stateOnly(state) {
  return { enabled: state.enabled, value: state.value };
}

function selectedResponse(response, flag) {
  insist(Array.isArray(response), 'unsupported-sdk-response');
  const matches = response.filter(row => row?.feature?.name === flag);
  insist(matches.length === 1, matches.length ? 'ambiguous-flag-response' : 'flag-missing-from-response');
  const { feature, enabled, feature_state_value: value, reason, variant } = matches[0];
  insist(validState({ enabled, value }), 'unsupported-flag-state');
  return [{
    feature: { name: feature.name, type: feature.type, id: feature.id },
    enabled,
    feature_state_value: value,
    ...(typeof reason === 'string' && { reason }),
    ...(typeof variant === 'string' && { variant }),
  }];
}

function validateCapture(capture) {
  insist(capture?.sdkVersion === sdkVersion && capture.mode === mode, 'unsupported-sdk-or-mode');
  insist(flagPattern.test(capture.flag) && typeof capture.flag === 'string' &&
    validState(capture.observed) && typeof capture.capturedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T/.test(capture.capturedAt) && Number.isFinite(Date.parse(capture.capturedAt)) &&
    /^[a-f0-9]{64}$/.test(capture.environmentSha256), 'invalid-capture');
  const sdkApiUrl = captureEndpoint(capture.sdkApiUrl).href;
  const observed = stateOnly(capture.observed);
  const acquisition = capture.acquisition;
  insist(acquisition && ['server', 'retained', 'defaults'].includes(acquisition.kind), 'unsupported-acquisition');
  if (acquisition.kind === 'defaults') {
    insist(Number.isInteger(acquisition.httpStatus) && acquisition.httpStatus >= 400 &&
      acquisition.httpStatus <= 599 && validState(acquisition.defaultFlag), 'invalid-defaults-evidence');
    return { ...capture, sdkApiUrl, observed,
      acquisition: { kind: 'defaults', httpStatus: acquisition.httpStatus, defaultFlag: stateOnly(acquisition.defaultFlag) } };
  }
  insist(typeof acquisition.responseAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T/.test(acquisition.responseAt) &&
    Date.parse(acquisition.responseAt) <= Date.parse(capture.capturedAt), 'invalid-response-timestamp');
  return { ...capture, sdkApiUrl, observed,
    acquisition: { kind: acquisition.kind, responseAt: acquisition.responseAt },
    response: selectedResponse(capture.response, capture.flag) };
}

function currentTarget() {
  const sdkApiUrl = safeEndpoint(process.env.FLAGSMITH_SDK_API_URL);
  const key = process.env.TRACK04_SDK_KEY;
  insist(key && /^[a-zA-Z0-9_-]{4,128}$/.test(key), 'need-explicit-client-environment-key');
  return { sdkApiUrl, key, environmentSha256: fingerprint(key) };
}

async function replaySdk({ sdkApiUrl, key, flag, response, acquisition }) {
  const sdk = createFlagsmithInstance();
  const defaults = acquisition?.kind === 'defaults';
  const options = {
    api: sdkApiUrl, environmentID: key, enableAnalytics: false, enableEvents: false,
    fetch: async (url, options) => {
      insist(url === sdkApiUrl + 'flags/' && options.method === 'GET', 'unexpected-sdk-request');
      return defaults ? Response.json({}, { status: acquisition.httpStatus }) : Response.json(response);
    },
    ...(defaults && { defaultFlags: { [flag]: acquisition.defaultFlag } }),
  };
  if (defaults) {
    try {
      await sdk.init(options);
      throw new ReplayError('expected-sdk-initialization-error');
    } catch (error) {
      if (error instanceof ReplayError) throw error;
      insist(sdk.loadingState?.source === 'DEFAULT_FLAGS', 'sdk-did-not-use-defaults');
    }
  } else {
    await sdk.init(options);
  }
  const state = { enabled: sdk.hasFeature(flag), value: sdk.getValue(flag) };
  insist(validState(state), 'unsupported-sdk-result');
  return state;
}

async function readLive({ sdkApiUrl, key, flag }) {
  const response = await fetch(sdkApiUrl + 'flags/', {
    headers: { 'x-environment-key': key },
    signal: AbortSignal.timeout(deadline),
    redirect: 'error',
  }).catch(() => { throw new ReplayError('fresh-sdk-api-unreachable'); });
  insist(response.ok, 'fresh-sdk-api-refused-request');
  const body = await readBoundedBody(response);
  try {
    return selectedResponse(JSON.parse(body), flag);
  } catch (error) {
    if (error instanceof ReplayError) throw error;
    throw new ReplayError('unsupported-sdk-response');
  }
}

async function readBoundedBody(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      insist(size <= maxBytes, 'sdk-response-too-large');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function evaluateCli(target) {
  let cli;
  try {
    cli = resolve('@flagsmith/cli_' + cliPlatform + '_' + cliArch +
      (cliPlatform === 'windows' ? '/flagsmith.exe' : '/flagsmith'));
  } catch {
    throw new ReplayError('flagsmith-cli-unavailable');
  }
  const scratch = await mkdtemp(join(tmpdir(), 'flagsmith-replay-'));
  let requestCount = 0;
  // Bind the CLI to one request path. The live destination cannot redirect it off loopback.
  const relay = createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/api/v1/flags/' ||
        req.headers['x-environment-key'] !== target.key || ++requestCount !== 1) {
      res.writeHead(403).end();
      return;
    }
    try {
      const response = await readLive(target);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    } catch {
      res.writeHead(502).end();
    }
  });
  try {
    const config = join(scratch, 'flagsmith.json');
    await writeFile(config, '{}', { mode: 0o600 });
    const options = { timeout: deadline + 1000, maxBuffer: 64 * 1024, cwd: scratch,
      env: { PATH: process.env.PATH, XDG_CONFIG_HOME: scratch } };
    const version = await exec(cli, ['--version'], options).catch(() => {
      throw new ReplayError('flagsmith-cli-unavailable');
    });
    insist(version.stdout.trim() === 'flagsmith version v2.0.0', 'unsupported-flagsmith-cli');
    await new Promise((resolve, reject) => {
      relay.once('error', reject);
      relay.listen(0, '127.0.0.1', resolve);
    });
    const { port } = relay.address();
    const host = 'http://127.0.0.1:' + port;
    const { stdout } = await exec(cli, ['evaluate', target.flag, '--api-url', host,
      '--sdk-api-url', host, '--config-path', config, '--no-input',
      '--jq', '{enabled,value,reason,variant}'], {
      ...options,
      env: { ...options.env, ['FLAGSMITH_ENVIRONMENT_KEY_127_0_0_1_' + port]: target.key },
    }).catch(() => { throw new ReplayError('flagsmith-cli-evaluation-failed'); });
    const result = JSON.parse(stdout);
    insist(requestCount === 1 && validState(result), 'invalid-cli-result');
    return result;
  } finally {
    relay.closeAllConnections();
    if (relay.listening) await new Promise(resolve => relay.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
}

async function captureFlag(flag) {
  insist(typeof flag === 'string' && flagPattern.test(flag), 'invalid-flag-name');
  const target = { ...currentTarget(), flag };
  const response = await readLive(target);
  const capturedAt = new Date().toISOString();
  const observed = await replaySdk({ ...target, response });
  return { sdkVersion, mode, flag, capturedAt, sdkApiUrl: target.sdkApiUrl,
    environmentSha256: target.environmentSha256, observed,
    acquisition: { kind: 'server', responseAt: capturedAt }, response };
}

async function compare(capture, offline) {
  const current = offline ? null : currentTarget();
  const key = current?.key ?? 'offline-replay';
  if (current) {
    insist(capture.sdkApiUrl === current.sdkApiUrl &&
      capture.environmentSha256 === current.environmentSha256, 'capture-target-mismatch');
  }
  const local = await replaySdk({ ...capture, key });
  const evidence = { flag: capture.flag, capturedAt: capture.capturedAt,
    acquisition: capture.acquisition.kind,
    ...(capture.acquisition.responseAt && { responseAt: capture.acquisition.responseAt }),
    observed: capture.observed, replayed: local };
  if (!isDeepStrictEqual(local, capture.observed)) {
    return { status: 'observation-not-reproduced', ...evidence };
  }
  if (offline) return { status: 'observation-reproduced-offline', ...evidence };
  const target = { sdkApiUrl: capture.sdkApiUrl, key, flag: capture.flag };
  const cliResult = await evaluateCli(target);
  const fresh = await replaySdk({ ...target, response: await readLive(target) });
  const cliState = stateOnly(cliResult);
  const status = !isDeepStrictEqual(cliState, fresh) ? 'current-reads-disagree' :
    isDeepStrictEqual(local, fresh) ? 'matches-current' :
    capture.acquisition.kind === 'defaults' ? 'fallback-difference-reproduced' : 'response-difference-reproduced';
  return { status, ...evidence, currentCli: cliState, currentSdk: fresh };
}

async function readCapture(file) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    insist(stat.isFile() && stat.size <= maxBytes, 'invalid-capture-file');
    return validateCapture(JSON.parse(await handle.readFile('utf8')));
  } finally {
    await handle.close();
  }
}

try {
  const [command, input, extra] = process.argv.slice(2);
  insist(input && !extra && ['capture', 'compare', 'replay'].includes(command),
    'usage: replay.mjs capture FLAG | compare CAPTURE.json | replay CAPTURE.json');
  const result = command === 'capture' ? await captureFlag(input) :
    await compare(await readCapture(input), command === 'replay');
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify({ status: error instanceof ReplayError ? error.status : 'invalid-or-unreadable-input' }));
  process.exitCode = 2;
}
