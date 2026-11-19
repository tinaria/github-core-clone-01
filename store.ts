// The forge's one in-memory store, shared by REST, GraphQL, MCP and git smart HTTP.
// Everything deterministic: ids from counters, timestamps from MAKEFUN_TRIAL_NOW,
// no wall clock and no unseeded randomness anywhere in stored data or responses.
//
// Fixed identities come from the contest's seeded scenario (kit program/env/src/wire.ts,
// buildScenario, SCENARIO_SEED 0x6a09e667f3bcc909n): the viewer the bearer token names is
// "adaiversen" (id 1000), the stranger is "olgabauer", the teammate "quinnkeller".

import { createHash } from 'node:crypto';

export const VIEWER_LOGIN = 'adaiversen';
export const VIEWER_ID = 1000;
export const VIEWER_NAME = 'ada iversen';
export const VIEWER_EMAIL = 'adaiversen@example.invalid';
export const TEAMMATE_LOGIN = 'quinnkeller';
export const STRANGER_LOGIN = 'olgabauer';
export const DEFAULT_BRANCH = 'main';
export const FALLBACK_NOW_ISO = '2026-11-14T06:30:00Z';

/** The trial's only "now": MAKEFUN_TRIAL_NOW, or the competition's opening time. */
export function trialNowIso(): string {
  const raw = (process.env.MAKEFUN_TRIAL_NOW ?? '').trim();
  if (raw !== '') return raw;
  return FALLBACK_NOW_ISO;
}

/** trialNowIso as epoch seconds (for git author/committer lines). */
export function trialNowEpochSec(): number {
  const ms = Date.parse(trialNowIso());
  if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  return Math.floor(Date.parse(FALLBACK_NOW_ISO) / 1000);
}

/** A deterministic node id: base64 of "01:<Kind><id>", GitHub's shape. */
export function nodeId(kind: string, id: number): string {
  return Buffer.from(`01:${kind}${id}`, 'utf8').toString('base64');
}

/** Deterministic request ids: req-1, req-2, ... (never empty, never random). */
let requestCounter = 0;
export function newRequestId(): string {
  requestCounter += 1;
  return `req-${requestCounter}`;
}

/** The bearer token the suite presents (MAKEFUN_SHOP_TOKEN). Empty when unset. */
export function expectedToken(): string {
  return process.env.MAKEFUN_SHOP_TOKEN ?? '';
}

/** True when the Authorization header carries the suite's token. */
export function isAuthenticated(authorization: string | string[] | undefined): boolean {
  if (typeof authorization !== 'string') return false;
  const m = /^Bearer\s+(.+)$/.exec(authorization.trim());
  if (m === null) return false;
  const token = m[1].trim();
  if (token === '') return false;
  const expected = expectedToken();
  if (expected === '') return true; // no token configured: any non-empty bearer counts
  return token === expected;
}

export interface StoreUser {
  login: string;
  id: number;
  name: string;
  email: string;
  type: 'User';
}

export const VIEWER: StoreUser = {
  login: VIEWER_LOGIN,
  id: VIEWER_ID,
  name: VIEWER_NAME,
  email: VIEWER_EMAIL,
  type: 'User',
};

export function userJson(login: string, id: number): Record<string, unknown> {
  return { login, id, type: 'User' };
}

// ---------------------------------------------------------------- git objects

export interface TreeEntry {
  mode: string;
  name: string;
  sha: string;
  kind: 'blob' | 'tree' | 'commit';
}

export interface GitCommitRecord {
  sha: string;
  tree: string;
  parents: string[];
  message: string;
  authorName: string;
  authorEmail: string;
  authorDate: number;
  committerName: string;
  committerEmail: string;
  committerDate: number;
  /** Monotonic creation order inside this process (stable listing order). */
  seq: number;
}

export interface LabelRec {
  name: string;
  color: string;
  description: string;
}

