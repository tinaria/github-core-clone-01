// REST v3 module for the GitHub-compatible forge.
// Written from scratch for this entry: routes under /api/v3 only, auth via the
// bearer token in MAKEFUN_SHOP_TOKEN, state only through the shared Store.
// Deterministic: timestamps come from trialNowIso()/trialNowEpochSec() only.

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  sendJson,
  sendBuffer,
  pathOf,
  queryOf,
  parseJsonBody,
  requestIdHeader,
} from './app.ts';
import type { Store, RepoState, IssueRec, PullRec } from './store.ts';
import {
  VIEWER_LOGIN,
  VIEWER_ID,
  VIEWER_NAME,
  VIEWER_EMAIL,
  DEFAULT_BRANCH,
  trialNowIso,
  trialNowEpochSec,
  isAuthenticated,
  nodeId,
  repoJson,
  labelJson,
  issueJson,
  commentJson,
  pullJson,
  pullFileJson,
} from './store.ts';

// sendBuffer is part of the app.ts helper surface; referenced so the import
// stays live even though every REST reply is JSON.
void sendBuffer;

const INSTALLED_VERSION = '1.0.0';
const SHA40 = /^[0-9a-f]{40}$/;

function decodeSeg(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function isoFromEpochSec(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString();
}

function json(res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void {
  sendJson(res, status, body, { ...requestIdHeader(), ...headers });
}

function fail(res: ServerResponse, status: number, message: string): void {
  json(res, status, { message });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strField(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' ? value : undefined;
}

/** Parse a request body that must be a JSON object. Sends 400 and returns null on failure. */
function bodyObject(
  res: ServerResponse,
  body: Buffer,
  opts: { required: boolean },
): Record<string, unknown> | null {
  if (body.length === 0) {
    if (opts.required) {
      fail(res, 400, 'Malformed JSON body');
      return null;
    }
    return {};
  }
  const parsed = parseJsonBody(body);
  if (!parsed.ok) {
    fail(res, 400, 'Malformed JSON body');
    return null;
  }
  if (!isPlainObject(parsed.value)) {
    fail(res, 400, 'Malformed JSON body');
    return null;
  }
  return parsed.value;
}

/** The viewer-owned repo, or undefined (absent, or owned by someone else: 404, never 403). */
function findRepo(store: Store, owner: string, name: string): RepoState | undefined {
  const repo = store.getRepo(owner, name);
  if (repo === undefined) return undefined;
  if (repo.ownerLogin !== VIEWER_LOGIN) return undefined;
  return repo;
}

function parseNumber(seg: string): number | undefined {
  if (!/^\d+$/.test(seg)) return undefined;
  const n = Number.parseInt(seg, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

interface PageOpts {
  perPage: number;
  page: number;
}

function pageOpts(query: URLSearchParams): PageOpts {
  const rawPer = Number.parseInt(query.get('per_page') ?? '', 10);
  const rawPage = Number.parseInt(query.get('page') ?? '', 10);
  return {
    perPage: Number.isFinite(rawPer) && rawPer > 0 ? Math.min(rawPer, 100) : 30,
    page: Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1,
  };
}

/** Slice a list for the page; also build the absolute Link rel="next" when more pages exist. */
function paginate<T>(req: IncomingMessage, query: URLSearchParams, items: T[]): { page: T[]; link: string | null } {
  const { perPage, page } = pageOpts(query);
  const start = (page - 1) * perPage;
  const slice = items.slice(start, start + perPage);
  let link: string | null = null;
  if (start + perPage < items.length) {
    const host = req.headers.host ?? 'localhost';
    const url = new URL(`http://${host}${pathOf(req)}`);
    for (const [key, value] of query) url.searchParams.set(key, value);
    url.searchParams.set('per_page', String(perPage));
    url.searchParams.set('page', String(page + 1));
    link = `<${url.toString()}>; rel="next"`;
  }
  return { page: slice, link };
}

function commitJson(rec: { sha: string; message: string; authorName: string; authorEmail: string; authorDate: number; committerName: string; committerEmail: string; committerDate: number }): Record<string, unknown> {
  return {
    sha: rec.sha,
    commit: {
      message: rec.message,
      author: { name: rec.authorName, email: rec.authorEmail, date: isoFromEpochSec(rec.authorDate) },
      committer: { name: rec.committerName, email: rec.committerEmail, date: isoFromEpochSec(rec.committerDate) },
    },
  };
}

/** Tree sha of a directory inside a root tree, or undefined. */
function treeShaAt(repo: RepoState, rootTreeSha: string, dirPath: string): string | undefined {
  if (dirPath === '') return rootTreeSha;
  let cur = rootTreeSha;
  for (const part of dirPath.split('/')) {
    const entries = repo.getTree(cur);
    if (entries === undefined) return undefined;
    const found = entries.find((e) => e.kind === 'tree' && e.name === part);
    if (found === undefined) return undefined;
    cur = found.sha;
  }
  return cur;
}

/** Create a commit on a branch from a flat file map and move the branch ref to it. */
function commitFiles(repo: RepoState, branch: string, files: Map<string, Buffer>, message: string, parents: string[]): string {
  const treeSha = repo.buildTree(files);
  const sha = repo.createCommit({
    tree: treeSha,
    parents,
    message,
    authorName: VIEWER_NAME,
    authorEmail: VIEWER_EMAIL,
    authorDate: trialNowEpochSec(),
  });
  repo.refs.set(`refs/heads/${branch}`, sha);
  repo.updatedAt = trialNowIso();
  repo.pushedAt = trialNowIso();
  return sha;
}

function stripOwnerPrefix(ref: string): string {
  const idx = ref.lastIndexOf(':');
  return idx >= 0 ? ref.slice(idx + 1) : ref;
}

export async function handleRest(req: IncomingMessage, res: ServerResponse, store: Store, body: Buffer): Promise<boolean> {
  const path = pathOf(req);
  if (path !== '/api/v3' && !path.startsWith('/api/v3/')) return false;
  const method = (req.method ?? 'GET').toUpperCase();
  const query = queryOf(req);
  const segs = path.split('/').filter((s) => s.length > 0).map(decodeSeg);
  // segs[0] === 'api', segs[1] === 'v3'; everything after is the route.
  const rest = segs.slice(2);

  // Every /api/v3 route requires the bearer token (the root is handled by app.ts).
  if (!isAuthenticated(req.headers.authorization)) {
    fail(res, 401, 'Requires authentication');
    return true;
  }

  // GET /api/v3/meta
  if (method === 'GET' && rest.length === 1 && rest[0] === 'meta') {
    json(res, 200, { installed_version: INSTALLED_VERSION });
    return true;
  }

  // GET /api/v3/user/repos  |  POST /api/v3/user/repos
  if (rest.length === 2 && rest[0] === 'user' && rest[1] === 'repos') {
    if (method === 'GET') {
      const repos = store.listReposByOwner(VIEWER_LOGIN);
      const { page, link } = paginate(req, query, repos);
      const headers: Record<string, string> = {};
      if (link !== null) headers.link = link;
      json(res, 200, page.map((r) => repoJson(r)), headers);
      return true;
    }
    if (method === 'POST') {
      const parsed = bodyObject(res, body, { required: true });
      if (parsed === null) return true;
      const name = strField(parsed, 'name');
      if (name === undefined || name.trim() === '') {
        fail(res, 422, 'Repository name must be a non-empty string');
        return true;
      }
      if (store.getRepo(VIEWER_LOGIN, name) !== undefined) {
        fail(res, 422, `Repository ${VIEWER_LOGIN}/${name} already exists`);
        return true;
      }
      const description = parsed.description === null || parsed.description === undefined ? undefined : String(parsed.description);
      const isPrivate = typeof parsed.private === 'boolean' ? parsed.private : false;
      const defaultBranch = strField(parsed, 'default_branch') ?? strField(parsed, 'defaultBranch') ?? DEFAULT_BRANCH;
      const repo = store.createRepo(VIEWER_LOGIN, {
        name,
        description: description ?? null,
        private: isPrivate,
        defaultBranch: defaultBranch === '' ? DEFAULT_BRANCH : defaultBranch,
      });
      json(res, 201, repoJson(repo));
      return true;
    }
    fail(res, 404, 'Not Found');
    return true;
  }

  // /api/v3/repos/{owner}/{name}[...]
  if (rest.length >= 3 && rest[0] === 'repos') {
    const owner = rest[1];
    const repoName = rest[2];
    const repo = findRepo(store, owner, repoName);
    if (repo === undefined) {
      fail(res, 404, 'Not Found');
      return true;
    }
    const tail = rest.slice(3);

    // GET/PATCH/DELETE /repos/{o}/{r}
    if (tail.length === 0) {
      if (method === 'GET') {
        json(res, 200, repoJson(repo));
        return true;
      }
      if (method === 'PATCH') {
        const parsed = bodyObject(res, body, { required: true });
        if (parsed === null) return true;
        if (parsed.description !== undefined) {
          repo.description = parsed.description === null ? null : String(parsed.description);
        }
        if (typeof parsed.private === 'boolean') repo.isPrivate = parsed.private;
        const newBranch = strField(parsed, 'default_branch') ?? strField(parsed, 'defaultBranch');
        if (newBranch !== undefined) {
          if (newBranch.trim() === '') {
            fail(res, 422, 'default_branch must be a non-empty string');
            return true;
          }
          repo.defaultBranch = newBranch;
        }
        const newName = strField(parsed, 'name');
        if (newName !== undefined && newName !== repo.name) {
          if (newName.trim() === '') {
            fail(res, 422, 'Repository name must be a non-empty string');
            return true;
          }
          const clash = store.getRepo(VIEWER_LOGIN, newName);
          if (clash !== undefined && clash !== repo) {
            fail(res, 422, `Repository ${VIEWER_LOGIN}/${newName} already exists`);
            return true;
          }
          const oldFull = repo.fullName;
          const mutable = repo as unknown as { name: string; fullName: string };
          mutable.name = newName;
          mutable.fullName = `${repo.ownerLogin}/${newName}`;
          store.repos.delete(oldFull);
          store.repos.set(repo.fullName, repo);
        }
        repo.updatedAt = trialNowIso();
        json(res, 200, repoJson(repo));
        return true;
      }
      if (method === 'DELETE') {
        store.deleteRepo(owner, repoName);
        res.writeHead(204, { ...requestIdHeader() });
        res.end();
        return true;
      }
      fail(res, 404, 'Not Found');
      return true;
    }

    // POST /repos/{o}/{r}/git/refs  |  GET /repos/{o}/{r}/branches | GET /repos/{o}/{r}/commits
    if (tail.length === 2 && tail[0] === 'git' && tail[1] === 'refs' && method === 'POST') {
      const parsed = bodyObject(res, body, { required: true });
      if (parsed === null) return true;
      const ref = strField(parsed, 'ref');
      const sha = strField(parsed, 'sha');
      if (ref === undefined || ref.trim() === '' || sha === undefined || !SHA40.test(sha)) {
        fail(res, 422, 'A ref and a valid commit sha are required');
        return true;
      }
      if (repo.getCommit(sha) === undefined) {
        fail(res, 422, `Unknown sha ${sha}`);
        return true;
      }
      if (repo.refs.has(ref)) {
        fail(res, 422, `Reference ${ref} already exists`);
        return true;
      }
      repo.refs.set(ref, sha);
      json(res, 201, { ref, object: { sha } });
      return true;
    }
    if (tail.length === 1 && tail[0] === 'branches' && method === 'GET') {
      const out: Record<string, unknown>[] = [];
      for (const [ref, sha] of repo.refs) {
        if (!ref.startsWith('refs/heads/')) continue;
        out.push({ name: ref.slice('refs/heads/'.length), commit: { sha }, protected: false });
      }
      json(res, 200, out);
      return true;
    }
    if (tail.length === 1 && tail[0] === 'commits' && method === 'GET') {
      const refParam = query.get('sha');
      const tip = refParam === null || refParam === '' ? repo.resolveRef(repo.defaultBranch) : repo.resolveRef(refParam);
      if (tip === undefined) {
        fail(res, 404, 'Not Found');
        return true;
      }
      const commits = repo.listCommits(tip, 100);
      const { page, link } = paginate(req, query, commits);
      const headers: Record<string, string> = {};
      if (link !== null) headers.link = link;
      json(res, 200, page.map((c) => commitJson(c)), headers);
      return true;
    }

    // /repos/{o}/{r}/contents/{path...}
    if (tail.length >= 1 && tail[0] === 'contents') {
      const filePath = tail.slice(1).join('/');
      if (method === 'PUT') {
        const parsed = bodyObject(res, body, { required: true });
        if (parsed === null) return true;
        const message = strField(parsed, 'message');
        const contentB64 = strField(parsed, 'content');
        if (message === undefined || message === '' || contentB64 === undefined) {
          fail(res, 422, 'A commit message and base64 content are required');
          return true;
        }
        const branch = strField(parsed, 'branch') ?? repo.defaultBranch;
        if (branch.trim() === '') {
          fail(res, 422, 'branch must be a non-empty string');
          return true;
        }
        const givenSha = strField(parsed, 'sha');
        const tip = repo.resolveRef(branch);
        const files = tip === undefined ? new Map<string, Buffer>() : repo.filesAt(repo.getCommit(tip)?.tree ?? '');
        const existing = files.get(filePath);
        if (givenSha !== undefined) {
          if (existing === undefined) {
            fail(res, 409, 'sha given for a path that does not exist');
            return true;
          }
          const currentSha = repo.putBlob(existing);
          if (givenSha !== currentSha) {
            fail(res, 409, 'sha does not match the current blob');
            return true;
          }
        }
        const isUpdate = existing !== undefined;
        const contentBuf = Buffer.from(contentB64, 'base64');
        const blobSha = repo.putBlob(contentBuf);
        files.set(filePath, contentBuf);
        const parents = tip === undefined ? [] : [tip];
        const commitSha = commitFiles(repo, branch, files, message, parents);
        const baseName = filePath.split('/').pop() ?? filePath;
        json(res, isUpdate ? 200 : 201, {
          content: { sha: blobSha, encoding: 'base64', size: contentBuf.length, name: baseName, path: filePath },
          commit: { sha: commitSha, message },
        });
        return true;
      }
      if (method === 'GET') {
        const refParam = query.get('ref');
        const tip = refParam === null || refParam === '' ? repo.resolveRef(repo.defaultBranch) : repo.resolveRef(refParam);
        if (tip === undefined) {
          fail(res, 404, 'Not Found');
          return true;
        }
        const tipRec = repo.getCommit(tip);
        if (tipRec === undefined) {
          fail(res, 404, 'Not Found');
          return true;
        }
        const files = repo.filesAt(tipRec.tree);
        const exact = files.get(filePath);
        if (exact !== undefined) {
          const blobSha = repo.putBlob(exact);
          const baseName = filePath.split('/').pop() ?? filePath;
          json(res, 200, {
            type: 'file',
            encoding: 'base64',
            content: exact.toString('base64'),
            sha: blobSha,
            size: exact.length,
            name: baseName,
            path: filePath,
          });
          return true;
        }
        // Directory listing: immediate children only.
        const prefix = filePath === '' ? '' : `${filePath}/`;
        const children = new Map<string, { type: 'dir' | 'file'; name: string; path: string; sha: string; size?: number }>();
        for (const [p, content] of files) {
          if (!p.startsWith(prefix)) continue;
          const restPath = p.slice(prefix.length);
          if (restPath === '') continue;
          const slash = restPath.indexOf('/');
          if (slash < 0) {
            children.set(restPath, {
              type: 'file',
              name: restPath,
              path: p,
              sha: repo.putBlob(content),
              size: content.length,
            });
          } else {
            const dirName = restPath.slice(0, slash);
            if (!children.has(dirName)) {
              const dirSha = treeShaAt(repo, tipRec.tree, `${prefix}${dirName}`.replace(/\/$/, ''));
              children.set(dirName, {
                type: 'dir',
                name: dirName,
                path: `${prefix}${dirName}`,
                sha: dirSha ?? tipRec.tree,
              });
            }
          }
        }
        if (children.size === 0) {
          fail(res, 404, 'Not Found');
          return true;
        }
        const entries = [...children.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        json(res, 200, entries);
        return true;
      }
      if (method === 'DELETE') {
        const parsed = bodyObject(res, body, { required: true });
        if (parsed === null) return true;
        const message = strField(parsed, 'message');
        const givenSha = strField(parsed, 'sha');
        if (message === undefined || message === '' || givenSha === undefined) {
          fail(res, 422, 'A commit message and the current blob sha are required');
          return true;
        }
        const branch = strField(parsed, 'branch') ?? repo.defaultBranch;
        const tip = repo.resolveRef(branch);
        if (tip === undefined) {
          fail(res, 404, 'Not Found');
          return true;
        }
        const tipRec = repo.getCommit(tip);
        if (tipRec === undefined) {
          fail(res, 404, 'Not Found');
          return true;
        }
        const files = repo.filesAt(tipRec.tree);
        const existing = files.get(filePath);
        if (existing === undefined) {
          fail(res, 404, 'Not Found');
          return true;
        }
        if (givenSha !== repo.putBlob(existing)) {
          fail(res, 409, 'sha does not match the current blob');
          return true;
        }
        files.delete(filePath);
        const commitSha = commitFiles(repo, branch, files, message, [tip]);
        json(res, 200, { commit: { sha: commitSha, message } });
        return true;
      }
      fail(res, 404, 'Not Found');
      return true;
    }

    // POST /repos/{o}/{r}/labels  |  GET /repos/{o}/{r}/labels
    if (tail.length === 1 && tail[0] === 'labels') {
      if (method === 'GET') {
        json(res, 200, [...repo.labels.values()].map((l) => labelJson(l)));
        return true;
      }
      if (method === 'POST') {
        const parsed = bodyObject(res, body, { required: true });
        if (parsed === null) return true;
        const name = strField(parsed, 'name');
        if (name === undefined || name.trim() === '') {
          fail(res, 422, 'Label name must be a non-empty string');
          return true;
        }
        if (repo.labels.has(name)) {
          fail(res, 422, `Label ${name} already exists`);
          return true;
        }
        const label = {
          name,
          color: strField(parsed, 'color') ?? 'ededed',
          description: parsed.description === undefined || parsed.description === null ? '' : String(parsed.description),
        };
        repo.labels.set(name, label);
        json(res, 201, labelJson(label));
        return true;
      }
      fail(res, 404, 'Not Found');
      return true;
    }

    // /repos/{o}/{r}/issues[...]
    if (tail.length >= 1 && tail[0] === 'issues') {
      // POST /issues  |  GET /issues
      if (tail.length === 1) {
        if (method === 'POST') {
          const parsed = bodyObject(res, body, { required: true });
          if (parsed === null) return true;
          const title = strField(parsed, 'title');
          if (title === undefined || title.trim() === '') {
            fail(res, 422, 'Issue title must be a non-empty string');
            return true;
          }
          const labelNames: string[] = [];
          if (parsed.labels !== undefined) {
            if (!Array.isArray(parsed.labels) || parsed.labels.some((l) => typeof l !== 'string')) {
              fail(res, 422, 'labels must be an array of label names');
              return true;
            }
            for (const l of parsed.labels as string[]) {
              if (!repo.labels.has(l)) {
                fail(res, 422, `Label ${l} does not exist`);
                return true;
              }
              labelNames.push(l);
            }
          }
          const id = store.nextEntityId();
          const number = repo.nextIssueNumber;
          repo.nextIssueNumber += 1;
          const issue: IssueRec = {
            id,
            nodeId: nodeId('Issue', id),
            number,
            title,
            body: parsed.body === undefined || parsed.body === null ? '' : String(parsed.body),
            state: 'open',
            labels: labelNames.map((n) => repo.labels.get(n) as { name: string; color: string; description: string }),
            userLogin: VIEWER_LOGIN,
            userId: VIEWER_ID,
            createdAt: trialNowIso(),
            updatedAt: trialNowIso(),
            closedAt: null,
            comments: [],
          };
          repo.issues.set(number, issue);
          json(res, 201, issueJson(issue, repo));
          return true;
        }
        if (method === 'GET') {
          const state = query.get('state') ?? 'open';
          const direction = query.get('direction') ?? 'desc';
          let list = [...repo.issues.values()];
          if (state === 'open') list = list.filter((i) => i.state === 'open');
          else if (state === 'closed') list = list.filter((i) => i.state === 'closed');
          else if (state !== 'all') list = list.filter((i) => i.state === 'open');
          list.sort((a, b) => (direction === 'asc' ? a.number - b.number : b.number - a.number));
          const { page, link } = paginate(req, query, list);
          const headers: Record<string, string> = {};
          if (link !== null) headers.link = link;
          json(res, 200, page.map((i) => issueJson(i, repo)), headers);
          return true;
        }
        fail(res, 404, 'Not Found');
        return true;
      }
      // /issues/{n}[...]
      const issueNum = parseNumber(tail[1]);
      const issue = issueNum === undefined ? undefined : repo.issues.get(issueNum);
      if (issue === undefined) {
        fail(res, 404, 'Not Found');
        return true;
      }
      if (tail.length === 2) {
        if (method === 'GET') {
          json(res, 200, issueJson(issue, repo));
          return true;
        }
        if (method === 'PATCH') {
          const parsed = bodyObject(res, body, { required: true });
          if (parsed === null) return true;
          const newTitle = strField(parsed, 'title');
          if (newTitle !== undefined) issue.title = newTitle;
          if (parsed.body !== undefined) issue.body = parsed.body === null ? '' : String(parsed.body);
          if (parsed.labels !== undefined) {
            if (!Array.isArray(parsed.labels) || parsed.labels.some((l) => typeof l !== 'string')) {
              fail(res, 422, 'labels must be an array of label names');
              return true;
            }
            for (const l of parsed.labels as string[]) {
              if (!repo.labels.has(l)) {
                fail(res, 422, `Label ${l} does not exist`);
                return true;
              }
            }
            issue.labels = (parsed.labels as string[]).map((n) => repo.labels.get(n) as { name: string; color: string; description: string });
          }
          const newState = strField(parsed, 'state');
          if (newState !== undefined) {
            if (newState !== 'open' && newState !== 'closed') {
              fail(res, 422, 'state must be open or closed');
              return true;
            }
            issue.state = newState;
            issue.closedAt = newState === 'closed' ? trialNowIso() : null;
          }
          issue.updatedAt = trialNowIso();
          json(res, 200, issueJson(issue, repo));
          return true;
        }
        fail(res, 404, 'Not Found');
        return true;
      }
      if (tail.length === 3 && tail[2] === 'comments') {
        if (method === 'POST') {
          const parsed = bodyObject(res, body, { required: true });
          if (parsed === null) return true;
          const commentBody = strField(parsed, 'body');
          if (commentBody === undefined || commentBody === '') {
            fail(res, 422, 'Comment body must be a non-empty string');
            return true;
          }
          const comment = {
            id: repo.nextCommentId,
            body: commentBody,
            userLogin: VIEWER_LOGIN,
            userId: VIEWER_ID,
            createdAt: trialNowIso(),
            updatedAt: trialNowIso(),
          };
          repo.nextCommentId += 1;
          issue.comments.push(comment);
          issue.updatedAt = trialNowIso();
          json(res, 201, commentJson(comment, repo, issue.number));
          return true;
        }
        if (method === 'GET') {
          json(res, 200, issue.comments.map((c) => commentJson(c, repo, issue.number)));
          return true;
        }
        fail(res, 404, 'Not Found');
        return true;
      }
      fail(res, 404, 'Not Found');
      return true;
    }

    // /repos/{o}/{r}/pulls[...]
    if (tail.length >= 1 && tail[0] === 'pulls') {
      // POST /pulls  |  GET /pulls
      if (tail.length === 1) {
        if (method === 'POST') {
          const parsed = bodyObject(res, body, { required: true });
          if (parsed === null) return true;
          const title = strField(parsed, 'title');
          const headRaw = strField(parsed, 'head');
          const baseRaw = strField(parsed, 'base');
          if (title === undefined || title.trim() === '') {
            fail(res, 422, 'Pull request title must be a non-empty string');
            return true;
          }
          if (headRaw === undefined || headRaw.trim() === '' || baseRaw === undefined || baseRaw.trim() === '') {
            fail(res, 422, 'head and base branches are required');
            return true;
          }
          const headRef = stripOwnerPrefix(headRaw);
          const baseRef = stripOwnerPrefix(baseRaw);
          const headSha = repo.resolveRef(headRef);
          const baseSha = repo.resolveRef(baseRef);
          if (headSha === undefined || baseSha === undefined) {
            fail(res, 422, 'head or base ref does not resolve');
            return true;
          }
          const headRec = repo.getCommit(headSha);
          const baseRec = repo.getCommit(baseSha);
          if (headRec === undefined || baseRec === undefined) {
            fail(res, 422, 'head or base ref does not resolve to a commit');
            return true;
          }
          const id = store.nextEntityId();
          const number = repo.nextIssueNumber;
          repo.nextIssueNumber += 1;
          const pull: PullRec = {
            id,
            nodeId: nodeId('PullRequest', id),
            number,
            title,
            body: parsed.body === undefined || parsed.body === null ? '' : String(parsed.body),
            state: 'open',
            merged: false,
            mergeable: !repo.mergeConflicts(headSha, baseSha),
            mergedAt: null,
            mergeCommitSha: null,
            headRef,
            headSha,
            baseRef,
            baseSha,
            userLogin: VIEWER_LOGIN,
            userId: VIEWER_ID,
            createdAt: trialNowIso(),
            updatedAt: trialNowIso(),
            files: repo.diffTrees(baseRec.tree, headRec.tree),
          };
          repo.pulls.set(number, pull);
          json(res, 201, pullJson(pull, repo));
          return true;
        }
        if (method === 'GET') {
          const state = query.get('state') ?? 'open';
          let list = [...repo.pulls.values()];
          if (state === 'open') list = list.filter((p) => p.state === 'open');
          else if (state === 'closed') list = list.filter((p) => p.state === 'closed');
          else if (state !== 'all') list = list.filter((p) => p.state === 'open');
          list.sort((a, b) => a.number - b.number);
          const { page, link } = paginate(req, query, list);
          const headers: Record<string, string> = {};
          if (link !== null) headers.link = link;
          json(res, 200, page.map((p) => pullJson(p, repo)), headers);
          return true;
        }
        fail(res, 404, 'Not Found');
        return true;
      }
      const pullNum = parseNumber(tail[1]);
      const pull = pullNum === undefined ? undefined : repo.pulls.get(pullNum);
      if (pull === undefined) {
        fail(res, 404, 'Not Found');
        return true;
      }
      if (tail.length === 2) {
        if (method === 'GET') {
          json(res, 200, pullJson(pull, repo));
          return true;
        }
        fail(res, 404, 'Not Found');
        return true;
      }
      if (tail.length === 3 && tail[2] === 'files' && method === 'GET') {
        json(res, 200, pull.files.map((f) => pullFileJson(f)));
        return true;
      }
      if (tail.length === 3 && tail[2] === 'merge' && method === 'PUT') {
        // Body is optional here (merge_method / commit_message); only a
        // non-empty malformed body is a 400.
        let commitMessage: string | undefined;
        if (body.length > 0) {
          const parsed = bodyObject(res, body, { required: true });
          if (parsed === null) return true;
          commitMessage = strField(parsed, 'commit_message');
        }
        if (pull.merged || pull.state !== 'open') {
          fail(res, 405, 'Pull request is already merged or closed');
          return true;
        }
        const baseTip = repo.resolveRef(pull.baseRef) ?? pull.baseSha;
        const headRec = repo.getCommit(pull.headSha);
        const baseRec = repo.getCommit(baseTip);
        if (headRec === undefined || baseRec === undefined) {
          fail(res, 404, 'Not Found');
          return true;
        }
        if (repo.mergeConflicts(pull.headSha, baseTip)) {
          fail(res, 405, 'Pull request cannot be merged: conflicts');
          return true;
        }
        const message = commitMessage ?? `${pull.title} (#${pull.number})`;
        const squashSha = repo.createCommit({
          tree: headRec.tree,
          parents: [baseTip],
          message,
          authorName: VIEWER_NAME,
          authorEmail: VIEWER_EMAIL,
          authorDate: trialNowEpochSec(),
        });
        repo.refs.set(`refs/heads/${pull.baseRef}`, squashSha);
        repo.updatedAt = trialNowIso();
        repo.pushedAt = trialNowIso();
        pull.state = 'closed';
        pull.merged = true;
        pull.mergedAt = trialNowIso();
        pull.mergeCommitSha = squashSha;
        pull.updatedAt = trialNowIso();
        json(res, 200, { sha: squashSha, merged: true, message });
        return true;
      }
      fail(res, 404, 'Not Found');
      return true;
    }

    // Known repo, unknown sub-route.
    fail(res, 404, 'Not Found');
    return true;
  }

  // Unknown route under /api/v3 (authenticated: auth was checked above).
  fail(res, 404, 'Not Found');
  return true;
}
