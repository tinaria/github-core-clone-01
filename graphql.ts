// GraphQL v4 (/api/graphql) for the forge, written from scratch for this entry.
//
// A small hand-rolled executor for the fixed set of documents the suite sends
// (gh's githubv4 shapes: viewer, repository, issue/pull-request reads, the
// __type feature probes, create/close/merge/addComment mutations, node(id:),
// cursor pagination and batched operations). No GraphQL library, no schema
// language: queries are tokenized and parsed structurally, then resolved
// against the shared Store. Everything deterministic: ids and timestamps come
// from the store (trialNowIso / counters), never the wall clock or randomness.
//
// Wire contract:
//   - POST /api/graphql, JSON {query, variables} (or a JSON array of those,
//     answered with an array of results in the same order);
//   - unauthenticated -> 401 JSON {message}; malformed JSON body -> 400;
//   - unknown field -> HTTP 200 with an errors array naming the field;
//   - every reply is application/json with the request-id header.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, pathOf, parseJsonBody, requestIdHeader } from './app.ts';
import { isAuthenticated, trialNowIso, trialNowEpochSec, nodeId, VIEWER_LOGIN, VIEWER_ID, VIEWER_NAME, VIEWER_EMAIL } from './store.ts';
import type { Store, RepoState, IssueRec, PullRec, IssueCommentRec } from './store.ts';

// ---------------------------------------------------------------- utilities

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** An error in one field: the field answers null and the message is reported. */
class FieldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FieldError';
  }
}

/** A resolved GraphQL object: its __typename plus resolver-private fields. */
interface GqlObj {
  __typename: string;
  [key: string]: unknown;
}

/** Cursor for connection pagination: base64 of "cursor:<issue-or-pr number>". */
function encodeCursor(number: number): string {
  return Buffer.from(`cursor:${number}`, 'utf8').toString('base64');
}

function decodeCursor(cursor: unknown): number | null {
  if (typeof cursor !== 'string' || cursor === '') return null;
  try {
    const text = Buffer.from(cursor, 'base64').toString('utf8');
    const m = /^cursor:(\d+)$/.exec(text);
    if (m === null) return null;
    return Number.parseInt(m[1], 10);
  } catch {
    return null;
  }
}

function pageInfoObj(hasNextPage: boolean, hasPreviousPage: boolean, startCursor: string | null, endCursor: string | null): GqlObj {
  return { __typename: 'PageInfo', __hasNextPage: hasNextPage, __hasPreviousPage: hasPreviousPage, __startCursor: startCursor, __endCursor: endCursor };
}

// ---------------------------------------------------------------- schema
// The introspection table: the types/fields/enums the suite probes, plus the
// input and payload types the mutations use. A type reference is a small
// nested object: {kind, name?, ofType?}.

interface TypeRef {
  kind: string;
  name?: string;
  ofType?: TypeRef;
}

interface FieldDef {
  name: string;
  type: TypeRef;
}

interface TypeDef {
  kind: string;
  fields?: FieldDef[];
  enumValues?: string[];
  inputFields?: FieldDef[];
}

const SCALAR = (name: string): TypeRef => ({ kind: 'SCALAR', name });
const OBJ = (name: string): TypeRef => ({ kind: 'OBJECT', name });
const ENM = (name: string): TypeRef => ({ kind: 'ENUM', name });
const INP = (name: string): TypeRef => ({ kind: 'INPUT_OBJECT', name });
const NN = (t: TypeRef): TypeRef => ({ kind: 'NON_NULL', ofType: t });
const LST = (t: TypeRef): TypeRef => ({ kind: 'LIST', ofType: t });
const STR = SCALAR('String');
const INT = SCALAR('Int');
const ID = SCALAR('ID');
const BOOL = SCALAR('Boolean');