export interface IssueCommentRec {
  id: number;
  body: string;
  userLogin: string;
  userId: number;
  createdAt: string;
  updatedAt: string;
}

export interface IssueRec {
  id: number;
  nodeId: string;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: LabelRec[];
  userLogin: string;
  userId: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  comments: IssueCommentRec[];
}

export interface PullFileRec {
  filename: string;
  status: 'added' | 'removed' | 'modified';
  additions: number;
  deletions: number;
  changes: number;
}

export interface PullRec {
  id: number;
  nodeId: string;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  merged: boolean;
  mergeable: boolean;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
  userLogin: string;
  userId: number;
  createdAt: string;
  updatedAt: string;
  files: PullFileRec[];
}

/** SHA-1 of a git object: "<type> <len>\0" + content. */
export function gitHash(type: 'blob' | 'tree' | 'commit' | 'tag', content: Buffer): string {
  const header = Buffer.from(`${type} ${content.length}\0`, 'utf8');
  return createHash('sha1').update(header).update(content).digest('hex');
}

function splitObject(raw: Buffer): { type: string; body: Buffer } | null {
  const nul = raw.indexOf(0);
  if (nul < 0) return null;
  const header = raw.subarray(0, nul).toString('utf8');
  const m = /^(\w+) (\d+)$/.exec(header);
  if (m === null) return null;
  return { type: m[1], body: raw.subarray(nul + 1) };
}

function parseCommitBody(sha: string, body: Buffer, seq: number): GitCommitRecord | null {
  const text = body.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split < 0 ? text : text.slice(0, split);
  const message = split < 0 ? '' : text.slice(split + 2);
  let tree = '';
  const parents: string[] = [];
  let authorName = VIEWER_NAME;
  let authorEmail = VIEWER_EMAIL;
  let authorDate = trialNowEpochSec();
  let committerName = VIEWER_NAME;
  let committerEmail = VIEWER_EMAIL;
  let committerDate = trialNowEpochSec();
  for (const line of head.split('\n')) {
    if (line.startsWith('tree ')) tree = line.slice(5).trim();
    else if (line.startsWith('parent ')) parents.push(line.slice(7).trim());
    else if (line.startsWith('author ')) {
      const mm = /^author (.*) <(.*)> (\d+) [+-]\d{4}$/.exec(line);
      if (mm !== null) {
        authorName = mm[1];
        authorEmail = mm[2];
        authorDate = Number.parseInt(mm[3], 10);
      }
    } else if (line.startsWith('committer ')) {
      const mm = /^committer (.*) <(.*)> (\d+) [+-]\d{4}$/.exec(line);
      if (mm !== null) {
        committerName = mm[1];
        committerEmail = mm[2];
        committerDate = Number.parseInt(mm[3], 10);
      }
    }
  }
  if (tree === '') return null;
  return {
    sha,
    tree,
    parents,
    message,
    authorName,
    authorEmail,
    authorDate,
    committerName,
    committerEmail,
    committerDate,
    seq,
  };
}

function parseTreeBody(body: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let off = 0;
  while (off < body.length) {
    const sp = body.indexOf(0x20, off);
    if (sp < 0) break;
    const nul = body.indexOf(0, sp);
    if (nul < 0 || nul + 21 > body.length) break;
    const mode = body.subarray(off, sp).toString('utf8');
    const name = body.subarray(sp + 1, nul).toString('utf8');
    const sha = body.subarray(nul + 1, nul + 21).toString('hex');
    const kind: TreeEntry['kind'] = mode === '40000' ? 'tree' : mode === '160000' ? 'commit' : 'blob';
    entries.push({ mode, name, sha, kind });
    off = nul + 21;
  }
  return entries;
}

function countLines(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < buf.length; i += 1) if (buf[i] === 0x0a) n += 1;
  if (buf[buf.length - 1] !== 0x0a) n += 1;
  return n;
}

// ---------------------------------------------------------------- repo state

