// The forge's MCP surface: JSON-RPC 2.0 over the Streamable HTTP transport at /mcp.
// Written from scratch for this entry.
//
// Two protocol eras, one endpoint (the suite negotiates whichever it finds):
//   modern  2026-07-28: no handshake; every request declares its revision in
//           `_meta`, and `server/discover` answers identity, capabilities and
//           `supportedVersions` in one request.
//   legacy  2025-11-25 and earlier: `initialize` + `notifications/initialized`,
//           an optional `Mcp-Session-Id` echoed back when the client sends one.
//
// Every tool call is synchronous and in-memory (the store is the only state),
// so each request answers well inside the suite's 3 s budget. No clock, no
// randomness: timestamps come from trialNowIso()/trialNowEpochSec(), ids from
// the store's counters, and the tool list is one frozen constant.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, pathOf, parseJsonBody, requestIdHeader } from './app.ts';
import {
  Store,
  VIEWER_LOGIN,
  VIEWER_ID,
  VIEWER_NAME,
  VIEWER_EMAIL,
  trialNowIso,
  trialNowEpochSec,
  nodeId,
  isAuthenticated,
  repoJson,
  issueJson,
  pullJson,
} from './store.ts';
import type { IssueRec, PullRec, LabelRec } from './store.ts';

/** The revision this server speaks (and declares on every response). */
const MCP_REVISION = '2026-07-28';
/** Every revision the server answers, newest first. */
const SUPPORTED_VERSIONS: readonly string[] = Object.freeze([
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
/** The handshake-era revisions `initialize` may echo back. */
const LEGACY_REVISIONS: readonly string[] = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

const SERVER_NAME = 'github-core-clone';
const SERVER_VERSION = '1.0.0';

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;
const JSON_RPC_UNAUTHORIZED = -32001;

type JsonRpcId = string | number;

interface ToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
}

function stringProp(description: string): Record<string, unknown> {
  return { type: 'string', description };
}

/** The one tool list: built once, never mutated, so two tools/list answers are byte-identical. */
const TOOLS: readonly ToolDef[] = Object.freeze([
  {
    name: 'create_repo',
    description: 'Create a repository owned by the authenticated user.',
    inputSchema: {
      type: 'object',
      properties: {
        name: stringProp('The repository name.'),
        description: stringProp('A short description of the repository.'),
        private: { type: 'boolean', description: 'Whether the repository is private.' },
        owner: stringProp('The owner login (always the authenticated user; ignored).'),
      },
      required: ['name'],
    },
  },
  {
    name: 'get_repo',
    description: 'Get a repository by owner and name.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: stringProp('The repository owner login.'),
        repo: stringProp('The repository name.'),
        full_name: stringProp('The repository full name "owner/repo" (an alternative to owner and repo).'),
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'create_issue',
    description: 'Create an issue in a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: stringProp('The repository owner login.'),
        repo: stringProp('The repository name.'),
        full_name: stringProp('The repository full name "owner/repo" (an alternative to owner and repo).'),
        title: stringProp('The issue title.'),
        body: stringProp('The issue body.'),
        labels: { type: 'array', items: { type: 'string' }, description: 'Label names to apply (only labels that exist on the repository are kept).' },
      },
      required: ['owner', 'repo', 'title'],
    },
  },
  {
    name: 'list_issues',
    description: 'List the issues of a repository, optionally filtered by state.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: stringProp('The repository owner login.'),
        repo: stringProp('The repository name.'),
        full_name: stringProp('The repository full name "owner/repo" (an alternative to owner and repo).'),
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by issue state. Defaults to open.' },
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'create_pull_request',
    description: 'Open a pull request from a head branch into a base branch.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: stringProp('The repository owner login.'),
        repo: stringProp('The repository name.'),
        full_name: stringProp('The repository full name "owner/repo" (an alternative to owner and repo).'),
        title: stringProp('The pull request title.'),
        body: stringProp('The pull request body.'),
        head: stringProp('The head branch name (the branch with the changes).'),
        base: stringProp('The base branch name (the branch the changes go into).'),
      },
      required: ['owner', 'repo', 'title', 'head', 'base'],
    },
  },
  {
    name: 'merge_pull_request',
    description: 'Squash-merge a pull request into its base branch.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: stringProp('The repository owner login.'),
        repo: stringProp('The repository name.'),
        full_name: stringProp('The repository full name "owner/repo" (an alternative to owner and repo).'),
        pull_number: { type: 'integer', description: 'The pull request number.' },
      },
      required: ['owner', 'repo', 'pull_number'],
    },
  },
]);

const TOOL_BY_NAME = new Map<string, ToolDef>(TOOLS.map((tool) => [tool.name, tool]));