const SCHEMA: Record<string, TypeDef> = {
  Query: {
    kind: 'OBJECT',
    fields: [
      { name: 'viewer', type: OBJ('User') },
      { name: 'repository', type: OBJ('Repository') },
      { name: 'node', type: OBJ('Node') },
      { name: '__type', type: OBJ('__Type') },
      { name: '__schema', type: OBJ('__Schema') },
    ],
  },
  Mutation: {
    kind: 'OBJECT',
    fields: [
      { name: 'createIssue', type: OBJ('CreateIssuePayload') },
      { name: 'closeIssue', type: OBJ('CloseIssuePayload') },
      { name: 'createPullRequest', type: OBJ('CreatePullRequestPayload') },
      { name: 'mergePullRequest', type: OBJ('MergePullRequestPayload') },
      { name: 'addComment', type: OBJ('AddCommentPayload') },
    ],
  },
  Repository: {
    kind: 'OBJECT',
    fields: [
      { name: 'id', type: NN(ID) },
      { name: 'databaseId', type: NN(INT) },
      { name: 'name', type: NN(STR) },
      { name: 'nameWithOwner', type: NN(STR) },
      { name: 'owner', type: OBJ('User') },
      { name: 'defaultBranchRef', type: OBJ('Ref') },
      { name: 'viewerPermission', type: ENM('RepositoryPermission') },
      { name: 'hasIssuesEnabled', type: NN(BOOL) },
      { name: 'description', type: STR },
      { name: 'isPrivate', type: BOOL },
      { name: 'createdAt', type: STR },
      { name: 'updatedAt', type: STR },
      { name: 'issue', type: OBJ('Issue') },
      { name: 'issues', type: OBJ('IssueConnection') },
      { name: 'pullRequests', type: OBJ('PullRequestConnection') },
      { name: 'pullRequest', type: OBJ('PullRequest') },
    ],
  },
  Issue: {
    kind: 'OBJECT',
    fields: [
      { name: 'id', type: NN(ID) },
      { name: 'number', type: NN(INT) },
      { name: 'title', type: NN(STR) },
      { name: 'state', type: NN(ENM('IssueState')) },
      { name: 'body', type: STR },
      { name: 'author', type: OBJ('User') },
      { name: 'createdAt', type: STR },
      { name: 'updatedAt', type: STR },
      { name: 'closedAt', type: STR },
    ],
  },
  IssueConnection: {
    kind: 'OBJECT',
    fields: [
      { name: 'nodes', type: LST(OBJ('Issue')) },
      { name: 'totalCount', type: NN(INT) },
      { name: 'pageInfo', type: NN(OBJ('PageInfo')) },
    ],
  },
  PullRequest: {
    kind: 'OBJECT',
    fields: [
      { name: 'id', type: NN(ID) },
      { name: 'number', type: NN(INT) },
      { name: 'title', type: NN(STR) },
      { name: 'body', type: STR },
      { name: 'state', type: NN(ENM('PullRequestState')) },
      { name: 'merged', type: NN(BOOL) },
      { name: 'mergeable', type: NN(ENM('MergeableState')) },
      { name: 'headRefName', type: NN(STR) },
      { name: 'baseRefName', type: NN(STR) },
      { name: 'files', type: OBJ('PullRequestChangedFileConnection') },
      { name: 'author', type: OBJ('User') },
      { name: 'createdAt', type: STR },
      { name: 'updatedAt', type: STR },
      { name: 'mergedAt', type: STR },
    ],
  },
  PullRequestConnection: {
    kind: 'OBJECT',
    fields: [
      { name: 'nodes', type: LST(OBJ('PullRequest')) },
      { name: 'totalCount', type: NN(INT) },
      { name: 'pageInfo', type: NN(OBJ('PageInfo')) },
    ],
  },
  PullRequestChangedFileConnection: {
    kind: 'OBJECT',
    fields: [
      { name: 'nodes', type: LST(OBJ('PullRequestChangedFile')) },
      { name: 'totalCount', type: NN(INT) },
      { name: 'pageInfo', type: NN(OBJ('PageInfo')) },
    ],
  },
  PullRequestChangedFile: {
    kind: 'OBJECT',
    fields: [
      { name: 'path', type: NN(STR) },
      { name: 'filename', type: STR },
      { name: 'status', type: STR },
      { name: 'additions', type: INT },
      { name: 'deletions', type: INT },
      { name: 'changes', type: INT },
    ],
  },
  PageInfo: {
    kind: 'OBJECT',
    fields: [
      { name: 'hasNextPage', type: NN(BOOL) },
      { name: 'hasPreviousPage', type: NN(BOOL) },
      { name: 'startCursor', type: STR },
      { name: 'endCursor', type: STR },
    ],
  },
  User: {
    kind: 'OBJECT',
    fields: [
      { name: 'login', type: NN(STR) },
      { name: 'id', type: INT },
      { name: 'name', type: STR },
      { name: 'email', type: STR },
    ],
  },
  Ref: {
    kind: 'OBJECT',
    fields: [{ name: 'name', type: NN(STR) }],
  },
  Node: {
    kind: 'INTERFACE',
    fields: [{ name: 'id', type: NN(ID) }],
  },
  IssueComment: {
    kind: 'OBJECT',
    fields: [
      { name: 'id', type: NN(ID) },
      { name: 'body', type: NN(STR) },
      { name: 'author', type: OBJ('User') },
      { name: 'createdAt', type: STR },
      { name: 'updatedAt', type: STR },
    ],
  },
  IssueCommentEdge: {
    kind: 'OBJECT',
    fields: [
      { name: 'node', type: OBJ('IssueComment') },
      { name: 'cursor', type: NN(STR) },
    ],
  },
  CreateIssuePayload: {
    kind: 'OBJECT',
    fields: [
      { name: 'issue', type: OBJ('Issue') },
      { name: 'clientMutationId', type: STR },
    ],
  },
  CloseIssuePayload: {
    kind: 'OBJECT',
    fields: [
      { name: 'issue', type: OBJ('Issue') },
      { name: 'clientMutationId', type: STR },
    ],
  },
  CreatePullRequestPayload: {
    kind: 'OBJECT',
    fields: [
      { name: 'pullRequest', type: OBJ('PullRequest') },
      { name: 'clientMutationId', type: STR },
    ],
  },
  MergePullRequestPayload: {
    kind: 'OBJECT',
    fields: [
      { name: 'pullRequest', type: OBJ('PullRequest') },
      { name: 'clientMutationId', type: STR },
    ],
  },
  AddCommentPayload: {
    kind: 'OBJECT',
    fields: [
      { name: 'commentEdge', type: OBJ('IssueCommentEdge') },
      { name: 'clientMutationId', type: STR },
    ],
  },
  CreateIssueInput: {
    kind: 'INPUT_OBJECT',
    inputFields: [
      { name: 'repositoryId', type: NN(ID) },
      { name: 'title', type: NN(STR) },
      { name: 'body', type: STR },
      { name: 'clientMutationId', type: STR },
    ],
  },
  CloseIssueInput: {
    kind: 'INPUT_OBJECT',
    inputFields: [
      { name: 'issueId', type: NN(ID) },
      { name: 'clientMutationId', type: STR },
    ],
  },
  CreatePullRequestInput: {
    kind: 'INPUT_OBJECT',
    inputFields: [
      { name: 'repositoryId', type: NN(ID) },
      { name: 'baseRefName', type: NN(STR) },
      { name: 'headRefName', type: NN(STR) },
      { name: 'title', type: NN(STR) },
      { name: 'body', type: STR },
      { name: 'draft', type: BOOL },
      { name: 'clientMutationId', type: STR },
    ],
  },
  MergePullRequestInput: {
    kind: 'INPUT_OBJECT',
    inputFields: [
      { name: 'pullRequestId', type: NN(ID) },
      { name: 'mergeMethod', type: ENM('PullRequestMergeMethod') },
      { name: 'clientMutationId', type: STR },
    ],
  },
  AddCommentInput: {
    kind: 'INPUT_OBJECT',
    inputFields: [
      { name: 'subjectId', type: NN(ID) },
      { name: 'body', type: NN(STR) },
      { name: 'clientMutationId', type: STR },
    ],
  },
  IssueOrder: {
    kind: 'INPUT_OBJECT',
    inputFields: [
      { name: 'field', type: NN(ENM('IssueOrderField')) },
      { name: 'direction', type: NN(ENM('OrderDirection')) },
    ],
  },
  IssueState: { kind: 'ENUM', enumValues: ['OPEN', 'CLOSED'] },
  PullRequestState: { kind: 'ENUM', enumValues: ['OPEN', 'CLOSED', 'MERGED'] },
  MergeableState: { kind: 'ENUM', enumValues: ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'] },
  OrderDirection: { kind: 'ENUM', enumValues: ['ASC', 'DESC'] },
  IssueOrderField: { kind: 'ENUM', enumValues: ['CREATED_AT', 'UPDATED_AT', 'COMMENTS'] },
  RepositoryPermission: { kind: 'ENUM', enumValues: ['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE', 'READ'] },
  SearchType: { kind: 'ENUM', enumValues: ['ISSUE', 'REPOSITORY', 'USER', 'DISCUSSION'] },
  PullRequestMergeMethod: { kind: 'ENUM', enumValues: ['MERGE', 'SQUASH', 'REBASE'] },
  String: { kind: 'SCALAR' },
  Int: { kind: 'SCALAR' },
  ID: { kind: 'SCALAR' },
  Boolean: { kind: 'SCALAR' },
  Float: { kind: 'SCALAR' },
  __Schema: {
    kind: 'OBJECT',
    fields: [
      { name: 'types', type: NN(LST(OBJ('__Type'))) },
      { name: 'queryType', type: OBJ('__Type') },
      { name: 'mutationType', type: OBJ('__Type') },
      { name: 'subscriptionType', type: OBJ('__Type') },
      { name: 'directives', type: NN(LST(OBJ('__Directive'))) },
    ],
  },
  __Type: {
    kind: 'OBJECT',
    fields: [
      { name: 'name', type: STR },
      { name: 'kind', type: NN(ENM('__TypeKind')) },
      { name: 'description', type: STR },
      { name: 'fields', type: LST(OBJ('__Field')) },
      { name: 'enumValues', type: LST(OBJ('__EnumValue')) },
      { name: 'inputFields', type: LST(OBJ('__InputValue')) },
      { name: 'interfaces', type: LST(OBJ('__Type')) },
      { name: 'possibleTypes', type: LST(OBJ('__Type')) },
      { name: 'ofType', type: OBJ('__Type') },
    ],
  },
  __Field: {
    kind: 'OBJECT',
    fields: [
      { name: 'name', type: NN(STR) },
      { name: 'description', type: STR },
      { name: 'args', type: NN(LST(OBJ('__InputValue'))) },
      { name: 'type', type: NN(OBJ('__Type')) },
    ],
  },
  __InputValue: {
    kind: 'OBJECT',
    fields: [
      { name: 'name', type: NN(STR) },
      { name: 'description', type: STR },
      { name: 'type', type: NN(OBJ('__Type')) },
      { name: 'defaultValue', type: STR },
    ],
  },
  __EnumValue: {
    kind: 'OBJECT',
    fields: [
      { name: 'name', type: NN(STR) },
      { name: 'description', type: STR },
      { name: 'isDeprecated', type: NN(BOOL) },
      { name: 'deprecationReason', type: STR },
    ],
  },
  __Directive: {
    kind: 'OBJECT',
    fields: [
      { name: 'name', type: NN(STR) },
      { name: 'description', type: STR },
      { name: 'locations', type: NN(LST(STR)) },
      { name: 'args', type: NN(LST(OBJ('__InputValue'))) },
    ],
  },
  __TypeKind: {
    kind: 'ENUM',
    enumValues: ['SCALAR', 'OBJECT', 'INTERFACE', 'UNION', 'ENUM', 'INPUT_OBJECT', 'LIST', 'NON_NULL'],
  },
};

// ---------------------------------------------------------------- tokenizer

interface Token {
  kind: 'name' | 'string' | 'int' | 'float' | 'punct';
  value: string;
}

function tokenize(src: string): Token[] {
  const toks: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',') {
      i += 1;
      continue;
    }
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '"') {
      if (src.startsWith('"""', i)) {
        const end = src.indexOf('"""', i + 3);
        if (end < 0) throw new Error('Syntax Error: unterminated block string');
        toks.push({ kind: 'string', value: src.slice(i + 3, end) });
        i = end + 3;
        continue;
      }
      let j = i + 1;
      let out = '';
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\') {
          const e = src[j + 1] ?? '';
          if (e === 'u') {
            const hex = src.slice(j + 2, j + 6);
            out += String.fromCharCode(Number.parseInt(hex, 16));
            j += 6;
          } else {
            const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
            out += escapes[e] ?? e;
            j += 2;
          }
        } else {
          out += src[j];
          j += 1;
        }
      }
      if (j >= src.length) throw new Error('Syntax Error: unterminated string');
      toks.push({ kind: 'string', value: out });
      i = j + 1;
      continue;
    }
    if (c === '.') {
      if (src.startsWith('...', i)) {
        toks.push({ kind: 'punct', value: '...' });
        i += 3;
        continue;
      }
      throw new Error('Syntax Error: unexpected "."');
    }
    if ('!$():=@[]{}|'.includes(c)) {
      toks.push({ kind: 'punct', value: c });
      i += 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(src[i + 1] ?? ''))) {
      let j = i;
      if (src[j] === '-') j += 1;
      while (j < src.length && /[0-9]/.test(src[j] as string)) j += 1;
      let isFloat = false;
      if (src[j] === '.' && /[0-9]/.test(src[j + 1] ?? '')) {
        isFloat = true;
        j += 1;
        while (j < src.length && /[0-9]/.test(src[j] as string)) j += 1;
      }
      if (src[j] === 'e' || src[j] === 'E') {
        isFloat = true;
        j += 1;
        if (src[j] === '+' || src[j] === '-') j += 1;
        while (j < src.length && /[0-9]/.test(src[j] as string)) j += 1;
      }
      toks.push({ kind: isFloat ? 'float' : 'int', value: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[_A-Za-z]/.test(c)) {
      let j = i;
      while (j < src.length && /[_A-Za-z0-9]/.test(src[j] as string)) j += 1;
      toks.push({ kind: 'name', value: src.slice(i, j) });
      i = j;
      continue;
    }
    throw new Error(`Syntax Error: unexpected character "${c}"`);
  }
  return toks;
}

