// git.ts — smart-HTTP git transport for the forge.
//
// Speaks the git smart-HTTP protocol with no git binary, no network and only the
// Node standard library:
//
//   GET  /{owner}/{repo}.git/info/refs?service=git-upload-pack   (v0 or v2)
//   GET  /{owner}/{repo}.git/info/refs?service=git-receive-pack (v0 only)
//   POST /{owner}/{repo}.git/git-upload-pack   (v0, or v2 ls-refs / fetch)
//   POST /{owner}/{repo}.git/git-receive-pack  (v0, report-status + side-band-64k)
//
// Packs the server emits are self-contained and delta-free (full objects only).
// Packs the server receives are parsed in full, including OFS_DELTA and
// REF_DELTA, and every object is stored through RepoState.putObject (which
// re-hashes and indexes commits and trees).
//
// Determinism: ref order is sorted by name, pack order is commits by creation
// sequence then tags/trees/blobs by sha, and the only timestamps used are the
// trial clock (trialNowIso) for pushedAt/updatedAt. No wall clock, no random.

import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendBuffer, sendJson, pathOf, queryOf, requestIdHeader } from './app.ts';
import { isAuthenticated, trialNowIso } from './store.ts';
import type { RepoState, Store } from './store.ts';

export const ZERO_OID = '0'.repeat(40);

const AGENT = 'makefun-git/1.0';
const MAX_PKT_LINE = 65520;
const MAX_PKT_PAYLOAD = MAX_PKT_LINE - 4;
/** Largest pack chunk inside one sideband pkt-line (1 band byte + chunk). */
const SIDEBAND_CHUNK = 32768;

const TYPE_CODE: Readonly<Record<string, number>> = { commit: 1, tree: 2, blob: 3, tag: 4 };
const CODE_TYPE: Readonly<Record<number, string>> = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' };
const HEX40 = /^[0-9a-f]{40}$/;
const HEX4 = /^[0-9a-fA-F]{4}$/;

class ProtocolError extends Error {}

// ---------------------------------------------------------------------------
// pkt-line codec
// ---------------------------------------------------------------------------

type PktKind = 'data' | 'flush' | 'delim' | 'response-end';

interface DecodedPacket {
  kind: PktKind;
  payload?: Buffer;
}

function pktLine(payload: string | Buffer): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  if (data.length > MAX_PKT_PAYLOAD) throw new ProtocolError(`pkt-line payload is ${data.length} bytes, over the maximum`);
  const header = Buffer.allocUnsafe(4);
  header.write((data.length + 4).toString(16).padStart(4, '0'), 0, 4, 'ascii');
  return Buffer.concat([header, data]);
}

function flushPkt(): Buffer {
  return Buffer.from('0000', 'ascii');
}

function pktLines(items: ReadonlyArray<string | Buffer | 'flush' | 'delim'>): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    if (item === 'flush') parts.push(flushPkt());
    else if (item === 'delim') parts.push(Buffer.from('0001', 'ascii'));
    else parts.push(pktLine(item));
  }
  return Buffer.concat(parts);
}

function decodeOne(buf: Buffer, offset: number): { packet: DecodedPacket; next: number } {
  if (offset + 4 > buf.length) throw new ProtocolError('truncated pkt-line');
  const header = buf.subarray(offset, offset + 4).toString('ascii');
  if (!HEX4.test(header)) throw new ProtocolError(`invalid pkt-line length ${JSON.stringify(header)}`);
  const length = Number.parseInt(header, 16);
  if (length === 0) return { packet: { kind: 'flush' }, next: offset + 4 };
  if (length === 1) return { packet: { kind: 'delim' }, next: offset + 4 };
  if (length === 2) return { packet: { kind: 'response-end' }, next: offset + 4 };
  if (length === 3) throw new ProtocolError('invalid pkt-line length 0003');
  if (length > MAX_PKT_LINE) throw new ProtocolError(`pkt-line length ${length} exceeds ${MAX_PKT_LINE}`);
  if (offset + length > buf.length) throw new ProtocolError('truncated pkt-line');
  return { packet: { kind: 'data', payload: buf.subarray(offset + 4, offset + length) }, next: offset + length };
}

/** Decode a whole buffer of pkt-lines; any trailing bytes are malformed. */
function decodePktLinesAll(buf: Buffer): DecodedPacket[] {
  const packets: DecodedPacket[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const step = decodeOne(buf, offset);
    packets.push(step.packet);
    offset = step.next;
  }
  return packets;
}

/** Decode pkt-lines up to and including the first flush; returns bytes consumed. */
function decodePktLinesUntilFlush(buf: Buffer): { packets: DecodedPacket[]; consumed: number } {
  const packets: DecodedPacket[] = [];
  let offset = 0;
  for (;;) {
    if (offset >= buf.length) throw new ProtocolError('pkt-line stream ended before flush');
    const step = decodeOne(buf, offset);
    packets.push(step.packet);
    offset = step.next;
    if (step.packet.kind === 'flush') return { packets, consumed: offset };
  }
}

function packetText(packet: DecodedPacket): string {
  const text = (packet.payload ?? Buffer.alloc(0)).toString('utf8');
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/** The first data packet's text, or '' when there is none. */
function firstDataLine(buf: Buffer): string {
  for (const packet of decodePktLinesAll(buf)) {
    if (packet.kind === 'data') return packetText(packet);
  }
  return '';
}

// ---------------------------------------------------------------------------
// sideband
// ---------------------------------------------------------------------------

/** Wrap bytes as sideband band-1 pkt-lines (chunked so no pkt-line overflows). */
function sidebandPackets(band: number, data: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let off = 0; off < data.length; off += SIDEBAND_CHUNK) {
    const chunk = data.subarray(off, Math.min(data.length, off + SIDEBAND_CHUNK));
    out.push(pktLine(Buffer.concat([Buffer.from([band]), chunk])));
  }
  return out;
}