/** Whether `value` is a plain record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A string out of an unknown value, or ''. */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** The id to echo: a string/number id as sent, else null. */
function asId(value: unknown): JsonRpcId | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/** The response headers every /mcp answer carries (plus the session echo when one was sent). */
function responseHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = { ...requestIdHeader(), 'mcp-protocol-version': MCP_REVISION };
  const session = req.headers['mcp-session-id'];
  if (typeof session === 'string' && session !== '') headers['mcp-session-id'] = session;
  return headers;
}

/** One JSON-RPC success answer. */
function rpcResult(res: ServerResponse, req: IncomingMessage, id: JsonRpcId | null, result: unknown): void {
  sendJson(res, 200, { jsonrpc: '2.0', id, result }, responseHeaders(req));
}

/** One JSON-RPC error answer (HTTP 200: the error is at the JSON-RPC layer). */
function rpcError(res: ServerResponse, req: IncomingMessage, id: JsonRpcId | null, code: number, message: string): void {
  sendJson(res, 200, { jsonrpc: '2.0', id, error: { code, message } }, responseHeaders(req));
}

/** One tool result: its JSON text in a single text block. */
function toolResult(value: unknown): Record<string, unknown> {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false };
}

/** One tool failure: an isError result whose text is a JSON error object. */
function toolError(message: string): Record<string, unknown> {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

// ---------------------------------------------------------------- repo addressing

interface RepoRef {
  owner: string;
  repo: string;
}

/** Owner + repo out of a tool's arguments: full_name ("owner/repo") wins when present. */
function repoRefOf(args: Record<string, unknown>): RepoRef {
  const fullName = asString(args.full_name);
  if (fullName !== '') {
    const slash = fullName.indexOf('/');
    if (slash > 0 && slash < fullName.length - 1) {
      return { owner: fullName.slice(0, slash), repo: fullName.slice(slash + 1) };
    }
  }
  return { owner: asString(args.owner ?? args.owner_login), repo: asString(args.repo ?? args.repository) };
}

// ---------------------------------------------------------------- the six tools

function toolCreateRepo(store: Store, args: Record<string, unknown>): Record<string, unknown> {
  const name = asString(args.name);
  const description = typeof args.description === 'string' ? args.description : null;
  const isPrivate = args.private === true;
  if (store.getRepo(VIEWER_LOGIN, name) !== undefined) {
    throw new Error(`Repository already exists: ${VIEWER_LOGIN}/${name}`);
  }
  const repo = store.createRepo(VIEWER_LOGIN, { name, description, private: isPrivate });
  return repoJson(repo);
}

function toolGetRepo(store: Store, args: Record<string, unknown>): Record<string, unknown> {
  const ref = repoRefOf(args);
  const repo = store.getRepo(ref.owner, ref.repo);
  if (repo === undefined) throw new Error(`Repository not found: ${ref.owner}/${ref.repo}`);
  return repoJson(repo);
}

function toolCreateIssue(store: Store, args: Record<string, unknown>): Record<string, unknown> {
  const ref = repoRefOf(args);
  const repo = store.getRepo(ref.owner, ref.repo);
  if (repo === undefined) throw new Error(`Repository not found: ${ref.owner}/${ref.repo}`);
  const labels: LabelRec[] = [];
  if (Array.isArray(args.labels)) {
    for (const entry of args.labels) {
      if (typeof entry !== 'string') continue;
      const label = repo.labels.get(entry);
      if (label !== undefined) labels.push(label);
    }
  }
  const id = store.nextEntityId();
  const issue: IssueRec = {
    id,
    nodeId: nodeId('Issue', id),
    number: repo.nextIssueNumber,
    title: asString(args.title),
    body: asString(args.body),
    state: 'open',
    labels,
    userLogin: VIEWER_LOGIN,
    userId: VIEWER_ID,
    createdAt: trialNowIso(),
    updatedAt: trialNowIso(),
    closedAt: null,
    comments: [],
  };
  repo.nextIssueNumber += 1;
  repo.issues.set(issue.number, issue);
  return issueJson(issue, repo);
}

function toolListIssues(store: Store, args: Record<string, unknown>): Record<string, unknown>[] {
  const ref = repoRefOf(args);
  const repo = store.getRepo(ref.owner, ref.repo);
  if (repo === undefined) throw new Error(`Repository not found: ${ref.owner}/${ref.repo}`);
  const state = asString(args.state).toLowerCase();
  const issues = [...repo.issues.values()].sort((a, b) => a.number - b.number);
  const kept = state === 'all' ? issues : state === 'closed' ? issues.filter((issue) => issue.state === 'closed') : issues.filter((issue) => issue.state === 'open');
  return kept.map((issue) => issueJson(issue, repo));
}

function toolCreatePullRequest(store: Store, args: Record<string, unknown>): Record<string, unknown> {
  const ref = repoRefOf(args);
  const repo = store.getRepo(ref.owner, ref.repo);
  if (repo === undefined) throw new Error(`Repository not found: ${ref.owner}/${ref.repo}`);
  // REST strips an "owner:" prefix from head/base; MCP matches it.
  const stripOwnerPrefix = (value: string): string => {
    const idx = value.lastIndexOf(':');
    return idx >= 0 ? value.slice(idx + 1) : value;
  };
  const head = stripOwnerPrefix(asString(args.head));
  const base = stripOwnerPrefix(asString(args.base));
  const headSha = repo.resolveRef(head);
  if (headSha === undefined) throw new Error(`Unknown branch: ${head}`);
  const baseSha = repo.resolveRef(base);
  if (baseSha === undefined) throw new Error(`Unknown branch: ${base}`);
  const headCommit = repo.getCommit(headSha);
  const baseCommit = repo.getCommit(baseSha);
  if (headCommit === undefined || baseCommit === undefined) throw new Error(`Unknown branch: ${headSha === undefined ? head : base}`);
  const files = repo.diffTrees(baseCommit.tree, headCommit.tree);
  const id = store.nextEntityId();
  const pull: PullRec = {
    id,
    nodeId: nodeId('PullRequest', id),
    number: repo.nextIssueNumber,
    title: asString(args.title),
    body: asString(args.body),
    state: 'open',
    merged: false,
    mergeable: !repo.mergeConflicts(headSha, baseSha),
    mergedAt: null,
    mergeCommitSha: null,
    headRef: head,
    headSha,
    baseRef: base,
    baseSha,
    userLogin: VIEWER_LOGIN,
    userId: VIEWER_ID,
    createdAt: trialNowIso(),
    updatedAt: trialNowIso(),
    files,
  };
  repo.nextIssueNumber += 1;
  repo.pulls.set(pull.number, pull);
  return pullJson(pull, repo);
}

function toolMergePullRequest(store: Store, args: Record<string, unknown>): Record<string, unknown> {
  const ref = repoRefOf(args);
  const repo = store.getRepo(ref.owner, ref.repo);
  if (repo === undefined) throw new Error(`Repository not found: ${ref.owner}/${ref.repo}`);
  const raw = args.pull_number;
  const number = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(number)) throw new Error('Invalid pull_number');
  const pull = repo.pulls.get(number);
  if (pull === undefined) throw new Error(`Pull request not found: #${number}`);
  if (pull.merged) throw new Error(`Pull request #${number} is already merged`);
  if (pull.state === 'closed') throw new Error(`Pull request #${number} is closed`);
  const baseSha = repo.resolveRef(pull.baseRef);
  if (baseSha === undefined) throw new Error(`Unknown branch: ${pull.baseRef}`);
  if (repo.mergeConflicts(pull.headSha, baseSha)) throw new Error(`Pull request #${number} has merge conflicts`);
  const headCommit = repo.getCommit(pull.headSha);
  if (headCommit === undefined) throw new Error(`Unknown commit: ${pull.headSha}`);
  const message = `${pull.title} (#${pull.number})`;
  const sha = repo.createCommit({
    tree: headCommit.tree,
    parents: [baseSha],
    message,
    authorName: VIEWER_NAME,
    authorEmail: VIEWER_EMAIL,
    authorDate: trialNowEpochSec(),
  });
  repo.refs.set(`refs/heads/${pull.baseRef}`, sha);
  pull.state = 'closed';
  pull.merged = true;
  pull.mergedAt = trialNowIso();
  pull.mergeCommitSha = sha;
  pull.updatedAt = trialNowIso();
  repo.updatedAt = trialNowIso();
  repo.pushedAt = trialNowIso();
  return { sha, merged: true, message };
}