export class RepoState {
  readonly id: number;
  readonly nodeId: string;
  readonly name: string;
  readonly fullName: string;
  readonly ownerLogin: string;
  description: string | null;
  isPrivate: boolean;
  defaultBranch: string;
  createdAt: string;
  updatedAt: string;
  pushedAt: string;

  /** Raw git objects by sha ("<type> <len>\0<body>"). */
  readonly objects = new Map<string, Buffer>();
  /** Parsed commits by sha (filled by putObject and createCommit). */
  readonly commits = new Map<string, GitCommitRecord>();
  /** Parsed trees by sha (filled by putObject and buildTree). */
  readonly trees = new Map<string, TreeEntry[]>();
  /** Full ref name ("refs/heads/main") -> commit sha. */
  readonly refs = new Map<string, string>();
  readonly labels = new Map<string, LabelRec>();
  readonly issues = new Map<number, IssueRec>();
  readonly pulls = new Map<number, PullRec>();
  nextIssueNumber = 1;
  nextCommentId = 1;
  private commitSeq = 0;

  constructor(id: number, ownerLogin: string, name: string, description: string | null, isPrivate: boolean, defaultBranch: string) {
    this.id = id;
    this.nodeId = nodeId('Repository', id);
    this.ownerLogin = ownerLogin;
    this.name = name;
    this.fullName = `${ownerLogin}/${name}`;
    this.description = description;
    this.isPrivate = isPrivate;
    this.defaultBranch = defaultBranch;
    const now = trialNowIso();
    this.createdAt = now;
    this.updatedAt = now;
    this.pushedAt = now;
  }

  /** Store a raw object; indexes commits and trees. Returns its sha. */
  putObject(raw: Buffer): string {
    const parsed = splitObject(raw);
    if (parsed === null) throw new Error('malformed git object');
    const sha = gitHash(parsed.type as 'blob' | 'tree' | 'commit' | 'tag', parsed.body);
    if (!this.objects.has(sha)) {
      this.objects.set(sha, raw);
      if (parsed.type === 'commit') {
        const rec = parseCommitBody(sha, parsed.body, this.commitSeq);
        if (rec !== null) {
          this.commitSeq += 1;
          this.commits.set(sha, rec);
        }
      } else if (parsed.type === 'tree') {
        this.trees.set(sha, parseTreeBody(parsed.body));
      }
    }
    return sha;
  }

