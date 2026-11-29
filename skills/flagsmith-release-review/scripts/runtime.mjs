import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { open, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';

export class ReviewError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
export function requireThat(condition, code) {
  if (!condition) throw new ReviewError(code);
}

export const serverVersion = '2.295.2';
const image = 'docker.flagsmith.com/flagsmith/flagsmith:2.295.2';
const imageDigest = 'sha256:48905c664152d8ae2c843ec9cee72ff197e7caff6e91b959bb851a235915ea35';
const maxBytes = 4 * 1024 * 1024;

export function digest(value) {
  function canonical(item) {
    if (Array.isArray(item)) return item.map(canonical);
    if (item !== null && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])]));
    }
    return item;
  }
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export async function readContract(path) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    requireThat(stat.isFile() && stat.size <= 256 * 1024, 'invalid-contract-file');
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

function run(executable, args, { env, input, timeout = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, { env, timeout, maxBuffer: maxBytes },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function nativeCli() {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const module = createRequire(import.meta.url).resolve(`@flagsmith/cli_${platform}_${arch}/package.json`);
  return join(dirname(module), platform === 'windows' ? 'flagsmith.exe' : 'flagsmith');
}

export async function localDocker() {
  const { DOCKER_HOST: host, DOCKER_CONTEXT: context, ...env } = process.env;
  let endpoint = host;
  try {
    if (context || !endpoint) {
      const name = context || (await run('docker', ['context', 'show'], { env })).trim();
      endpoint = (await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}', name],
        { env })).trim();
    }
  } catch {
    throw new ReviewError('docker-context-unavailable');
  }
  requireThat(/^unix:\/\/\/[^\r\n]+$/.test(endpoint), 'local-docker-socket-required');
  return { args: ['--host', endpoint], env };
}

async function bounded(response) {
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      requireThat(size <= maxBytes, 'response-too-large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function createRuntime(config) {
  const value = process.env.FLAGSMITH_REVIEW_URL;
  requireThat(value && URL.canParse(value), 'explicit-loopback-origin-required');
  const origin = new URL(value);
  requireThat(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' &&
    origin.port && origin.href === origin.origin + '/', 'explicit-loopback-origin-required');
  const key = process.env.FLAGSMITH_REVIEW_ENV_KEY;
  const admin = process.env.FLAGSMITH_REVIEW_API_KEY;
  requireThat(key && /^[A-Za-z0-9_-]{4,100}$/.test(key) && admin, 'explicit-environment-and-api-key-required');
  const executable = nativeCli();
  const cleanEnv = { PATH: process.env.PATH };
  requireThat((await run(executable, ['--version'], { env: cleanEnv })).trim() ===
    'flagsmith version v2.0.0', 'unsupported-cli-version');

  async function api(path, method = 'GET', body, surface = 'admin') {
    let observedStatus;
    const requestPath = '/' + path;
    const relay = createServer(async (req, res) => {
      if (req.url !== requestPath || req.method !== method || observedStatus !== undefined) {
        res.writeHead(403).end();
        return;
      }
      observedStatus = 502;
      try {
        req.resume();
        const upstream = await fetch(origin.origin + requestPath, {
          method, redirect: 'error', signal: AbortSignal.timeout(12000),
          headers: surface === 'sdk' ? { 'x-environment-key': key, 'content-type': 'application/json' } :
            { authorization: 'Api-Key ' + admin, 'content-type': 'application/json' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        const response = await bounded(upstream);
        observedStatus = upstream.status;
        res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(response);
      } catch {
        res.writeHead(502).end();
      }
    });
    try {
      await new Promise((resolve, reject) => {
        relay.once('error', reject);
        relay.listen(0, '127.0.0.1', resolve);
      });
      const port = relay.address().port;
      const base = 'http://127.0.0.1:' + port;
      const args = ['api', path, '--method', method, '--api-url', base, '--sdk-api-url', base,
        '--no-input', '-c', config];
      if (surface === 'sdk') args.push('--sdk');
      if (body !== undefined) args.push('--input', '-');
      const auth = surface === 'sdk' ? ['ENVIRONMENT_KEY', key] : ['API_KEY', admin];
      let stdout;
      try {
        stdout = await run(executable, args, {
          env: { ...cleanEnv, ['FLAGSMITH_' + auth[0] + '_127_0_0_1_' + port]: auth[1] },
          input: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new ReviewError(observedStatus ? 'api-http-' + observedStatus : 'cli-request-failed');
      }
      requireThat(observedStatus >= 200 && observedStatus < 300, 'unverified-cli-response');
      return JSON.parse(stdout);
    } finally {
      relay.closeAllConnections();
      if (relay.listening) await new Promise(resolve => relay.close(resolve));
    }
  }

  let docker;
  async function dockerInspection(args) {
    docker ??= await localDocker();
    try {
      return JSON.parse(await run('docker', [...docker.args, ...args], { env: docker.env }));
    } catch {
      throw new ReviewError('pinned-docker-runtime-unavailable');
    }
  }

  async function pinnedImage() {
    const [local] = await dockerInspection(['image', 'inspect', image]);
    requireThat(local?.RepoDigests?.includes(image.split(':')[0] + '@' + imageDigest) &&
      /^sha256:[a-f0-9]{64}$/.test(local.Id), 'pinned-evaluator-image-mismatch');
    return local.Id;
  }

  async function offline(payload) {
    const localImageId = await pinnedImage();
    const code = await readFile(new URL('./evaluate.py', import.meta.url), 'utf8');
    const stdout = await run('docker', [...docker.args, 'run', '--rm', '--pull', 'never', '--network', 'none', '-i',
      '--entrypoint', 'python', localImageId, '-c', code],
    { env: docker.env, input: JSON.stringify(payload), timeout: 45_000 });
    return JSON.parse(stdout);
  }

  async function requireDisposable() {
    const container = process.env.FLAGSMITH_REVIEW_DISPOSABLE_CONTAINER;
    requireThat(container && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container), 'disposable-container-required');
    const [target] = await dockerInspection(['container', 'inspect', container]);
    const bindings = target?.NetworkSettings?.Ports?.['8000/tcp'] ?? [];
    requireThat(target?.State?.Running && target.Image === await pinnedImage() &&
      target.Config.Labels?.['dev.flagsmith.release-review.disposable'] === 'true' &&
      bindings.length === 1 && bindings[0].HostIp === '127.0.0.1' && bindings[0].HostPort === origin.port,
    'disposable-container-binding-mismatch');
  }

  return { api, offline, requireDisposable, key, origin: origin.origin };
}