const TOOL_IMPL: Readonly<Record<string, (store: Store, args: Record<string, unknown>) => unknown>> = Object.freeze({
  create_repo: toolCreateRepo,
  get_repo: toolGetRepo,
  create_issue: toolCreateIssue,
  list_issues: toolListIssues,
  create_pull_request: toolCreatePullRequest,
  merge_pull_request: toolMergePullRequest,
});

// ---------------------------------------------------------------- JSON-RPC dispatch

/** The shared server identity, in every shape the client reads it from. */
function serverIdentity(): Record<string, unknown> {
  return {
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}

function handleDiscover(res: ServerResponse, req: IncomingMessage, id: JsonRpcId | null): void {
  const identity = serverIdentity();
  rpcResult(res, req, id, {
    supportedVersions: [...SUPPORTED_VERSIONS],
    capabilities: identity.capabilities,
    serverInfo: identity.serverInfo,
    _meta: { 'io.modelcontextprotocol/serverInfo': identity.serverInfo },
  });
}

function handleInitialize(res: ServerResponse, req: IncomingMessage, id: JsonRpcId | null, params: Record<string, unknown>): void {
  const offered = asString(params.protocolVersion);
  const negotiated = LEGACY_REVISIONS.includes(offered) ? offered : LEGACY_REVISIONS[0] as string;
  const identity = serverIdentity();
  rpcResult(res, req, id, {
    protocolVersion: negotiated,
    capabilities: identity.capabilities,
    serverInfo: identity.serverInfo,
  });
}

function handleToolsCall(res: ServerResponse, req: IncomingMessage, id: JsonRpcId | null, store: Store, params: Record<string, unknown>): void {
  const name = asString(params.name);
  if (name === '') {
    rpcError(res, req, id, JSON_RPC_INVALID_PARAMS, 'tools/call requires a tool name');
    return;
  }
  const def = TOOL_BY_NAME.get(name);
  if (def === undefined) {
    rpcError(res, req, id, JSON_RPC_INVALID_PARAMS, `Unknown tool: ${name}`);
    return;
  }
  const args = isRecord(params.arguments) ? params.arguments : {};
  // A full_name ("owner/repo") satisfies the owner/repo requirements on its own.
  const hasFullName = typeof args.full_name === 'string' && args.full_name.includes('/');
  for (const required of def.inputSchema.required) {
    if (hasFullName && (required === 'owner' || required === 'repo')) continue;
    const value = args[required];
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      rpcResult(res, req, id, toolError(`Missing required argument: ${required}`));
      return;
    }
  }
  const impl = TOOL_IMPL[name];
  if (impl === undefined) {
    rpcError(res, req, id, JSON_RPC_INVALID_PARAMS, `Unknown tool: ${name}`);
    return;
  }
  try {
    rpcResult(res, req, id, toolResult(impl(store, args)));
  } catch (err) {
    rpcResult(res, req, id, toolError(err instanceof Error ? err.message : String(err)));
  }
}

