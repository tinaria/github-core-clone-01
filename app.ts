// The forge's HTTP server: one in-memory store, four surfaces.
// Routing only lives here; each surface module owns its own protocol.
// Written from scratch for this entry.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Store, newRequestId } from './store.ts';
import { handleRest } from './rest.ts';
import { handleGit } from './git.ts';
import { handleGraphql } from './graphql.ts';
import { handleMcp } from './mcp.ts';

export const JSON_TYPE = 'application/json; charset=utf-8';

/** Answer with a JSON body (always with a Content-Length, for keep-alive). */
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { 'content-type': JSON_TYPE, 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/** Answer with raw bytes and an explicit content type. */
export function sendBuffer(res: ServerResponse, status: number, buf: Buffer, contentType: string, headers: Readonly<Record<string, string>> = {}): void {
  res.writeHead(status, { 'content-type': contentType, 'content-length': buf.length, ...headers });
  res.end(buf);
}

/** The path of a request URL, or '/' when it does not parse (never throws). */
export function pathOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://entry').pathname;
  } catch {
    return '/';
  }
}

export function queryOf(req: IncomingMessage): URLSearchParams {
  try {
    return new URL(req.url ?? '/', 'http://entry').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

/** Parse a JSON body. Returns null when the body is empty or malformed. */
export function parseJsonBody(body: Buffer): { ok: true; value: unknown } | { ok: false } {
  if (body.length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(body.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

/** The X-GitHub-Request-Id every REST reply carries (deterministic counter). */
export function requestIdHeader(): Record<string, string> {
  return { 'x-github-request-id': newRequestId() };
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy(new Error('request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Build the server. It binds nothing until the caller listens. */
export function createApp(): Server {
  const store = new Store();
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const path = pathOf(req);
      const method = req.method ?? 'GET';
      let body: Buffer;
      try {
        body = await readBody(req);
      } catch {
        sendJson(res, 400, { message: 'Bad Request' }, requestIdHeader());
        return;
      }

      try {
        // The env's boot check calls this twice: 200 {"ok":true}.
        if (method === 'GET' && path === '/healthz') {
          sendJson(res, 200, { ok: true });
          return;
        }

        // The GitHub API root: a 200 with the token's scopes.
        if (method === 'GET' && (path === '/api/v3' || path === '/api/v3/')) {
          sendJson(res, 200, { current_user_url: '/api/v3/user', rate_limit_url: '/api/v3/rate_limit' }, { 'x-oauth-scopes': 'repo, read:org', ...requestIdHeader() });
          return;
        }

        if (path === '/api/graphql' || path.startsWith('/api/graphql/')) {
          if (await handleGraphql(req, res, store, body)) return;
        } else if (path === '/mcp' || path.startsWith('/mcp/')) {
          if (await handleMcp(req, res, store, body)) return;
        } else if (path.startsWith('/api/v3/') || path === '/api/v3') {
          if (await handleRest(req, res, store, body)) return;
        } else if (/^\/[^/]+\/[^/]+\.git(\/|$)/.test(path)) {
          if (await handleGit(req, res, store, body)) return;
        }

        // Everything else, every method: GitHub's 404 body.
        sendJson(res, 404, { message: 'Not Found' }, requestIdHeader());
      } catch (err) {
        // A surface handler must never take the server down: answer 500 JSON.
        process.stderr.write(`[app] handler error: ${err instanceof Error ? err.message : String(err)}\n`);
        if (!res.headersSent) sendJson(res, 500, { message: 'Internal Server Error' }, requestIdHeader());
        else res.end();
      }
    })();
  });
}