// ---------------------------------------------------------------- parser

interface ValueNode {
  kind: 'var' | 'string' | 'int' | 'float' | 'boolean' | 'null' | 'enum' | 'list' | 'object';
  name?: string;
  value?: string;
  items?: ValueNode[];
  fields?: Array<{ name: string; value: ValueNode }>;
}

interface FieldNode {
  kind: 'field';
  name: string;
  alias?: string;
  args: Record<string, ValueNode>;
  selections?: SelectionNode[];
}

interface FragmentNode {
  kind: 'fragment';
  typeCondition?: string;
  selections: SelectionNode[];
}

interface SpreadNode {
  kind: 'spread';
  name: string;
}

type SelectionNode = FieldNode | FragmentNode | SpreadNode;

interface OperationNode {
  kind: 'query' | 'mutation' | 'subscription';
  name?: string;
  selections: SelectionNode[];
}

interface DocumentNode {
  operations: OperationNode[];
  fragments: Record<string, SelectionNode[]>;
}

class Parser {
  private readonly toks: Token[];
  private pos = 0;

  constructor(src: string) {
    this.toks = tokenize(src);
  }

  private peek(): Token | undefined {
    return this.toks[this.pos];
  }

  private next(): Token {
    const tok = this.toks[this.pos];
    if (tok === undefined) throw new Error('Syntax Error: unexpected end of document');
    this.pos += 1;
    return tok;
  }

  private atPunct(value: string): boolean {
    const tok = this.peek();
    return tok !== undefined && tok.kind === 'punct' && tok.value === value;
  }

  private eatPunct(value: string): boolean {
    if (!this.atPunct(value)) return false;
    this.pos += 1;
    return true;
  }

  private expectPunct(value: string): void {
    if (!this.eatPunct(value)) throw new Error(`Syntax Error: expected "${value}"`);
  }

  private expectName(what = 'a name'): string {
    const tok = this.next();
    if (tok.kind !== 'name') throw new Error(`Syntax Error: expected ${what}`);
    return tok.value;
  }

  /** Skip @directive (name plus optional arguments) when one follows. */
  private skipDirectives(): void {
    while (this.atPunct('@')) {
      this.next();
      this.expectName('a directive name');
      if (this.atPunct('(')) this.parseArguments();
    }
  }

  parseDocument(): DocumentNode {
    const doc: DocumentNode = { operations: [], fragments: {} };
    while (this.peek() !== undefined) {
      const tok = this.peek() as Token;
      if (tok.kind === 'name' && tok.value === 'fragment') {
        this.next();
        const name = this.expectName('a fragment name');
        const on = this.expectName('the "on" keyword');
        if (on !== 'on') throw new Error('Syntax Error: expected "on" in a fragment definition');
        const typeCondition = this.expectName('a type condition');
        this.skipDirectives();
        doc.fragments[name] = this.parseSelectionSet();
      } else {
        doc.operations.push(this.parseOperation());
      }
    }
    if (doc.operations.length === 0) throw new Error('Syntax Error: the document holds no operation');
    return doc;
  }

  private parseOperation(): OperationNode {
    let kind: OperationNode['kind'] = 'query';
    const tok = this.peek() as Token;
    if (tok.kind === 'name' && (tok.value === 'query' || tok.value === 'mutation' || tok.value === 'subscription')) {
      kind = tok.value as OperationNode['kind'];
      this.next();
    }
    let name: string | undefined;
    const next = this.peek();
    if (next !== undefined && next.kind === 'name') {
      name = this.next().value;
    }
    if (this.atPunct('(')) this.parseVariableDefinitions();
    this.skipDirectives();
    const selections = this.parseSelectionSet();
    return { kind, name, selections };
  }