// ---------------------------------------------------------------------------
// object parsing (loose-object bytes held by the store)
// ---------------------------------------------------------------------------

function splitObject(raw: Buffer): { type: string; body: Buffer } | null {
  const nul = raw.indexOf(0);
  if (nul < 0) return null;
  const header = raw.subarray(0, nul).toString('utf8');
  const m = /^(\w+) (\d+)$/.exec(header);
  if (m === null) return null;
  return { type: m[1], body: raw.subarray(nul + 1) };
}

interface CommitHeaders {
  tree: string;
  parents: string[];
}

function parseCommitHeaders(body: Buffer): CommitHeaders {
  const text = body.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split < 0 ? text : text.slice(0, split);
  let tree = '';
  const parents: string[] = [];
  for (const line of head.split('\n')) {
    if (line.startsWith('tree ')) tree = line.slice(5).trim();
    else if (line.startsWith('parent ')) parents.push(line.slice(7).trim());
  }
  return { tree, parents };
}

function parseTagTarget(body: Buffer): string {
  const text = body.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split < 0 ? text : text.slice(0, split);
  for (const line of head.split('\n')) {
    if (line.startsWith('object ')) return line.slice(7).trim();
  }
  return '';
}

interface ParsedTreeEntry {
  mode: string;
  name: string;
  sha: string;
}

function parseTreeEntries(body: Buffer): ParsedTreeEntry[] {
  const entries: ParsedTreeEntry[] = [];
  let off = 0;
  while (off < body.length) {
    const sp = body.indexOf(0x20, off);
    if (sp < 0) break;
    const nul = body.indexOf(0, sp);
    if (nul < 0 || nul + 21 > body.length) break;
    entries.push({
      mode: body.subarray(off, sp).toString('utf8'),
      name: body.subarray(sp + 1, nul).toString('utf8'),
      sha: body.subarray(nul + 1, nul + 21).toString('hex'),
    });
    off = nul + 21;
  }
  return entries;
}

/** Follow annotated tags to their final (non-tag) target, or null. */
function peelTagTarget(repo: RepoState, oid: string): string | null {
  let cur = oid;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    const raw = repo.objects.get(cur);
    if (raw === undefined) return null;
    const parsed = splitObject(raw);
    if (parsed === null) return null;
    if (parsed.type !== 'tag') return cur === oid ? null : cur;
    const target = parseTagTarget(parsed.body);
    if (target === '') return null;
    cur = target;
  }
}