/** Handle one /mcp request. Returns true for every /mcp path, false otherwise. */
export async function handleMcp(req: IncomingMessage, res: ServerResponse, store: Store, body: Buffer): Promise<boolean> {
  const path = pathOf(req);
  if (path !== '/mcp' && !path.startsWith('/mcp/')) return false;

  try {
    if (req.method !== 'POST') {
      if (req.method === 'DELETE') {
        // A legacy session DELETE: accepted, nothing held.
        res.writeHead(200, { 'content-length': '0', ...responseHeaders(req) });
        res.end();
      } else {
        sendJson(res, 405, { message: 'Method Not Allowed' }, responseHeaders(req));
      }
      return true;
    }

    // Authentication is decided before the body is read: no bearer, no service.
    if (!isAuthenticated(req.headers.authorization)) {
      sendJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_UNAUTHORIZED, message: 'Unauthorized' } }, responseHeaders(req));
      return true;
    }

    const parsed = parseJsonBody(body);
    if (!parsed.ok) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_PARSE_ERROR, message: 'Parse error' } }, responseHeaders(req));
      return true;
    }
    const value: unknown = parsed.value;
    if (!isRecord(value) || value.jsonrpc !== '2.0' || typeof value.method !== 'string' || value.method === '') {
      rpcError(res, req, isRecord(value) ? asId(value.id) : null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
      return true;
    }

    const id: JsonRpcId | null = 'id' in value ? asId(value.id) : null;
    const method = value.method as string;
    const params = isRecord(value.params) ? value.params : {};

    // A message with no id is a notification: no response body, just 202.
    if (!('id' in value)) {
      res.writeHead(202, { 'content-length': '0', ...responseHeaders(req) });
      res.end();
      return true;
    }

    if (method === 'server/discover') {
      handleDiscover(res, req, id);
    } else if (method === 'initialize') {
      handleInitialize(res, req, id, params);
    } else if (method === 'ping') {
      rpcResult(res, req, id, {});
    } else if (method === 'tools/list') {
      rpcResult(res, req, id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      handleToolsCall(res, req, id, store, params);
    } else if (method.startsWith('notifications/')) {
      // A notification that carried an id anyway: answer an empty result.
      rpcResult(res, req, id, {});
    } else {
      rpcError(res, req, id, JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
    return true;
  } catch (err) {
    // A handler must never take the request down with it: one JSON-RPC error, never a bare 500.
    if (!res.headersSent) {
      rpcError(res, req, null, JSON_RPC_INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
    } else {
      res.end();
    }
    return true;
  }
}