  private parseVariableDefinitions(): void {
    this.expectPunct('(');
    while (!this.atPunct(')')) {
      this.expectPunct('$');
      this.expectName('a variable name');
      this.expectPunct(':');
      this.parseType();
      if (this.eatPunct('=')) this.parseValue();
    }
    this.expectPunct(')');
  }

  private parseType(): void {
    if (this.eatPunct('[')) {
      this.parseType();
      this.expectPunct(']');
    } else {
      this.expectName('a type name');
    }
    this.eatPunct('!');
  }

  private parseSelectionSet(): SelectionNode[] {
    this.expectPunct('{');
    const sels: SelectionNode[] = [];
    while (!this.atPunct('}')) {
      if (this.peek() === undefined) throw new Error('Syntax Error: unterminated selection set');
      sels.push(this.parseSelection());
    }
    this.expectPunct('}');
    return sels;
  }

  private parseSelection(): SelectionNode {
    if (this.atPunct('...')) {
      this.next();
      const tok = this.peek();
      if (tok !== undefined && tok.kind === 'name' && tok.value === 'on') {
        this.next();
        const typeCondition = this.expectName('a type condition');
        this.skipDirectives();
        return { kind: 'fragment', typeCondition, selections: this.parseSelectionSet() };
      }
      if (tok !== undefined && tok.kind === 'name') {
        const name = this.next().value;
        this.skipDirectives();
        return { kind: 'spread', name };
      }
      this.skipDirectives();
      return { kind: 'fragment', selections: this.parseSelectionSet() };
    }
    const first = this.expectName('a field name');
    let alias: string | undefined;
    let name = first;
    if (this.eatPunct(':')) {
      alias = first;
      name = this.expectName('a field name');
    }
    const args = this.atPunct('(') ? this.parseArguments() : {};
    this.skipDirectives();
    const selections = this.atPunct('{') ? this.parseSelectionSet() : undefined;
    return { kind: 'field', name, alias, args, selections };
  }

  private parseArguments(): Record<string, ValueNode> {
    const args: Record<string, ValueNode> = {};
    this.expectPunct('(');
    while (!this.atPunct(')')) {
      const name = this.expectName('an argument name');
      this.expectPunct(':');
      args[name] = this.parseValue();
    }
    this.expectPunct(')');
    return args;
  }

  private parseValue(): ValueNode {
    const tok = this.next();
    if (tok.kind === 'punct' && tok.value === '$') {
      return { kind: 'var', name: this.expectName('a variable name') };
    }
    if (tok.kind === 'string') return { kind: 'string', value: tok.value };
    if (tok.kind === 'int') return { kind: 'int', value: tok.value };
    if (tok.kind === 'float') return { kind: 'float', value: tok.value };
    if (tok.kind === 'punct' && tok.value === '[') {
      const items: ValueNode[] = [];
      while (!this.atPunct(']')) items.push(this.parseValue());
      this.expectPunct(']');
      return { kind: 'list', items };
    }
    if (tok.kind === 'punct' && tok.value === '{') {
      const fields: Array<{ name: string; value: ValueNode }> = [];
      while (!this.atPunct('}')) {
        const nameTok = this.next();
        if (nameTok.kind !== 'name' && nameTok.kind !== 'string') throw new Error('Syntax Error: expected an object field name');
        this.expectPunct(':');
        fields.push({ name: nameTok.value, value: this.parseValue() });
      }
      this.expectPunct('}');
      return { kind: 'object', fields };
    }
    if (tok.kind === 'name') {
      if (tok.value === 'true' || tok.value === 'false') return { kind: 'boolean', value: tok.value };
      if (tok.value === 'null') return { kind: 'null' };
      return { kind: 'enum', value: tok.value };
    }
    throw new Error(`Syntax Error: unexpected value ${tok.value}`);
  }
}

/** Resolve an argument/value AST node against the operation's variables. */
function resolveValue(node: ValueNode, variables: Record<string, unknown>): unknown {
  switch (node.kind) {
    case 'var':
      return variables[node.name as string];
    case 'string':
      return node.value ?? '';
    case 'int':
      return Number.parseInt(node.value as string, 10);
    case 'float':
      return Number.parseFloat(node.value as string);
    case 'boolean':
      return node.value === 'true';
    case 'null':
      return null;
    case 'enum':
      return node.value ?? '';
    case 'list':
      return (node.items ?? []).map((item) => resolveValue(item, variables));
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const field of node.fields ?? []) out[field.name] = resolveValue(field.value, variables);
      return out;
    }
  }
}

// ---------------------------------------------------------------- executor

interface ExecCtx {
  store: Store;
  errors: Array<{ message: string }>;
}

type Resolver = (obj: GqlObj, args: Record<string, unknown>, ctx: ExecCtx) => unknown;

const RESOLVERS: Record<string, Record<string, Resolver>> = {};

function resolveField(typeName: string, obj: GqlObj, field: FieldNode, variables: Record<string, unknown>, ctx: ExecCtx): unknown {
  const table = RESOLVERS[typeName];
  const fn = table === undefined ? undefined : table[field.name];
  if (fn === undefined) {
    throw new FieldError(`Cannot query field "${field.name}" on type "${typeName}".`);
  }
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(field.args)) args[key] = resolveValue(value, variables);
  return fn(obj, args, ctx);
}

/** Apply a field's sub-selections to its resolved value (objects, lists, null). */
function applySelections(value: unknown, field: FieldNode, variables: Record<string, unknown>, doc: DocumentNode, ctx: ExecCtx): unknown {
  if (value === null || value === undefined) return null;
  if (field.selections === undefined) return value;
  if (Array.isArray(value)) return value.map((entry) => applyOne(entry, field, variables, doc, ctx));
  return applyOne(value, field, variables, doc, ctx);
}

function applyOne(value: unknown, field: FieldNode, variables: Record<string, unknown>, doc: DocumentNode, ctx: ExecCtx): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as GqlObj;
  if (typeof obj.__typename !== 'string') return value;
  return resolveSelectionSet(obj.__typename, obj, field.selections as SelectionNode[], variables, doc, ctx);
}

function resolveSelectionSet(
  typeName: string,
  obj: GqlObj,
  selections: SelectionNode[],
  variables: Record<string, unknown>,
  doc: DocumentNode,
  ctx: ExecCtx,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const sel of selections) {
    if (sel.kind === 'fragment') {
      if (sel.typeCondition === undefined || sel.typeCondition === typeName || sel.typeCondition === obj.__typename) {
        Object.assign(out, resolveSelectionSet(typeName, obj, sel.selections, variables, doc, ctx));
      }
      continue;
    }
    if (sel.kind === 'spread') {
      const frag = doc.fragments[sel.name];
      if (frag === undefined) throw new FieldError(`Unknown fragment "${sel.name}".`);
      Object.assign(out, resolveSelectionSet(typeName, obj, frag, variables, doc, ctx));
      continue;
    }
    const key = sel.alias ?? sel.name;
    if (sel.name === '__typename') {
      out[key] = obj.__typename;
      continue;
    }
    try {
      const raw = resolveField(typeName, obj, sel, variables, ctx);
      out[key] = applySelections(raw, sel, variables, doc, ctx);
    } catch (err) {
      if (err instanceof FieldError) {
        ctx.errors.push({ message: err.message });
        out[key] = null;
        continue;
      }
      throw err;
    }
  }
  return out;
}

// ---------------------------------------------------------------- object builders

