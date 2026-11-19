// Entry <-> env lifecycle: bind an ephemeral port, register it with the env, then
// poll until the env says the trial is over and exit 0. Written from scratch for
// this entry (same contract the kit's starter documents, own implementation).
//
//   1. MAKEFUN_ENV_URL must be set or the program exits 1 at once.
//   2. Build the server and listen(0): the kernel picks a free port. Never bind 8080.
//   3. POST $MAKEFUN_ENV_URL/register {"port": N}.
//   4. GET $MAKEFUN_ENV_URL/done until the body is {"done": true}.
//   5. Close the server and exit 0.
//
// The env calls use plain node:http, not fetch: fetch in this runtime can pick up
// proxy variables from the environment and fail against the trial network, while
// node:http talks straight to the env's origin.

import { request as httpRequest } from 'node:http';
import { createApp } from './app.ts';

const ENV_URL = (process.env.MAKEFUN_ENV_URL ?? '').replace(/\/+$/, '');
if (ENV_URL === '') {
  process.stderr.write('[entry] MAKEFUN_ENV_URL is not set: there is no env to register with\n');
  process.exit(1);
}

const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_INITIAL_MS = 250;
const RETRY_MAX_MS = 2_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_INITIAL_MS * 2 ** Math.min(attempt, 8));
}

interface HttpOutcome {
  status: number;
  text: string;
}

/** One HTTP request against the env, with a timeout; rejects on transport failure. */
function envRequest(method: string, path: string, body?: string): Promise<HttpOutcome> {
  return new Promise((resolve, reject) => {
    const url = new URL(`${ENV_URL}${path}`);
    const req = httpRequest(
      {
        method,
        hostname: url.hostname,
        port: url.port === '' ? 80 : Number(url.port),
        path: url.pathname,
        headers: body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('env request timed out')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * POST the bound port until the env accepts it. 200 is normal; 409 means another
 * entry registered first and is not this process's to fix. 400/405 are contract
 * errors and end the program; anything else is retried, since the env may still
 * be starting.
 */
async function register(port: number): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await envRequest('POST', '/register', JSON.stringify({ port }));
      if (res.status === 200 || res.status === 409) return;
      if (res.status === 400 || res.status === 405) throw new Error(`register answered HTTP ${res.status}: ${res.text}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('register answered HTTP ')) throw err;
    }
    await sleep(retryDelay(attempt));
  }
}

/** Poll GET /done until it answers {"done": true}; never return before that. */
async function waitForDone(): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await envRequest('GET', '/done');
      if (res.status >= 200 && res.status < 300) {
        const body = JSON.parse(res.text) as { done?: unknown };
        if (body.done === true) return;
      }
    } catch {
      // The env is not answering yet, or the poll timed out: it is not done.
    }
    await sleep(retryDelay(attempt));
  }
}

async function main(): Promise<void> {
  const server = createApp();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server did not bind an ephemeral TCP port');
  process.stdout.write(`[entry] listening on port ${address.port}\n`);

  await register(address.port);
  process.stdout.write('[entry] registered; waiting for the env to say done\n');

  await waitForDone();
  server.close();
  process.stdout.write('[entry] done\n');
}

try {
  await main();
  process.exit(0);
} catch (err) {
  process.stderr.write(`[entry] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