  putBlob(content: Buffer): string {
    const raw = Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'utf8'), content]);
    return this.putObject(raw);
  }

  /** Build (and store) the tree for a flat path -> content map. Returns the root tree sha. */
  buildTree(files: Map<string, Buffer>): string {
    const build = (prefix: string): string => {
      const entries: { mode: string; name: string; sha: string }[] = [];
      const dirs = new Set<string>();
      for (const [path, content] of files) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash < 0) {
          entries.push({ mode: '100644', name: rest, sha: this.putBlob(content) });
        } else {
          dirs.add(rest.slice(0, slash));
        }
      }
      for (const dir of [...dirs].sort()) {
        entries.push({ mode: '40000', name: dir, sha: build(`${prefix}${dir}/`) });
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const parts: Buffer[] = [];
      for (const e of entries) {
        parts.push(Buffer.from(`${e.mode} ${e.name}\0`, 'utf8'));
        parts.push(Buffer.from(e.sha, 'hex'));
      }
      const body = Buffer.concat(parts);
      const raw = Buffer.concat([Buffer.from(`tree ${body.length}\0`, 'utf8'), body]);
      return this.putObject(raw);
    };
    return build('');
  }

  createCommit(opts: {
    tree: string;
    parents: string[];
    message: string;
    authorName: string;
    authorEmail: string;
    authorDate: number;
    committerName?: string;
    committerEmail?: string;
    committerDate?: number;
  }): string {
    const committerName = opts.committerName ?? opts.authorName;
    const committerEmail = opts.committerEmail ?? opts.authorEmail;
    const committerDate = opts.committerDate ?? opts.authorDate;
    let head = `tree ${opts.tree}\n`;
    for (const p of opts.parents) head += `parent ${p}\n`;
    head += `author ${opts.authorName} <${opts.authorEmail}> ${opts.authorDate} +0000\n`;
    head += `committer ${committerName} <${committerEmail}> ${committerDate} +0000\n`;
    const body = Buffer.from(`${head}\n${opts.message}`, 'utf8');
    const raw = Buffer.concat([Buffer.from(`commit ${body.length}\0`, 'utf8'), body]);
    return this.putObject(raw);
  }

  getCommit(sha: string): GitCommitRecord | undefined {
    return this.commits.get(sha);
  }

  getTree(sha: string): TreeEntry[] | undefined {
    return this.trees.get(sha);
  }

  /** Blob content without the object header, or undefined. */
  readBlob(sha: string): Buffer | undefined {
    const raw = this.objects.get(sha);
    if (raw === undefined) return undefined;
    const parsed = splitObject(raw);
    if (parsed === null || parsed.type !== 'blob') return undefined;
    return parsed.body;
  }

  /** Resolve a branch name, full ref, or 40-hex sha to a commit sha. */
  resolveRef(ref: string): string | undefined {
    if (/^[0-9a-f]{40}$/.test(ref) && this.commits.has(ref)) return ref;
    if (ref.startsWith('refs/')) return this.refs.get(ref);
    return this.refs.get(`refs/heads/${ref}`);
  }

  /** Flatten a tree into path -> blob content. */
  filesAt(treeSha: string): Map<string, Buffer> {
    const out = new Map<string, Buffer>();
    const walk = (sha: string, prefix: string): void => {
      const entries = this.trees.get(sha);
      if (entries === undefined) return;
      for (const e of entries) {
        if (e.kind === 'blob') {
          const content = this.readBlob(e.sha);
          if (content !== undefined) out.set(`${prefix}${e.name}`, content);
        } else if (e.kind === 'tree') {
          walk(e.sha, `${prefix}${e.name}/`);
        }
      }
    };
    walk(treeSha, '');
    return out;
  }

  /** Commits reachable from a tip, newest first (seq desc), capped at `limit`. */
  listCommits(fromSha: string, limit = 100): GitCommitRecord[] {
    const seen = new Set<string>();
    const queue: string[] = [fromSha];
    const found: GitCommitRecord[] = [];
    while (queue.length > 0) {
      const sha = queue.shift() as string;
      if (seen.has(sha)) continue;
      seen.add(sha);
      const rec = this.commits.get(sha);
      if (rec === undefined) continue;
      found.push(rec);
      for (const p of rec.parents) queue.push(p);
    }
    found.sort((a, b) => b.seq - a.seq);
    return found.slice(0, limit);
  }

  isAncestor(anc: string, desc: string): boolean {
    if (anc === desc) return true;
    const seen = new Set<string>();
    const queue: string[] = [desc];
    while (queue.length > 0) {
      const sha = queue.shift() as string;
      if (sha === anc) return true;
      if (seen.has(sha)) continue;
      seen.add(sha);
      const rec = this.commits.get(sha);
      if (rec !== undefined) for (const p of rec.parents) queue.push(p);
    }
    return false;
  }

  mergeBase(a: string, b: string): string | null {
    const ancA = new Map<string, number>();
    const queueA: Array<[string, number]> = [[a, 0]];
    while (queueA.length > 0) {
      const [sha, depth] = queueA.shift() as [string, number];
      if (ancA.has(sha)) continue;
      ancA.set(sha, depth);
      const rec = this.commits.get(sha);
      if (rec !== undefined) for (const p of rec.parents) queueA.push([p, depth + 1]);
    }
    const seenB = new Set<string>();
    const queueB: Array<[string, number]> = [[b, 0]];
    let best: string | null = null;
    let bestDepth = Number.POSITIVE_INFINITY;
    while (queueB.length > 0) {
      const [sha, depth] = queueB.shift() as [string, number];
      if (seenB.has(sha)) continue;
      seenB.add(sha);
      const dA = ancA.get(sha);
      if (dA !== undefined && dA + depth < bestDepth) {
        best = sha;
        bestDepth = dA + depth;
      }
      const rec = this.commits.get(sha);
      if (rec !== undefined) for (const p of rec.parents) queueB.push([p, depth + 1]);
    }
    return best;
  }

  /** Line-level diff between two trees, for pull-request files. */
  diffTrees(baseTree: string, headTree: string): PullFileRec[] {
    const base = this.filesAt(baseTree);
    const head = this.filesAt(headTree);
    const out: PullFileRec[] = [];
    const paths = new Set([...base.keys(), ...head.keys()]);
    for (const path of [...paths].sort()) {
      const b = base.get(path);
      const h = head.get(path);
      if (b !== undefined && h !== undefined) {
        if (!b.equals(h)) {
          const bLines = b.toString('utf8').split('\n');
          const hLines = h.toString('utf8').split('\n');
          const bSet = new Map<string, number>();
          for (const l of bLines) bSet.set(l, (bSet.get(l) ?? 0) + 1);
          let additions = 0;
          for (const l of hLines) {
            const left = bSet.get(l) ?? 0;
            if (left > 0) bSet.set(l, left - 1);
            else additions += 1;
          }
          let deletions = 0;
          for (const left of bSet.values()) deletions += left;
          out.push({ filename: path, status: 'modified', additions, deletions, changes: additions + deletions });
        }
      } else if (h !== undefined) {
        const additions = countLines(h);
        out.push({ filename: path, status: 'added', additions, deletions: 0, changes: additions });
      } else if (b !== undefined) {
        const deletions = countLines(b);
        out.push({ filename: path, status: 'removed', additions: 0, deletions, changes: deletions });
      }
    }
    return out;
  }

  /** Does merging head into base conflict? (same file changed both ways, differently). */
  mergeConflicts(headSha: string, baseSha: string): boolean {
    const base = this.mergeBase(headSha, baseSha);
    if (base === null) return false;
    const baseRec = this.commits.get(base);
    const headRec = this.commits.get(headSha);
    const baseTipRec = this.commits.get(baseSha);
    if (baseRec === undefined || headRec === undefined || baseTipRec === undefined) return false;
    const ancestor = this.filesAt(baseRec.tree);
    const head = this.filesAt(headRec.tree);
    const tip = this.filesAt(baseTipRec.tree);
    const paths = new Set([...ancestor.keys(), ...head.keys(), ...tip.keys()]);
    for (const path of paths) {
      const a = ancestor.get(path);
      const h = head.get(path);
      const t = tip.get(path);
      const headChanged = (a === undefined && h !== undefined) || (a !== undefined && h === undefined) || (a !== undefined && h !== undefined && !a.equals(h));
      const tipChanged = (a === undefined && t !== undefined) || (a !== undefined && t === undefined) || (a !== undefined && t !== undefined && !a.equals(t));
      if (headChanged && tipChanged) {
        const same = (h === undefined && t === undefined) || (h !== undefined && t !== undefined && h.equals(t));
        if (!same) return true;
      }
    }
    return false;
  }
}