function userObj(login: string, id: number): GqlObj {
  return {
    __typename: 'User',
    __login: login,
    __id: id,
    __name: login === VIEWER_LOGIN ? 'ada iversen' : login,
    __email: login === VIEWER_LOGIN ? 'adaiversen@example.invalid' : '',
  };
}

function repoObj(repo: RepoState): GqlObj {
  return { __typename: 'Repository', __repo: repo };
}

function issueObj(repo: RepoState, issue: IssueRec): GqlObj {
  return { __typename: 'Issue', __repo: repo, __issue: issue };
}

function pullObj(repo: RepoState, pull: PullRec): GqlObj {
  return { __typename: 'PullRequest', __repo: repo, __pull: pull };
}

function commentObj(repo: RepoState, issueNumber: number, comment: IssueCommentRec): GqlObj {
  return { __typename: 'IssueComment', __repo: repo, __issueNumber: issueNumber, __comment: comment };
}

function issueState(issue: IssueRec): string {
  return issue.state === 'open' ? 'OPEN' : 'CLOSED';
}

function pullState(pull: PullRec): string {
  if (pull.merged) return 'MERGED';
  return pull.state === 'open' ? 'OPEN' : 'CLOSED';
}

/** Sort issues: orderBy field/direction, ties by number in the same direction. */
function sortIssues(list: IssueRec[], orderBy: unknown): IssueRec[] {
  const order = isRecord(orderBy) ? orderBy : {};
  // No orderBy: creation order (number ASC). An explicit orderBy honors its
  // direction; CREATED_AT ties (all timestamps are the trial now) break by
  // number in the same direction.
  const direction = isRecord(orderBy) ? (order.direction === 'ASC' ? 1 : -1) : 1;
  const field = typeof order.field === 'string' ? order.field : 'CREATED_AT';
  const sorted = [...list];
  sorted.sort((a, b) => {
    let cmp = 0;
    if (field === 'COMMENTS') cmp = a.comments.length - b.comments.length;
    else if (field === 'UPDATED_AT') cmp = a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0;
    else cmp = a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
    if (cmp === 0) cmp = a.number - b.number;
    return cmp * direction;
  });
  return sorted;
}

function sortPulls(list: PullRec[]): PullRec[] {
  return [...list].sort((a, b) => a.number - b.number);
}

/** Slice a sorted list by first/after into a connection object. */
function paginate<T extends { number: number }>(
  typename: string,
  sorted: T[],
  args: Record<string, unknown>,
  toObj: (entry: T) => GqlObj,
): GqlObj {
  let start = 0;
  const cursorNumber = decodeCursor(args.after);
  if (cursorNumber !== null) {
    const idx = sorted.findIndex((entry) => entry.number === cursorNumber);
    if (idx >= 0) start = idx + 1;
  }
  let end = sorted.length;
  if (typeof args.first === 'number' && Number.isFinite(args.first) && args.first >= 0) {
    end = Math.min(sorted.length, start + Math.floor(args.first));
  }
  const page = sorted.slice(start, end);
  const nodes = page.map(toObj);
  const startCursor = page.length > 0 ? encodeCursor(page[0].number) : null;
  const endCursor = page.length > 0 ? encodeCursor(page[page.length - 1].number) : null;
  return {
    __typename: typename,
    __nodes: nodes,
    __totalCount: sorted.length,
    __pageInfo: pageInfoObj(end < sorted.length, start > 0, startCursor, endCursor),
  };
}

function issueConnection(repo: RepoState, args: Record<string, unknown>): GqlObj {
  let list = [...repo.issues.values()];
  if (Array.isArray(args.states) && args.states.length > 0) {
    const wanted = new Set(args.states.map((s) => String(s)));
    list = list.filter((issue) => wanted.has(issueState(issue)));
  }
  const sorted = sortIssues(list, args.orderBy);
  return paginate('IssueConnection', sorted, args, (issue) => issueObj(repo, issue));
}

function pullConnection(repo: RepoState, args: Record<string, unknown>): GqlObj {
  let list = [...repo.pulls.values()];
  if (Array.isArray(args.states) && args.states.length > 0) {
    const wanted = new Set(args.states.map((s) => String(s)));
    list = list.filter((pull) => wanted.has(pullState(pull)));
  }
  return paginate('PullRequestConnection', sortPulls(list), args, (pull) => pullObj(repo, pull));
}

function filesConnection(pull: PullRec, args: Record<string, unknown>): GqlObj {
  const total = pull.files.length;
  let files = pull.files;
  if (typeof args.first === 'number' && Number.isFinite(args.first) && args.first >= 0) {
    files = files.slice(0, Math.floor(args.first));
  }
  const nodes: GqlObj[] = files.map((file) => ({
    __typename: 'PullRequestChangedFile',
    __file: file,
  }));
  return {
    __typename: 'PullRequestChangedFileConnection',
    __nodes: nodes,
    __totalCount: total,
    __pageInfo: pageInfoObj(files.length < total, false, null, null),
  };
}

// ---------------------------------------------------------------- global-id resolution

/** Decode an opaque node id ("01:<Kind><n>" base64) into kind + numeric id. */
function decodeNodeId(id: string): { kind: string; num: number } | null {
  try {
    const text = Buffer.from(id, 'base64').toString('utf8');
    const m = /^01:([A-Za-z]+)(\d+)$/.exec(text);
    if (m === null) return null;
    return { kind: m[1], num: Number.parseInt(m[2], 10) };
  } catch {
    return null;
  }
}

function findRepoByNodeId(store: Store, id: string): RepoState | null {
  for (const repo of store.repos.values()) if (repo.nodeId === id) return repo;
  const decoded = decodeNodeId(id);
  if (decoded !== null && decoded.kind === 'Repository') {
    for (const repo of store.repos.values()) if (repo.id === decoded.num) return repo;
  }
  return null;
}

function findIssueByNodeId(store: Store, id: string): { repo: RepoState; issue: IssueRec } | null {
  for (const repo of store.repos.values()) {
    for (const issue of repo.issues.values()) if (issue.nodeId === id) return { repo, issue };
  }
  const decoded = decodeNodeId(id);
  if (decoded !== null && decoded.kind === 'Issue') {
    for (const repo of store.repos.values()) {
      for (const issue of repo.issues.values()) if (issue.id === decoded.num) return { repo, issue };
    }
  }
  return null;
}

function findPullByNodeId(store: Store, id: string): { repo: RepoState; pull: PullRec } | null {
  for (const repo of store.repos.values()) {
    for (const pull of repo.pulls.values()) if (pull.nodeId === id) return { repo, pull };
  }
  const decoded = decodeNodeId(id);
  if (decoded !== null && decoded.kind === 'PullRequest') {
    for (const repo of store.repos.values()) {
      for (const pull of repo.pulls.values()) if (pull.id === decoded.num) return { repo, pull };
    }
  }
  return null;
}

function findCommentByNodeId(store: Store, id: string): { repo: RepoState; issue: IssueRec; comment: IssueCommentRec } | null {
  for (const repo of store.repos.values()) {
    for (const issue of repo.issues.values()) {
      for (const comment of issue.comments) {
        if (nodeId('IssueComment', comment.id) === id) return { repo, issue, comment };
      }
    }
  }
  return null;
}