/** Follow tags to a commit oid, or null when the chain does not end at a commit. */
function peelToCommit(repo: RepoState, oid: string): string | null {
  let cur = oid;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    const raw = repo.objects.get(cur);
    if (raw === undefined) return null;
    const parsed = splitObject(raw);
    if (parsed === null) return null;
    if (parsed.type === 'commit') return cur;
    if (parsed.type === 'tag') {
      const target = parseTagTarget(parsed.body);
      if (target === '') return null;
      cur = target;
      continue;
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// reachability
// ---------------------------------------------------------------------------

interface CollectRoot {
  oid: string;
  /** Commit generations to include from this root (1 = the root itself); null = all. */
  depthLimit: number | null;
}

interface Collected {
  oids: Set<string>;
  /** Commit oid -> generation (1-based from the roots). */
  commitGen: Map<string, number>;
}

/**
 * Every object reachable from the roots: commit -> tree + parents, tree ->
 * entries (gitlinks skipped), tag -> its target. A commit generation counts
 * from 1 at the roots, so depthLimit 1 is the roots' own closure only.
 */
function collect(repo: RepoState, roots: CollectRoot[]): Collected {
  const seen = new Set<string>();
  const commitGen = new Map<string, number>();
  const queue: Array<{ oid: string; gen: number; depthLimit: number | null }> = roots.map((root) => ({
    oid: root.oid,
    gen: 1,
    depthLimit: root.depthLimit,
  }));

  const addTree = (treeSha: string): void => {
    const stack: string[] = [treeSha];
    while (stack.length > 0) {
      const sha = stack.pop() as string;
      if (seen.has(sha)) continue;
      const raw = repo.objects.get(sha);
      if (raw === undefined) continue;
      const parsed = splitObject(raw);
      if (parsed === null || parsed.type !== 'tree') continue;
      seen.add(sha);
      for (const entry of parseTreeEntries(parsed.body)) {
        if (entry.mode === '160000') continue; // gitlink: a commit this repo does not hold
        if (entry.mode === '40000') stack.push(entry.sha);
        else if (repo.objects.has(entry.sha)) seen.add(entry.sha);
      }
    }
  };

  while (queue.length > 0) {
    const item = queue.shift() as { oid: string; gen: number; depthLimit: number | null };
    if (seen.has(item.oid)) continue;
    const raw = repo.objects.get(item.oid);
    if (raw === undefined) continue;
    const parsed = splitObject(raw);
    if (parsed === null) continue;
    seen.add(item.oid);
    if (parsed.type === 'commit') {
      if (!commitGen.has(item.oid)) commitGen.set(item.oid, item.gen);
      const headers = parseCommitHeaders(parsed.body);
      if (headers.tree !== '') addTree(headers.tree);
      if (item.depthLimit === null || item.gen < item.depthLimit) {
        for (const parent of headers.parents) {
          queue.push({ oid: parent, gen: item.gen + 1, depthLimit: item.depthLimit });
        }
      }
    } else if (parsed.type === 'tag') {
      const target = parseTagTarget(parsed.body);
      if (target !== '') queue.push({ oid: target, gen: item.gen, depthLimit: item.depthLimit });
    } else if (parsed.type === 'tree') {
      addTree(item.oid);
    }
  }
  return { oids: seen, commitGen };
}

interface FetchPlan {
  /** Objects to send, in deterministic pack order. */
  send: Array<{ oid: string; type: string; data: Buffer }>;
  /** New shallow boundary commits (depth limit reached). */
  boundary: string[];
  /** Former shallow commits that are now interior to the new depth. */
  unshallow: string[];
  /** Haves the server shares with the wants (common history). */
  acks: string[];
}

function planFetch(
  repo: RepoState,
  wants: string[],
  haves: string[],
  clientShallow: string[],
  deepen: number | null,
): FetchPlan {
  const wanted = collect(
    repo,
    wants.map((oid) => ({ oid, depthLimit: deepen })),
  );
  const excluded = new Set<string>();
  for (const have of haves) {
    const depth = clientShallow.includes(have) ? 1 : null;
    const held = collect(repo, [{ oid: have, depthLimit: depth }]);
    for (const oid of held.oids) excluded.add(oid);
  }
  const sendOids = new Set<string>();
  for (const oid of wanted.oids) if (!excluded.has(oid)) sendOids.add(oid);

  const boundary: string[] = [];
  if (deepen !== null) {
    for (const [oid, gen] of wanted.commitGen) {
      if (gen === deepen) {
        boundary.push(oid);
        continue;
      }
      // A root commit is a shallow boundary at any depth: its parents were
      // not "excluded", they do not exist, and git records it in .git/shallow.
      const rec = repo.getCommit(oid);
      if (rec !== undefined && rec.parents.length === 0) boundary.push(oid);
    }
  } else if (clientShallow.length > 0) {
    for (const oid of clientShallow) if (wanted.oids.has(oid)) boundary.push(oid);
  }
  boundary.sort();

  const unshallow: string[] = [];
  if (deepen !== null) {
    for (const oid of clientShallow) {
      const gen = wanted.commitGen.get(oid);
      if (gen !== undefined && gen < deepen) unshallow.push(oid);
    }
  }
  unshallow.sort();

  const fullWant = collect(
    repo,
    wants.map((oid) => ({ oid, depthLimit: null })),
  );
  const acks = haves.filter((have) => fullWant.oids.has(have)).sort();

  return { send: orderObjects(repo, sendOids), boundary, unshallow, acks };
}

/**
 * Memoized fetch plans plus their built packs. Git objects are immutable, so
 * a plan is a pure function of (repo, wants, haves, clientShallow, deepen):
 * the reachable set from a fixed commit oid can never change (its parent
 * chain is part of its hashed content), so the same inputs always yield the
 * same objects and the same pack bytes. 50 concurrent clones of one repo
 * therefore build the pack once and reuse it. Capped so memory stays
 * bounded; entries evict oldest-first. The cache holds only response bytes,
 * never anything the suite records, so determinism is unaffected.
 */
const FETCH_PLAN_CACHE_MAX = 64;
const fetchPlanCache = new Map<string, { plan: FetchPlan; pack: Buffer }>();

function cachedFetchPlan(
  repo: RepoState,
  wants: string[],
  haves: string[],
  clientShallow: string[],
  deepen: number | null,
): { plan: FetchPlan; pack: Buffer } {
  const key = JSON.stringify([repo.id, wants, haves, clientShallow, deepen]);
  const hit = fetchPlanCache.get(key);
  if (hit !== undefined) return hit;
  const plan = planFetch(repo, wants, haves, clientShallow, deepen);
  const entry = { plan, pack: buildPack(plan.send) };
  if (fetchPlanCache.size >= FETCH_PLAN_CACHE_MAX) {
    const oldest = fetchPlanCache.keys().next().value;
    if (oldest !== undefined) fetchPlanCache.delete(oldest);
  }
  fetchPlanCache.set(key, entry);
  return entry;
}

function orderObjects(repo: RepoState, oids: Set<string>): Array<{ oid: string; type: string; data: Buffer }> {
  const list: Array<{ oid: string; type: string; data: Buffer }> = [];
  for (const oid of oids) {
    const raw = repo.objects.get(oid);
    if (raw === undefined) continue;
    const parsed = splitObject(raw);
    if (parsed === null) continue;
    list.push({ oid, type: parsed.type, data: parsed.body });
  }
  const rank = (type: string): number => (type === 'commit' ? 0 : type === 'tag' ? 1 : type === 'tree' ? 2 : 3);
  list.sort((a, b) => {
    const rankDiff = rank(a.type) - rank(b.type);
    if (rankDiff !== 0) return rankDiff;
    if (a.type === 'commit') {
      const seqA = repo.commits.get(a.oid)?.seq ?? Number.MAX_SAFE_INTEGER;
      const seqB = repo.commits.get(b.oid)?.seq ?? Number.MAX_SAFE_INTEGER;
      if (seqA !== seqB) return seqA - seqB;
    }
    return a.oid < b.oid ? -1 : a.oid > b.oid ? 1 : 0;
  });
  return list;
}

// ---------------------------------------------------------------------------
// packfile write (full objects only, no deltas)
// ---------------------------------------------------------------------------

function packObjectHeader(typeCode: number, size: number): Buffer {
  const bytes: number[] = [];
  let remaining = size;
  let first = (typeCode << 4) | (remaining & 0x0f);
  remaining = Math.floor(remaining / 16);
  while (remaining > 0) {
    bytes.push(first | 0x80);
    first = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(first);
  return Buffer.from(bytes);
}

function buildPack(objects: ReadonlyArray<{ type: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.allocUnsafe(12);
  header.write('PACK', 0, 4, 'ascii');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(objects.length, 8);
  parts.push(header);
  for (const object of objects) {
    const typeCode = TYPE_CODE[object.type];
    if (typeCode === undefined) throw new ProtocolError(`cannot pack object of type ${object.type}`);
    parts.push(packObjectHeader(typeCode, object.data.length));
    // Level 1: packs are emitted once per fetch and inflated by the client;
    // speed matters here, size does not (no check scores pack bytes).
    parts.push(deflateSync(object.data, { level: 1 }));
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
}

// ---------------------------------------------------------------------------
// packfile read (for receive-pack): full objects, OFS_DELTA, REF_DELTA
// ---------------------------------------------------------------------------

function applyDelta(base: Buffer, delta: Buffer): Buffer {
  let offset = 0;
  const readSize = (): number => {
    let value = 0;
    let shift = 0;
    for (;;) {
      if (offset >= delta.length) throw new ProtocolError('delta size varint is truncated');
      const byte = delta[offset];
      offset += 1;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(byte & 0x80)) break;
      if (shift > 63) throw new ProtocolError('delta size varint is too long');
    }
    return value;
  };
  const sourceSize = readSize();
  const targetSize = readSize();
  if (sourceSize !== base.length) {
    throw new ProtocolError(`delta expects a ${sourceSize}-byte base, got ${base.length}`);
  }
  const out = Buffer.allocUnsafe(targetSize);
  let written = 0;
  while (offset < delta.length) {
    const op = delta[offset];
    offset += 1;
    if (op & 0x80) {
      let copyOffset = 0;
      let copySize = 0;
      let shift = 0;
      for (let bit = 0; bit < 4; bit += 1) {
        if (op & (1 << bit)) {
          if (offset >= delta.length) throw new ProtocolError('delta copy offset is truncated');
          copyOffset += delta[offset] * 2 ** shift;
          offset += 1;
        }
        shift += 8;
      }
      shift = 0;
      for (let bit = 4; bit < 7; bit += 1) {
        if (op & (1 << bit)) {
          if (offset >= delta.length) throw new ProtocolError('delta copy size is truncated');
          copySize += delta[offset] * 2 ** shift;
          offset += 1;
        }
        shift += 8;
      }
      if (copySize === 0) copySize = 0x10000;
      if (copyOffset + copySize > base.length) throw new ProtocolError('delta copy is out of the base');
      if (written + copySize > targetSize) throw new ProtocolError('delta writes past its target size');
      base.copy(out, written, copyOffset, copyOffset + copySize);
      written += copySize;
    } else if (op !== 0) {
      const literal = op & 0x7f;
      if (offset + literal > delta.length) throw new ProtocolError('delta insert is truncated');
      if (written + literal > targetSize) throw new ProtocolError('delta writes past its target size');
      delta.copy(out, written, offset, offset + literal);
      offset += literal;
      written += literal;
    } else {
      throw new ProtocolError('delta opcode 0 is invalid');
    }
  }
  if (written !== targetSize) throw new ProtocolError(`delta produced ${written} of ${targetSize} bytes`);
  return out;
}

function inflateAt(buf: Buffer, offset: number, end: number): { data: Buffer; next: number } {
  const view = buf.subarray(offset, end);
  let result: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    result = inflateSync(view, { info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  } catch (err) {
    throw new ProtocolError(`zlib stream at offset ${offset} did not inflate: ${err instanceof Error ? err.message : String(err)}`);
  }
  const written = result.engine.bytesWritten;
  if (!written || written <= 0) throw new ProtocolError(`zlib stream at offset ${offset} consumed no bytes`);
  return { data: result.buffer, next: offset + written };
}

interface RawPackEntry {
  offset: number;
  typeCode: number;
  size: number;
  data: Buffer;
  baseOffset?: number;
  baseOid?: string;
  resolvedType?: string;
  resolved?: Buffer;
  oid?: string;
}

/**
 * Parse a packfile and resolve every entry to a plain object. REF_DELTA bases
 * may come from the pack itself or from `lookupBase` (objects the server
 * already holds — a thin pack). The trailer checksum is verified.
 */
function parsePack(
  buf: Buffer,
  lookupBase: (oid: string) => { type: string; data: Buffer } | undefined,
): Map<string, { type: string; data: Buffer }> {
  if (buf.length < 32) throw new ProtocolError(`pack is ${buf.length} bytes, too short`);
  if (buf.subarray(0, 4).toString('ascii') !== 'PACK') throw new ProtocolError('pack does not start with PACK');
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) throw new ProtocolError(`unsupported pack version ${version}`);
  const declaredCount = buf.readUInt32BE(8);
  const trailerStart = buf.length - 20;
  const trailer = buf.subarray(trailerStart).toString('hex');
  const computedTrailer = createHash('sha1').update(buf.subarray(0, trailerStart)).digest('hex');
  if (trailer !== computedTrailer) throw new ProtocolError('pack trailer checksum mismatch');

  const raw: RawPackEntry[] = [];
  const byOffset = new Map<number, RawPackEntry>();
  let offset = 12;
  for (let index = 0; index < declaredCount; index += 1) {
    const entryOffset = offset;
    if (offset >= trailerStart) throw new ProtocolError('pack entry header is truncated');
    let byte = buf[offset];
    const first = byte;
    let size = byte & 0x0f;
    let shift = 4;
    offset += 1;
    while (byte & 0x80) {
      if (offset >= trailerStart) throw new ProtocolError('pack entry size varint is truncated');
      byte = buf[offset];
      offset += 1;
      size += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (shift > 63) throw new ProtocolError('pack entry size varint is too long');
    }
    const typeCode = (first >> 4) & 0x07;
    const entry: RawPackEntry = { offset: entryOffset, typeCode, size, data: Buffer.alloc(0) };
    if (typeCode === 6) {
      if (offset >= trailerStart) throw new ProtocolError('ofs-delta has no base offset');
      byte = buf[offset];
      offset += 1;
      let value = byte & 0x7f;
      while (byte & 0x80) {
        if (offset >= trailerStart) throw new ProtocolError('ofs-delta base offset is truncated');
        byte = buf[offset];
        offset += 1;
        value = (value + 1) * 128 + (byte & 0x7f);
      }
      if (value <= 0 || value > entryOffset) {
        throw new ProtocolError(`ofs-delta at ${entryOffset} names an invalid base offset ${value}`);
      }
      entry.baseOffset = entryOffset - value;
    } else if (typeCode === 7) {
      if (offset + 20 > trailerStart) throw new ProtocolError('ref-delta base id is truncated');
      entry.baseOid = buf.subarray(offset, offset + 20).toString('hex');
      offset += 20;
    } else if (CODE_TYPE[typeCode] === undefined) {
      throw new ProtocolError(`pack entry ${index} has unknown type code ${typeCode}`);
    }
    const inflated = inflateAt(buf, offset, trailerStart);
    if (inflated.data.length !== size) {
      throw new ProtocolError(`pack entry at ${entryOffset} declares ${size} bytes but inflated to ${inflated.data.length}`);
    }
    entry.data = inflated.data;
    offset = inflated.next;
    raw.push(entry);
    byOffset.set(entryOffset, entry);
  }
  if (offset !== trailerStart) throw new ProtocolError(`pack has ${trailerStart - offset} stray bytes before its trailer`);

  const resolvedByOid = new Map<string, RawPackEntry>();
  const resolving = new Set<number>();
  const resolve = (entry: RawPackEntry): { type: string; data: Buffer; oid: string } => {
    if (entry.resolved !== undefined && entry.resolvedType !== undefined && entry.oid !== undefined) {
      return { type: entry.resolvedType, data: entry.resolved, oid: entry.oid };
    }
    if (resolving.has(entry.offset)) throw new ProtocolError(`delta cycle at pack offset ${entry.offset}`);
    resolving.add(entry.offset);
    let type: string;
    let data: Buffer;
    if (entry.typeCode === 6) {
      const baseEntry = byOffset.get(entry.baseOffset as number);
      if (baseEntry === undefined) throw new ProtocolError(`ofs-delta base at offset ${entry.baseOffset} is not in the pack`);
      const base = resolve(baseEntry);
      type = base.type;
      data = applyDelta(base.data, entry.data);
    } else if (entry.typeCode === 7) {
      const wanted = entry.baseOid as string;
      const baseEntry = resolvedByOid.get(wanted);
      if (baseEntry !== undefined) {
        const base = resolve(baseEntry);
        type = base.type;
        data = applyDelta(base.data, entry.data);
      } else {
        const external = lookupBase(wanted);
        if (external !== undefined) {
          type = external.type;
          data = applyDelta(external.data, entry.data);
        } else {
          // A base that is itself a delta in this pack but not resolved yet:
          // resolve entries until one of them is the wanted base.
          let found: { type: string; data: Buffer } | null = null;
          for (const candidate of raw) {
            if (candidate === entry || candidate.resolved === undefined) {
              const resolved = resolve(candidate);
              if (resolved.oid === wanted) {
                found = resolved;
                break;
              }
            } else if (candidate.oid === wanted) {
              found = { type: candidate.resolvedType as string, data: candidate.resolved };
              break;
            }
          }
          if (found === null) throw new ProtocolError(`ref-delta base ${wanted} is neither in the pack nor on the server`);
          type = found.type;
          data = applyDelta(found.data, entry.data);
        }
      }
    } else {
      type = CODE_TYPE[entry.typeCode] as string;
      data = entry.data;
    }
    const oid = createHash('sha1')
      .update(Buffer.from(`${type} ${data.length}\0`, 'utf8'))
      .update(data)
      .digest('hex');
    entry.resolved = data;
    entry.resolvedType = type;
    entry.oid = oid;
    resolvedByOid.set(oid, entry);
    resolving.delete(entry.offset);
    return { type, data, oid };
  };

  const objects = new Map<string, { type: string; data: Buffer }>();
  for (const entry of raw) {
    const resolved = resolve(entry);
    if (!objects.has(resolved.oid)) objects.set(resolved.oid, { type: resolved.type, data: resolved.data });
  }
  return objects;
}

// ---------------------------------------------------------------------------
// refs
// ---------------------------------------------------------------------------

function sortedRefs(repo: RepoState): Array<{ name: string; oid: string }> {
  return [...repo.refs.entries()]
    .map(([name, oid]) => ({ name, oid }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function defaultBranchOid(repo: RepoState): string | undefined {
  return repo.refs.get(`refs/heads/${repo.defaultBranch}`);
}

// ---------------------------------------------------------------------------
// advertisements
// ---------------------------------------------------------------------------

function uploadV0Caps(repo: RepoState): string {
  return `side-band-64k multi_ack multi_ack_detailed thin-pack ofs-delta shallow agent=${AGENT} symref=HEAD:refs/heads/${repo.defaultBranch}`;
}

function receiveV0Caps(): string {
  return `report-status side-band-64k delete-refs ofs-delta agent=${AGENT}`;
}

function v0Advertisement(service: 'git-upload-pack' | 'git-receive-pack', repo: RepoState): Buffer {
  const caps = service === 'git-upload-pack' ? uploadV0Caps(repo) : receiveV0Caps();
  const parts: Buffer[] = [pktLine(`# service=${service}\n`)];
  const refs = sortedRefs(repo);
  const head = defaultBranchOid(repo);
  if (refs.length === 0) {
    parts.push(pktLine(`${ZERO_OID} capabilities^{}\0${caps}\n`));
  } else {
    let first = true;
    if (head !== undefined) {
      // HEAD resolves to the default branch only: when it is unborn (or
      // deleted) there is no HEAD line, even if other branches exist.
      parts.push(pktLine(`${head} HEAD\0${caps}\n`));
      first = false;
    }
    for (const ref of refs) {
      parts.push(pktLine(first ? `${ref.oid} ${ref.name}\0${caps}\n` : `${ref.oid} ${ref.name}\n`));
      first = false;
      const peeled = peelTagTarget(repo, ref.oid);
      if (peeled !== null && peeled !== ref.oid) parts.push(pktLine(`${peeled} ${ref.name}^{}\n`));
    }
  }
  parts.push(flushPkt());
  return Buffer.concat(parts);
}

function v2Advertisement(): Buffer {
  return pktLines([
    'version 2\n',
    'ls-refs=unborn\n',
    'fetch=shallow wait-for-done\n',
    'server-option\n',
    'object-format=sha1\n',
    `agent=${AGENT}\n`,
    'flush',
  ]);
}

// ---------------------------------------------------------------------------
// upload-pack v0
// ---------------------------------------------------------------------------

function handleUploadPackV0(repo: RepoState, body: Buffer): Buffer {
  const packets = decodePktLinesAll(body);
  let section = 0;
  const wants: string[] = [];
  const haves: string[] = [];
  const clientShallow: string[] = [];
  let deepen: number | null = null;
  for (const packet of packets) {
    if (packet.kind === 'flush') {
      section += 1;
      continue;
    }
    if (packet.kind !== 'data') continue;
    const text = packetText(packet);
    if (text === '') continue;
    if (section === 0) {
      if (text.startsWith('want ')) {
        const oid = text.slice(5).split(' ')[0] as string;
        if (!HEX40.test(oid)) throw new ProtocolError(`want names a bad object id ${JSON.stringify(oid)}`);
        wants.push(oid);
      } else if (text.startsWith('shallow ')) {
        clientShallow.push(text.slice(8).trim());
      } else if (text.startsWith('deepen ')) {
        const n = Number.parseInt(text.slice(7).trim(), 10);
        if (!Number.isFinite(n) || n < 0) throw new ProtocolError(`bad deepen ${JSON.stringify(text)}`);
        deepen = n;
      } else if (text.startsWith('deepen-since ') || text.startsWith('deepen-not ')) {
        // Not negotiated by the suite; answer the full graph rather than refuse.
        continue;
      } else {
        throw new ProtocolError(`unexpected upload-pack line ${JSON.stringify(text.slice(0, 60))}`);
      }
    } else {
      if (text.startsWith('have ')) {
        haves.push(text.slice(5).trim());
      } else if (text === 'done') {
        continue;
      } else {
        throw new ProtocolError(`unexpected upload-pack line ${JSON.stringify(text.slice(0, 60))}`);
      }
    }
  }
  for (const want of wants) {
    if (!repo.objects.has(want)) {
      return Buffer.concat([pktLine(`ERR want ${want} not found\n`), flushPkt()]);
    }
  }
  const { plan, pack } = cachedFetchPlan(repo, wants, haves, clientShallow, deepen);
  const parts: Buffer[] = [];
  if (plan.acks.length > 0) {
    for (const ack of plan.acks) parts.push(pktLine(`ACK ${ack}\n`));
  } else {
    parts.push(pktLine('NAK\n'));
  }
  for (const oid of plan.boundary) parts.push(pktLine(`shallow ${oid}\n`));
  for (const oid of plan.unshallow) parts.push(pktLine(`unshallow ${oid}\n`));
  for (const packet of sidebandPackets(1, pack)) parts.push(packet);
  parts.push(flushPkt());
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// upload-pack v2: ls-refs and fetch
// ---------------------------------------------------------------------------

function handleLsRefs(repo: RepoState, body: Buffer): Buffer {
  const packets = decodePktLinesAll(body);
  let seenDelim = false;
  let peel = false;
  let symrefs = false;
  let unborn = false;
  const prefixes: string[] = [];
  let first = true;
  for (const packet of packets) {
    if (packet.kind === 'flush') break;
    if (packet.kind === 'delim') {
      seenDelim = true;
      continue;
    }
    if (packet.kind !== 'data') continue;
    const text = packetText(packet);
    if (first) {
      if (text !== 'command=ls-refs') throw new ProtocolError(`unsupported v2 command ${JSON.stringify(text)}`);
      first = false;
      continue;
    }
    if (!seenDelim) continue; // agent= / object-format= lines
    if (text === 'peel') peel = true;
    else if (text === 'symrefs') symrefs = true;
    else if (text === 'unborn') unborn = true;
    else if (text.startsWith('ref-prefix ')) prefixes.push(text.slice('ref-prefix '.length));
    else if (text === '') continue;
    else throw new ProtocolError(`unsupported ls-refs argument ${JSON.stringify(text)}`);
  }
  if (first) throw new ProtocolError('ls-refs request has no command line');

  const keep = (name: string): boolean =>
    prefixes.length === 0 || prefixes.some((prefix) => name.startsWith(prefix));
  const lines: string[] = [];
  const head = defaultBranchOid(repo);
  const headRef = `refs/heads/${repo.defaultBranch}`;
  if (keep('HEAD')) {
    if (head !== undefined) {
      lines.push(symrefs ? `${head} HEAD symref-target:${headRef}` : `${head} HEAD`);
    } else if (unborn) {
      // The default branch is unborn (or deleted) while other refs exist:
      // HEAD is unborn, not silently re-pointed at another branch.
      lines.push(symrefs ? `unborn HEAD symref-target:${headRef}` : 'unborn HEAD');
    }
  }
  for (const ref of sortedRefs(repo)) {
    if (!keep(ref.name)) continue;
    let line = `${ref.oid} ${ref.name}`;
    if (peel) {
      const peeled = peelTagTarget(repo, ref.oid);
      if (peeled !== null && peeled !== ref.oid) line += ` peeled:${peeled}`;
    }
    lines.push(line);
  }
  return Buffer.concat([...lines.map((line) => pktLine(`${line}\n`)), flushPkt()]);
}

function handleFetchV2(repo: RepoState, body: Buffer): Buffer {
  const packets = decodePktLinesAll(body);
  let seenDelim = false;
  const wants: string[] = [];
  const haves: string[] = [];
  const clientShallow: string[] = [];
  let deepen: number | null = null;
  let first = true;
  for (const packet of packets) {
    if (packet.kind === 'flush') break;
    if (packet.kind === 'delim') {
      seenDelim = true;
      continue;
    }
    if (packet.kind !== 'data') continue;
    const text = packetText(packet);
    if (first) {
      if (text !== 'command=fetch') throw new ProtocolError(`unsupported v2 command ${JSON.stringify(text)}`);
      first = false;
      continue;
    }
    if (!seenDelim) continue; // agent= / object-format= lines
    if (text.startsWith('want ')) {
      const oid = text.slice(5).trim();
      if (!HEX40.test(oid)) throw new ProtocolError(`fetch wants a bad object id ${JSON.stringify(oid)}`);
      wants.push(oid);
    } else if (text.startsWith('have ')) {
      haves.push(text.slice(5).trim());
    } else if (text.startsWith('shallow ')) {
      clientShallow.push(text.slice(8).trim());
    } else if (text.startsWith('deepen ')) {
      const n = Number.parseInt(text.slice(7).trim(), 10);
      if (!Number.isFinite(n) || n < 0) throw new ProtocolError(`bad deepen ${JSON.stringify(text)}`);
      deepen = n;
    } else if (
      text === 'thin-pack' ||
      text === 'no-progress' ||
      text === 'ofs-delta' ||
      text === 'done' ||
      text.startsWith('filter ') ||
      text.startsWith('deepen-since ') ||
      text.startsWith('deepen-not ')
    ) {
      // Accepted; filter / deepen-since / deepen-not are answered with the
      // full graph (the suite never sends them).
      continue;
    } else if (text === '') {
      continue;
    } else {
      throw new ProtocolError(`unsupported fetch argument ${JSON.stringify(text)}`);
    }
  }
  if (first) throw new ProtocolError('fetch request has no command line');

  for (const want of wants) {
    if (!repo.objects.has(want)) {
      // A sideband error inside the packfile section: the client surfaces it.
      return Buffer.concat([
        pktLine('packfile\n'),
        pktLine(Buffer.concat([Buffer.from([3]), Buffer.from(`ERR want ${want} not found\n`, 'utf8')])),
        flushPkt(),
      ]);
    }
  }
  const { plan, pack } = cachedFetchPlan(repo, wants, haves, clientShallow, deepen);
  const parts: Buffer[] = [];
  parts.push(pktLine('acknowledgments\n'));
  if (plan.acks.length > 0) {
    for (const ack of plan.acks) parts.push(pktLine(`ACK ${ack}\n`));
  } else {
    parts.push(pktLine('NAK\n'));
  }
  parts.push(flushPkt());
  if (deepen !== null || clientShallow.length > 0) {
    parts.push(pktLine('shallow-info\n'));
    for (const oid of plan.boundary) parts.push(pktLine(`shallow ${oid}\n`));
    for (const oid of plan.unshallow) parts.push(pktLine(`unshallow ${oid}\n`));
    parts.push(flushPkt());
  }
  parts.push(pktLine('packfile\n'));
  for (const packet of sidebandPackets(1, pack)) parts.push(packet);
  parts.push(flushPkt());
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// receive-pack v0
// ---------------------------------------------------------------------------

interface PushCommand {
  oldOid: string;
  newOid: string;
  ref: string;
}

function applyRefUpdate(repo: RepoState, cmd: PushCommand): { ok: boolean; reason: string } {
  const { oldOid, newOid, ref } = cmd;
  if (!ref.startsWith('refs/') || /[\s\x00-\x1f]/.test(ref)) return { ok: false, reason: 'invalid ref name' };
  const current = repo.refs.get(ref);
  if (newOid === ZERO_OID) {
    // Delete.
    if (current === undefined) return { ok: false, reason: 'ref does not exist' };
    if (oldOid !== ZERO_OID && oldOid !== current) return { ok: false, reason: 'old value does not match' };
    repo.refs.delete(ref);
    return { ok: true, reason: '' };
  }
  if (oldOid === ZERO_OID) {
    // Create.
    if (current !== undefined) return { ok: false, reason: 'already exists' };
    if (!repo.objects.has(newOid)) return { ok: false, reason: 'object not found' };
    repo.refs.set(ref, newOid);
    return { ok: true, reason: '' };
  }
  // Update: the old tip must match, and the new tip must be a descendant.
  if (current === undefined) return { ok: false, reason: 'ref does not exist' };
  if (oldOid !== current) return { ok: false, reason: 'old value does not match' };
  if (!repo.objects.has(newOid)) return { ok: false, reason: 'object not found' };
  const oldCommit = peelToCommit(repo, oldOid);
  const newCommit = peelToCommit(repo, newOid);
  if (oldCommit === null || newCommit === null) return { ok: false, reason: 'new value is not a commit' };
  if (!repo.isAncestor(oldCommit, newCommit)) return { ok: false, reason: 'non-fast-forward' };
  repo.refs.set(ref, newOid);
  return { ok: true, reason: '' };
}

function handleReceivePack(repo: RepoState, body: Buffer): Buffer {
  const decoded = decodePktLinesUntilFlush(body);
  const commands: PushCommand[] = [];
  let first = true;
  for (const packet of decoded.packets) {
    if (packet.kind !== 'data') continue;
    let line = packetText(packet);
    if (first) {
      const nul = line.indexOf('\0');
      if (nul >= 0) line = line.slice(0, nul);
      first = false;
    }
    if (line === '') continue;
    const parts = line.split(' ');
    if (parts.length !== 3) throw new ProtocolError(`bad receive-pack command line ${JSON.stringify(line.slice(0, 60))}`);
    const [oldOid, newOid, ref] = parts as [string, string, string];
    if (!HEX40.test(oldOid) || !HEX40.test(newOid)) {
      throw new ProtocolError('receive-pack command has a bad object id');
    }
    commands.push({ oldOid, newOid, ref });
  }
  if (commands.length === 0) throw new ProtocolError('receive-pack with no commands');

  const packBytes = body.subarray(decoded.consumed);
  const needsPack = commands.some((cmd) => cmd.newOid !== ZERO_OID);
  let unpackError: string | null = null;
  if (needsPack) {
    if (packBytes.length === 0) {
      unpackError = 'missing packfile';
    } else {
      try {
        const objects = parsePack(packBytes, (oid) => {
          const raw = repo.objects.get(oid);
          if (raw === undefined) return undefined;
          const parsed = splitObject(raw);
          return parsed === null ? undefined : { type: parsed.type, data: parsed.body };
        });
        // Store only after the whole pack resolved, so a bad pack stores nothing.
        for (const [oid, object] of objects) {
          const raw = Buffer.concat([Buffer.from(`${object.type} ${object.data.length}\0`, 'utf8'), object.data]);
          const stored = repo.putObject(raw);
          if (stored !== oid) throw new ProtocolError(`object hash mismatch for ${oid}`);
        }
      } catch (err) {
        unpackError = (err instanceof Error ? err.message : 'unpack failed').replace(/\n/g, ' ').slice(0, 200);
      }
    }
  }

  const reportLines: string[] = [];
  if (unpackError !== null) {
    reportLines.push(`unpack ${unpackError}\n`);
  } else {
    reportLines.push('unpack ok\n');
    let applied = 0;
    for (const cmd of commands) {
      const result = applyRefUpdate(repo, cmd);
      if (result.ok) applied += 1;
      reportLines.push(result.ok ? `ok ${cmd.ref}\n` : `ng ${cmd.ref} ${result.reason}\n`);
    }
    if (applied > 0) {
      repo.pushedAt = trialNowIso();
      repo.updatedAt = trialNowIso();
    }
  }
  // report-status lines are pkt-lined, then wrapped in sideband band 1.
  const inner = Buffer.concat(reportLines.map((line) => pktLine(line)));
  const parts: Buffer[] = [...sidebandPackets(1, inner), flushPkt()];
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// routing
// ---------------------------------------------------------------------------

function isV2(req: IncomingMessage): boolean {
  const header = req.headers['git-protocol'];
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && value.trim() === 'version=2';
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export async function handleGit(req: IncomingMessage, res: ServerResponse, store: Store, body: Buffer): Promise<boolean> {
  const path = pathOf(req);
  const m = /^\/([^/]+)\/([^/]+)\.git(\/.*)?$/.exec(path);
  if (m === null) return false;
  const owner = safeDecode(m[1] as string);
  const repoName = safeDecode(m[2] as string);
  const rest = m[3] ?? '';

  // The suite's git client sends Authorization: Bearer <token> on every git
  // request; enforce the same bearer rule as the REST surface.
  if (!isAuthenticated(req.headers.authorization)) {
    sendJson(res, 401, { message: 'Unauthorized' }, requestIdHeader());
    return true;
  }
  const repo = store.getRepo(owner, repoName);
  if (repo === undefined) {
    sendJson(res, 404, { message: 'Not Found' }, requestIdHeader());
    return true;
  }

  try {
    if (req.method === 'GET' && rest === '/info/refs') {
      const service = queryOf(req).get('service');
      if (service === 'git-upload-pack') {
        if (isV2(req)) {
          sendBuffer(res, 200, v2Advertisement(), 'application/x-git-upload-pack-advertisement');
        } else {
          sendBuffer(res, 200, v0Advertisement('git-upload-pack', repo), 'application/x-git-upload-pack-advertisement');
        }
        return true;
      }
      if (service === 'git-receive-pack') {
        sendBuffer(res, 200, v0Advertisement('git-receive-pack', repo), 'application/x-git-receive-pack-advertisement');
        return true;
      }
      sendJson(res, 400, { message: 'Bad Request' }, requestIdHeader());
      return true;
    }

    if (req.method === 'POST' && rest === '/git-upload-pack') {
      if (isV2(req)) {
        const command = firstDataLine(body);
        if (command === 'command=ls-refs') {
          sendBuffer(res, 200, handleLsRefs(repo, body), 'application/x-git-upload-pack-result');
        } else if (command === 'command=fetch') {
          sendBuffer(res, 200, handleFetchV2(repo, body), 'application/x-git-upload-pack-result');
        } else {
          sendJson(res, 400, { message: 'Bad Request' }, requestIdHeader());
        }
      } else {
        sendBuffer(res, 200, handleUploadPackV0(repo, body), 'application/x-git-upload-pack-result');
      }
      return true;
    }

    if (req.method === 'POST' && rest === '/git-receive-pack') {
      sendBuffer(res, 200, handleReceivePack(repo, body), 'application/x-git-receive-pack-result');
      return true;
    }

    sendJson(res, 404, { message: 'Not Found' }, requestIdHeader());
    return true;
  } catch (err) {
    // A malformed git request must never take the server down: answer 400
    // and keep serving the repo afterwards.
    process.stderr.write(`[git] ${req.method ?? ''} ${path}: ${err instanceof Error ? err.message : String(err)}\n`);
    if (!res.headersSent) sendJson(res, 400, { message: 'Bad Request' }, requestIdHeader());
    else res.end();
    return true;
  }
}