// ---------------------------------------------------------------- the store

export interface CreateRepoOpts {
  name: string;
  description?: string | null;
  private?: boolean;
  defaultBranch?: string;
}

export class Store {
  readonly repos = new Map<string, RepoState>();
  private nextId = 1;

  nextEntityId(): number {
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  createRepo(ownerLogin: string, opts: CreateRepoOpts): RepoState {
    const id = this.nextEntityId();
    const repo = new RepoState(
      id,
      ownerLogin,
      opts.name,
      opts.description ?? null,
      opts.private ?? false,
      opts.defaultBranch ?? DEFAULT_BRANCH,
    );
    this.repos.set(repo.fullName, repo);
    return repo;
  }

  getRepo(owner: string, name: string): RepoState | undefined {
    return this.repos.get(`${owner}/${name}`);
  }

  deleteRepo(owner: string, name: string): boolean {
    return this.repos.delete(`${owner}/${name}`);
  }

  listReposByOwner(owner: string): RepoState[] {
    const out: RepoState[] = [];
    for (const repo of this.repos.values()) if (repo.ownerLogin === owner) out.push(repo);
    return out;
  }
}

// ---------------------------------------------------------------- serializers
// One shape for every surface, so a repo/issue/pull created over MCP reads back
// over REST and GraphQL as the same object, ids unchanged.

export function repoJson(repo: RepoState): Record<string, unknown> {
  return {
    id: repo.id,
    node_id: repo.nodeId,
    name: repo.name,
    full_name: repo.fullName,
    owner: userJson(repo.ownerLogin, repo.ownerLogin === VIEWER_LOGIN ? VIEWER_ID : 0),
    private: repo.isPrivate,
    description: repo.description,
    default_branch: repo.defaultBranch,
    created_at: repo.createdAt,
    updated_at: repo.updatedAt,
    pushed_at: repo.pushedAt,
    html_url: `/repos/${repo.fullName}`,
    url: `/api/v3/repos/${repo.fullName}`,
    has_issues: true,
    has_projects: false,
    has_wiki: false,
  };
}

export function labelJson(label: LabelRec): Record<string, unknown> {
  return { name: label.name, color: label.color, description: label.description };
}

export function issueJson(issue: IssueRec, repo: RepoState): Record<string, unknown> {
  return {
    id: issue.id,
    node_id: issue.nodeId,
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    labels: issue.labels.map(labelJson),
    user: userJson(issue.userLogin, issue.userId),
    assignee: null,
    created_at: issue.createdAt,
    updated_at: issue.updatedAt,
    closed_at: issue.closedAt,
    comments: issue.comments.length,
    url: `/api/v3/repos/${repo.fullName}/issues/${issue.number}`,
    html_url: `/repos/${repo.fullName}/issues/${issue.number}`,
  };
}

export function commentJson(comment: IssueCommentRec, repo: RepoState, issueNumber: number): Record<string, unknown> {
  return {
    id: comment.id,
    body: comment.body,
    user: userJson(comment.userLogin, comment.userId),
    created_at: comment.createdAt,
    updated_at: comment.updatedAt,
    url: `/api/v3/repos/${repo.fullName}/issues/${issueNumber}/comments/${comment.id}`,
    html_url: `/repos/${repo.fullName}/issues/${issueNumber}#issuecomment-${comment.id}`,
  };
}

export function pullJson(pull: PullRec, repo: RepoState): Record<string, unknown> {
  return {
    id: pull.id,
    node_id: pull.nodeId,
    number: pull.number,
    title: pull.title,
    body: pull.body,
    state: pull.state,
    merged: pull.merged,
    mergeable: pull.mergeable,
    merged_at: pull.mergedAt,
    merge_commit_sha: pull.mergeCommitSha,
    head: {
      ref: pull.headRef,
      sha: pull.headSha,
      label: `${repo.ownerLogin}:${pull.headRef}`,
      repo: repoJson(repo),
    },
    base: {
      ref: pull.baseRef,
      sha: pull.baseSha,
      label: `${repo.ownerLogin}:${pull.baseRef}`,
      repo: repoJson(repo),
    },
    user: userJson(pull.userLogin, pull.userId),
    created_at: pull.createdAt,
    updated_at: pull.updatedAt,
    closed_at: pull.state === 'closed' ? pull.updatedAt : null,
    url: `/api/v3/repos/${repo.fullName}/pulls/${pull.number}`,
    html_url: `/repos/${repo.fullName}/pull/${pull.number}`,
  };
}

export function pullFileJson(file: PullFileRec): Record<string, unknown> {
  return {
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
  };
}