function resolveNode(store: Store, id: string): GqlObj | null {
  const repo = findRepoByNodeId(store, id);
  if (repo !== null) return repoObj(repo);
  const issue = findIssueByNodeId(store, id);
  if (issue !== null) return issueObj(issue.repo, issue.issue);
  const pull = findPullByNodeId(store, id);
  if (pull !== null) return pullObj(pull.repo, pull.pull);
  const comment = findCommentByNodeId(store, id);
  if (comment !== null) return commentObj(comment.repo, comment.issue.number, comment.comment);
  return null;
}

// ---------------------------------------------------------------- mutations

function createIssueRecord(store: Store, input: Record<string, unknown>): { repo: RepoState; issue: IssueRec } {
  const repo = findRepoByNodeId(store, String(input.repositoryId ?? ''));
  if (repo === null) throw new FieldError('createIssue: unknown repositoryId.');
  const title = typeof input.title === 'string' ? input.title : '';
  if (title === '') throw new FieldError('createIssue: title is required.');
  const now = trialNowIso();
  const id = store.nextEntityId();
  const issue: IssueRec = {
    id,
    nodeId: nodeId('Issue', id),
    number: repo.nextIssueNumber,
    title,
    body: typeof input.body === 'string' ? input.body : '',
    state: 'open',
    labels: [],
    userLogin: VIEWER_LOGIN,
    userId: VIEWER_ID,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    comments: [],
  };
  repo.nextIssueNumber += 1;
  repo.issues.set(issue.number, issue);
  return { repo, issue };
}

function createPullRecord(store: Store, input: Record<string, unknown>): { repo: RepoState; pull: PullRec } {
  const repo = findRepoByNodeId(store, String(input.repositoryId ?? ''));
  if (repo === null) throw new FieldError('createPullRequest: unknown repositoryId.');
  const headRef = typeof input.headRefName === 'string' ? input.headRefName : '';
  const baseRef = typeof input.baseRefName === 'string' ? input.baseRefName : '';
  const title = typeof input.title === 'string' ? input.title : '';
  if (headRef === '' || baseRef === '') throw new FieldError('createPullRequest: headRefName and baseRefName are required.');
  if (title === '') throw new FieldError('createPullRequest: title is required.');
  const headSha = repo.resolveRef(headRef);
  const baseSha = repo.resolveRef(baseRef);
  if (headSha === undefined || baseSha === undefined) {
    throw new FieldError(`createPullRequest: unknown head or base ref (${headRef} -> ${baseRef}).`);
  }
  for (const existing of repo.pulls.values()) {
    if (existing.headRef === headRef && existing.state === 'open') {
      throw new FieldError(`createPullRequest: a pull request already exists for ${headRef}.`);
    }
  }
  const headRec = repo.getCommit(headSha);
  const baseRec = repo.getCommit(baseSha);
  if (headRec === undefined || baseRec === undefined) {
    throw new FieldError('createPullRequest: head or base commit not found.');
  }
  const now = trialNowIso();
  const id = store.nextEntityId();
  const pull: PullRec = {
    id,
    nodeId: nodeId('PullRequest', id),
    number: repo.nextIssueNumber,
    title,
    body: typeof input.body === 'string' ? input.body : '',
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
    createdAt: now,
    updatedAt: now,
    files: repo.diffTrees(baseRec.tree, headRec.tree),
  };
  repo.nextIssueNumber += 1;
  repo.pulls.set(pull.number, pull);
  return { repo, pull };
}

// ---------------------------------------------------------------- resolvers

RESOLVERS.Query = {
  viewer: () => userObj(VIEWER_LOGIN, VIEWER_ID),
  repository: (_obj, args, ctx) => {
    const repo = ctx.store.getRepo(String(args.owner ?? ''), String(args.name ?? ''));
    return repo === undefined ? null : repoObj(repo);
  },
  node: (_obj, args, ctx) => resolveNode(ctx.store, String(args.id ?? '')),
  __type: (_obj, args) => {
    const name = String(args.name ?? '');
    if (SCHEMA[name] === undefined) return null;
    return { __typename: '__Type', __schemaName: name };
  },
  __schema: () => ({ __typename: '__Schema' }),
};

RESOLVERS.Mutation = {
  createIssue: (_obj, args, ctx) => {
    if (!isRecord(args.input)) throw new FieldError('createIssue: input is required.');
    const { repo, issue } = createIssueRecord(ctx.store, args.input);
    return { __typename: 'CreateIssuePayload', __repo: repo, __issue: issue };
  },
  closeIssue: (_obj, args, ctx) => {
    if (!isRecord(args.input)) throw new FieldError('closeIssue: input is required.');
    const found = findIssueByNodeId(ctx.store, String(args.input.issueId ?? ''));
    if (found === null) throw new FieldError('closeIssue: unknown issueId.');
    const now = trialNowIso();
    found.issue.state = 'closed';
    found.issue.closedAt = now;
    found.issue.updatedAt = now;
    return { __typename: 'CloseIssuePayload', __repo: found.repo, __issue: found.issue };
  },
  createPullRequest: (_obj, args, ctx) => {
    if (!isRecord(args.input)) throw new FieldError('createPullRequest: input is required.');
    const { repo, pull } = createPullRecord(ctx.store, args.input);
    return { __typename: 'CreatePullRequestPayload', __repo: repo, __pull: pull };
  },
  mergePullRequest: (_obj, args, ctx) => {
    if (!isRecord(args.input)) throw new FieldError('mergePullRequest: input is required.');
    const found = findPullByNodeId(ctx.store, String(args.input.pullRequestId ?? ''));
    if (found === null) throw new FieldError('mergePullRequest: unknown pullRequestId.');
    const method = typeof args.input.mergeMethod === 'string' ? args.input.mergeMethod : 'MERGE';
    if (method !== 'MERGE' && method !== 'SQUASH' && method !== 'REBASE') {
      throw new FieldError(`mergePullRequest: unknown mergeMethod ${method}.`);
    }
    if (found.pull.merged) throw new FieldError('mergePullRequest: the pull request is already merged.');
    const now = trialNowIso();
    // Real squash merge, like REST: the squash commit (tree = head tip, parent =
    // base tip) lands on the base branch, so the default branch advances.
    const headRec = found.repo.getCommit(found.pull.headSha);
    const baseRec = found.repo.getCommit(found.pull.baseSha);
    if (headRec === undefined || baseRec === undefined) throw new FieldError('mergePullRequest: head or base commit is missing.');
    if (found.repo.mergeConflicts(found.pull.headSha, found.pull.baseSha)) {
      throw new FieldError('mergePullRequest: the pull request is conflicted.');
    }
    const squashSha = found.repo.createCommit({
      tree: headRec.tree,
      parents: [found.pull.baseSha],
      message: `${found.pull.title} (#${found.pull.number})\n`,
      authorName: VIEWER_NAME,
      authorEmail: VIEWER_EMAIL,
      authorDate: trialNowEpochSec(),
    });
    found.repo.refs.set(`refs/heads/${found.pull.baseRef}`, squashSha);
    found.repo.updatedAt = now;
    found.repo.pushedAt = now;
    found.pull.merged = true;
    found.pull.state = 'closed';
    found.pull.mergedAt = now;
    found.pull.updatedAt = now;
    found.pull.mergeCommitSha = squashSha;
    return { __typename: 'MergePullRequestPayload', __repo: found.repo, __pull: found.pull };
  },
  addComment: (_obj, args, ctx) => {
    if (!isRecord(args.input)) throw new FieldError('addComment: input is required.');
    const found = findIssueByNodeId(ctx.store, String(args.input.subjectId ?? ''));
    if (found === null) throw new FieldError('addComment: unknown subjectId.');
    const body = typeof args.input.body === 'string' ? args.input.body : '';
    if (body === '') throw new FieldError('addComment: body is required.');
    const now = trialNowIso();
    const comment: IssueCommentRec = {
      id: found.repo.nextCommentId,
      body,
      userLogin: VIEWER_LOGIN,
      userId: VIEWER_ID,
      createdAt: now,
      updatedAt: now,
    };
    found.repo.nextCommentId += 1;
    found.issue.comments.push(comment);
    found.issue.updatedAt = now;
    return { __typename: 'AddCommentPayload', __repo: found.repo, __issue: found.issue, __comment: comment };
  },
};

RESOLVERS.Repository = {
  id: (obj) => (obj.__repo as RepoState).nodeId,
  databaseId: (obj) => (obj.__repo as RepoState).id,
  name: (obj) => (obj.__repo as RepoState).name,
  nameWithOwner: (obj) => (obj.__repo as RepoState).fullName,
  owner: (obj) => {
    const repo = obj.__repo as RepoState;
    return userObj(repo.ownerLogin, repo.ownerLogin === VIEWER_LOGIN ? VIEWER_ID : 0);
  },
  defaultBranchRef: (obj) => ({ __typename: 'Ref', __name: (obj.__repo as RepoState).defaultBranch }),
  viewerPermission: () => 'ADMIN',
  hasIssuesEnabled: () => true,
  description: (obj) => (obj.__repo as RepoState).description,
  isPrivate: (obj) => (obj.__repo as RepoState).isPrivate,
  createdAt: (obj) => (obj.__repo as RepoState).createdAt,
  updatedAt: (obj) => (obj.__repo as RepoState).updatedAt,
  issue: (obj, args) => {
    const repo = obj.__repo as RepoState;
    const issue = repo.issues.get(Number(args.number));
    return issue === undefined ? null : issueObj(repo, issue);
  },
  issues: (obj, args) => issueConnection(obj.__repo as RepoState, args),
  pullRequests: (obj, args) => pullConnection(obj.__repo as RepoState, args),
  pullRequest: (obj, args) => {
    const repo = obj.__repo as RepoState;
    const pull = repo.pulls.get(Number(args.number));
    return pull === undefined ? null : pullObj(repo, pull);
  },
};

RESOLVERS.Issue = {
  id: (obj) => (obj.__issue as IssueRec).nodeId,
  number: (obj) => (obj.__issue as IssueRec).number,
  title: (obj) => (obj.__issue as IssueRec).title,
  state: (obj) => issueState(obj.__issue as IssueRec),
  body: (obj) => (obj.__issue as IssueRec).body,
  author: (obj) => {
    const issue = obj.__issue as IssueRec;
    return userObj(issue.userLogin, issue.userId);
  },
  createdAt: (obj) => (obj.__issue as IssueRec).createdAt,
  updatedAt: (obj) => (obj.__issue as IssueRec).updatedAt,
  closedAt: (obj) => (obj.__issue as IssueRec).closedAt,
};

RESOLVERS.PullRequest = {
  id: (obj) => (obj.__pull as PullRec).nodeId,
  number: (obj) => (obj.__pull as PullRec).number,
  title: (obj) => (obj.__pull as PullRec).title,
  body: (obj) => (obj.__pull as PullRec).body,
  state: (obj) => pullState(obj.__pull as PullRec),
  merged: (obj) => (obj.__pull as PullRec).merged,
  mergeable: (obj) => ((obj.__pull as PullRec).mergeable ? 'MERGEABLE' : 'CONFLICTING'),
  headRefName: (obj) => (obj.__pull as PullRec).headRef,
  baseRefName: (obj) => (obj.__pull as PullRec).baseRef,
  files: (obj, args) => filesConnection(obj.__pull as PullRec, args),
  author: (obj) => {
    const pull = obj.__pull as PullRec;
    return userObj(pull.userLogin, pull.userId);
  },
  createdAt: (obj) => (obj.__pull as PullRec).createdAt,
  updatedAt: (obj) => (obj.__pull as PullRec).updatedAt,
  mergedAt: (obj) => (obj.__pull as PullRec).mergedAt,
};

RESOLVERS.IssueConnection = {
  nodes: (obj) => obj.__nodes as unknown[],
  totalCount: (obj) => obj.__totalCount as number,
  pageInfo: (obj) => obj.__pageInfo as GqlObj,
};

RESOLVERS.PullRequestConnection = {
  nodes: (obj) => obj.__nodes as unknown[],
  totalCount: (obj) => obj.__totalCount as number,
  pageInfo: (obj) => obj.__pageInfo as GqlObj,
};

RESOLVERS.PullRequestChangedFileConnection = {
  nodes: (obj) => obj.__nodes as unknown[],
  totalCount: (obj) => obj.__totalCount as number,
  pageInfo: (obj) => obj.__pageInfo as GqlObj,
};

RESOLVERS.PullRequestChangedFile = {
  path: (obj) => (obj.__file as PullRec['files'][number]).filename,
  filename: (obj) => (obj.__file as PullRec['files'][number]).filename,
  status: (obj) => (obj.__file as PullRec['files'][number]).status,
  additions: (obj) => (obj.__file as PullRec['files'][number]).additions,
  deletions: (obj) => (obj.__file as PullRec['files'][number]).deletions,
  changes: (obj) => (obj.__file as PullRec['files'][number]).changes,
};

RESOLVERS.PageInfo = {
  hasNextPage: (obj) => obj.__hasNextPage as boolean,
  hasPreviousPage: (obj) => obj.__hasPreviousPage as boolean,
  startCursor: (obj) => obj.__startCursor as string | null,
  endCursor: (obj) => obj.__endCursor as string | null,
};

RESOLVERS.User = {
  login: (obj) => obj.__login as string,
  id: (obj) => obj.__id as number,
  name: (obj) => obj.__name as string,
  email: (obj) => obj.__email as string,
};

RESOLVERS.Ref = {
  name: (obj) => obj.__name as string,
};

RESOLVERS.IssueComment = {
  id: (obj) => nodeId('IssueComment', (obj.__comment as IssueCommentRec).id),
  body: (obj) => (obj.__comment as IssueCommentRec).body,
  author: (obj) => {
    const comment = obj.__comment as IssueCommentRec;
    return userObj(comment.userLogin, comment.userId);
  },
  createdAt: (obj) => (obj.__comment as IssueCommentRec).createdAt,
  updatedAt: (obj) => (obj.__comment as IssueCommentRec).updatedAt,
};

RESOLVERS.IssueCommentEdge = {
  node: (obj) => commentObj(obj.__repo as RepoState, (obj.__issue as IssueRec).number, obj.__comment as IssueCommentRec),
  cursor: (obj) => encodeCursor((obj.__comment as IssueCommentRec).id),
};

RESOLVERS.CreateIssuePayload = {
  issue: (obj) => issueObj(obj.__repo as RepoState, obj.__issue as IssueRec),
  clientMutationId: () => null,
};

RESOLVERS.CloseIssuePayload = {
  issue: (obj) => issueObj(obj.__repo as RepoState, obj.__issue as IssueRec),
  clientMutationId: () => null,
};

RESOLVERS.CreatePullRequestPayload = {
  pullRequest: (obj) => pullObj(obj.__repo as RepoState, obj.__pull as PullRec),
  clientMutationId: () => null,
};

RESOLVERS.MergePullRequestPayload = {
  pullRequest: (obj) => pullObj(obj.__repo as RepoState, obj.__pull as PullRec),
  clientMutationId: () => null,
};

RESOLVERS.AddCommentPayload = {
  commentEdge: (obj) => ({
    __typename: 'IssueCommentEdge',
    __repo: obj.__repo as RepoState,
    __issue: obj.__issue as IssueRec,
    __comment: obj.__comment as IssueCommentRec,
  }),
  clientMutationId: () => null,
};

// ---------------------------------------------------------------- introspection resolvers

/** The effective (named) type behind a __Type object, unwrapping NON_NULL/LIST. */
function typeRefName(ref: TypeRef | undefined): string | null {
  let cur = ref;
  while (cur !== undefined) {
    if (cur.name !== undefined) return cur.name;
    cur = cur.ofType;
  }
  return null;
}

function typeRefObj(ref: TypeRef): GqlObj {
  return { __typename: '__Type', __ref: ref };
}

function fieldObj(def: FieldDef): GqlObj {
  return { __typename: '__Field', __name: def.name, __typeRef: def.type };
}

function enumValueObj(name: string): GqlObj {
  return { __typename: '__EnumValue', __name: name };
}

function inputValueObj(def: FieldDef): GqlObj {
  return { __typename: '__InputValue', __name: def.name, __typeRef: def.type };
}

RESOLVERS.__Schema = {
  types: () => Object.keys(SCHEMA).map((name) => ({ __typename: '__Type', __schemaName: name })),
  queryType: () => ({ __typename: '__Type', __schemaName: 'Query' }),
  mutationType: () => ({ __typename: '__Type', __schemaName: 'Mutation' }),
  subscriptionType: () => null,
  directives: () => [],
};

RESOLVERS.__Type = {
  name: (obj) => {
    if (obj.__ref !== undefined) return typeRefName(obj.__ref as TypeRef);
    return (obj.__schemaName as string | undefined) ?? null;
  },
  kind: (obj) => {
    if (obj.__ref !== undefined) return (obj.__ref as TypeRef).kind;
    const def = SCHEMA[obj.__schemaName as string];
    return def === undefined ? 'OBJECT' : def.kind;
  },
  description: () => null,
  fields: (obj) => {
    const name = obj.__ref !== undefined ? typeRefName(obj.__ref as TypeRef) : (obj.__schemaName as string | undefined);
    if (name === null || name === undefined) return null;
    const def = SCHEMA[name];
    if (def === undefined || def.fields === undefined) return null;
    return def.fields.map(fieldObj);
  },
  enumValues: (obj) => {
    const name = obj.__ref !== undefined ? typeRefName(obj.__ref as TypeRef) : (obj.__schemaName as string | undefined);
    if (name === null || name === undefined) return null;
    const def = SCHEMA[name];
    if (def === undefined || def.enumValues === undefined) return null;
    return def.enumValues.map(enumValueObj);
  },
  inputFields: (obj) => {
    const name = obj.__ref !== undefined ? typeRefName(obj.__ref as TypeRef) : (obj.__schemaName as string | undefined);
    if (name === null || name === undefined) return null;
    const def = SCHEMA[name];
    if (def === undefined || def.inputFields === undefined) return null;
    return def.inputFields.map(inputValueObj);
  },
  interfaces: () => [],
  possibleTypes: () => [],
  ofType: (obj) => {
    if (obj.__ref === undefined) return null;
    const ofType = (obj.__ref as TypeRef).ofType;
    return ofType === undefined ? null : typeRefObj(ofType);
  },
};

RESOLVERS.__Field = {
  name: (obj) => obj.__name as string,
  description: () => null,
  args: () => [],
  type: (obj) => typeRefObj(obj.__typeRef as TypeRef),
};

RESOLVERS.__InputValue = {
  name: (obj) => obj.__name as string,
  description: () => null,
  type: (obj) => typeRefObj(obj.__typeRef as TypeRef),
  defaultValue: () => null,
};

RESOLVERS.__EnumValue = {
  name: (obj) => obj.__name as string,
  description: () => null,
  isDeprecated: () => false,
  deprecationReason: () => null,
};

RESOLVERS.__Directive = {
  name: (obj) => obj.__name as string,
  description: () => null,
  locations: () => [],
  args: () => [],
};

// ---------------------------------------------------------------- operation execution

function selectOperation(doc: DocumentNode, operationName: unknown): OperationNode {
  if (typeof operationName === 'string' && operationName !== '') {
    const found = doc.operations.find((op) => op.name === operationName);
    if (found === undefined) throw new Error(`Unknown operation named "${operationName}".`);
    return found;
  }
  if (doc.operations.length === 1) return doc.operations[0] as OperationNode;
  throw new Error('Must provide operation name if query contains multiple operations.');
}

function executeOperation(store: Store, entry: unknown): Record<string, unknown> {
  try {
    if (!isRecord(entry)) return { data: null, errors: [{ message: 'A batched operation must be a JSON object.' }] };
    const query = entry.query;
    if (typeof query !== 'string' || query.trim() === '') {
      return { data: null, errors: [{ message: 'No query provided.' }] };
    }
    const variables = isRecord(entry.variables) ? (entry.variables as Record<string, unknown>) : {};
    const doc = new Parser(query).parseDocument();
    const op = selectOperation(doc, entry.operationName);
    if (op.kind === 'subscription') throw new Error('Subscriptions are not supported.');
    const rootType = op.kind === 'mutation' ? 'Mutation' : 'Query';
    const ctx: ExecCtx = { store, errors: [] };
    const data = resolveSelectionSet(rootType, { __typename: rootType }, op.selections, variables, doc, ctx);
    const out: Record<string, unknown> = { data };
    if (ctx.errors.length > 0) out.errors = ctx.errors;
    return out;
  } catch (err) {
    return { data: null, errors: [{ message: err instanceof Error ? err.message : String(err) }] };
  }
}

// ---------------------------------------------------------------- HTTP entry point

export async function handleGraphql(req: IncomingMessage, res: ServerResponse, store: Store, body: Buffer): Promise<boolean> {
  const path = pathOf(req);
  if (path !== '/api/graphql' && !path.startsWith('/api/graphql/')) return false;
  if ((req.method ?? 'POST') !== 'POST') {
    sendJson(res, 405, { message: 'Method Not Allowed' }, requestIdHeader());
    return true;
  }
  if (!isAuthenticated(req.headers.authorization)) {
    sendJson(res, 401, { message: 'Requires authentication' }, requestIdHeader());
    return true;
  }
  const parsed = parseJsonBody(body);
  if (!parsed.ok) {
    sendJson(res, 400, { message: 'Bad Request' }, requestIdHeader());
    return true;
  }
  if (Array.isArray(parsed.value)) {
    const results = parsed.value.map((entry) => executeOperation(store, entry));
    sendJson(res, 200, results, requestIdHeader());
    return true;
  }
  if (!isRecord(parsed.value)) {
    sendJson(res, 400, { message: 'Bad Request' }, requestIdHeader());
    return true;
  }
  sendJson(res, 200, executeOperation(store, parsed.value), requestIdHeader());
  return true;
}
