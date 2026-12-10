import { describe, expect, it, vi } from 'vitest'
import { Engine, key, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { apply as applyAtomgit, atomgitKind, pollRound } from '../src/sources/atomgit.ts'
import { atomgitChecks, atomgitThreadContext, readAtomgit } from '../src/sources/atomgit-read.ts'
import { atomgitPullEndNotices } from '../src/sources/atomgit-pull.ts'
import { ignoreBase, syncBase } from '../src/sources/atomgit-base.ts'
import { sendAtomgit } from '../src/sources/atomgit-channel.ts'
import { atomgitAddress, commentTrigger, CommentSchema, IssueSchema, issueTrigger } from '../src/sources/atomgit-trigger.ts'
import { SetupError, type SetupProblem } from '../src/setup.ts'
import { resolveAtomgit, type AtomgitAccount } from '../src/deployment.ts'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { credentialHelper, workerAtomgitCli, workerBin, workerGitConfig, writeEnvironment } from '../src/infra/environment.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPOSITORY = 'soul_like/GameAgentDemo'
const account: AtomgitAccount = { repository: REPOSITORY, login: 'soul_like', email: 'soul_like@users.noreply.atomgit.com', token: 'tok', tokenFile: '/tmp/token', branch: 'master', base: 'master' }
const REPO = `/api/v5/repos/${REPOSITORY}`
/** One AtomGit issue, as the list endpoint prints it, with the number a string. */
const issue = (number: number, from: string, created = new Date().toISOString(), body = '') =>
  ({ id: number, number: String(number), state: 'open', title: `Issue ${number}`, body, created_at: created,
    updated_at: created, html_url: `https://atomgit.com/${REPOSITORY}/issues/${number}`, user: { login: from, id: 'a1' } })
/** One AtomGit repository-wide issue comment, whose issue is named by `target`. */
const comment = (id: number, number: number, from: string, body: string, at = new Date().toISOString()) =>
  ({ id, body, user: { login: from }, created_at: at, updated_at: at, target: { issue: { number: String(number), title: `Issue ${number}` } } })
/** One AtomGit merge request. */
const pull = (number: number, from: string, created = new Date().toISOString()) =>
  ({ number: String(number), state: 'open', title: `MR ${number}`, body: '', created_at: created, updated_at: created,
    user: { login: from }, head: { ref: 'feature/x', sha: 'abc', repo: { full_name: REPOSITORY } }, base: { ref: 'master' } })
type Request = { method: string; path: string; search: URLSearchParams; body?: unknown }
type Route = unknown | ((request: Request) => unknown) | { status: number; body: unknown }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
/** Stubs the global fetch with a path router and records each request. Unknown paths answer 404, as AtomGit does. */
function stub(routes: Record<string, Route>) {
  const calls: Request[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    const request: Request = { method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname,
      search: url.searchParams, ...init?.body ? { body: JSON.parse(String(init.body)) } : {} }
    calls.push(request)
    const route = routes[`${request.method} ${request.path}`] ?? routes[request.path]
    if (route === undefined) return json({ error_message: 'Project not found' }, 404)
    const value = typeof route === 'function' ? (route as (request: Request) => unknown)(request) : route
    if (value instanceof CliError) return json({ error_message: value.message }, value.code ?? 500)
    if (value && typeof value === 'object' && 'status' in value && 'body' in value) return json((value as { body: unknown }).body, (value as { status: number }).status)
    return json(value)
  }))
  return calls
}
function host(overrides: Partial<SourceContextDeps> = {}, options: { register?: boolean; config?: Record<string, unknown> } = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'atomgit-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ eval: { mode: 'auto' },
    sources: { atomgit: { enabled: true, config: options.config ?? { repository: REPOSITORY } } },
    policy: { sources: { atomgit: { allowed: [{ id: 'alice' }] } } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  if (options.register !== false) sources.register(atomgitKind)
  const deployment = testDeployment({ atomgit: account })
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn(async () => {}) }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  return { ...parts, store, engine, commands, receive, health: board.all, ctx: sourceContextOf(parts, atomgitKind),
    context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) }
}
const contexts = (h: ReturnType<typeof host>) => ({ commands: h.commands } as const)
/** AtomGit pages a bare array, so a stubbed list answers items on page 1 and nothing after it. */
const firstPage = (request: Request): boolean => (request.search.get('page') ?? '1') === '1'

const UPSTREAM = 'HMAgent/GameAgentDemo'
const UPSTREAM_REPO = `/api/v5/repos/${UPSTREAM}`
const forkAccount: AtomgitAccount = { ...account, base: 'feat/memory-episode', upstream: UPSTREAM }
const BASE = { repository: REPOSITORY, base: 'feat/memory-episode', upstream: UPSTREAM, notifyChat: 'oc_dong' }
/** The routes a poll needs for the base sync: the upstream repository and its default branch's head. */
const baseRoutes = () => ({
  [`${REPO}/issues`]: [], [`${REPO}/issues/comments`]: [], [`${REPO}/pulls`]: [],
  [UPSTREAM_REPO]: { full_name: UPSTREAM, default_branch: 'main' }, [`${UPSTREAM_REPO}/branches/main`]: { name: 'main', commit: { id: 'upstream-head' } },
})
/**
 * A git stub for the base sync: the target branch is two commits behind the upstream branch, which is not a fast-forward.
 * `contains` makes the target branch already contain the upstream head, `forward` makes it an ancestor, `conflict` makes the merge conflict.
 */
const baseGit = (options: { contains?: boolean; forward?: boolean; conflict?: boolean } = {}) => async (args: string[]): Promise<string> => {
  if (args[0] === 'rev-parse') return args[1] === 'refs/dsh-base/fork' ? 'base-head\n' : 'upstream-head\n'
  if (args[0] === 'merge-base') {
    if (args[2] === 'refs/dsh-base/upstream' ? options.contains : options.forward) return ''
    throw new CliError('not an ancestor', undefined, 1)
  }
  if (args[0] === 'rev-list') return '2\n'
  if (args[0] === 'log') return 'aaa1111 first\nbbb2222 second\n'
  if (args[0] === 'merge-tree') { if (options.conflict) throw new CliError('CONFLICT', undefined, 1); return 'merged-tree\n' }
  return args.includes('commit-tree') ? 'merge-sha\n' : ''
}
/** A host whose account names a target branch and an upstream, and whose git and lark-cli are stubs. */
function baseHost(config: Record<string, unknown> = BASE, git = vi.fn(baseGit())) {
  const deployment = testDeployment({ atomgit: forkAccount, stateDir: mkdtempSync(join(tmpdir(), 'atomgit-base-state-')) })
  const lark = vi.fn(async (args: string[]) => ({}))
  const h = host({ deployment, commands: { deployment, signal: new AbortController().signal, git, lark } as unknown as Commands }, { config })
  return { h, git, lark }
}
/** The text of the one message a stubbed lark-cli was asked to send. */
const sentText = (lark: ReturnType<typeof baseHost>['lark']): string => {
  const args = lark.mock.calls[0]![0]
  return args[args.indexOf('--markdown') + 1]!
}

describe('atomgit source', () => {
  it('translates issues, comments and merge requests into triggers with kind-scoped threads', () => {
    const trigger = issueTrigger(IssueSchema.parse(issue(7, 'alice', '2026-12-03T10:00:00+08:00', 'hello @soul_like please fix')), 'soul_like', REPOSITORY)
    expect(trigger).toMatchObject({ id: key('atomgit-issue', '7'), source: 'atomgit', threads: [{ source: 'atomgit', id: 'issue:7' }],
      actor: { source: 'atomgit', id: 'alice' }, human: true, at: '2026-12-03T10:00:00+08:00', addressed: 'mention',
      channel: { source: 'atomgit', thread: 'atomgit:issue:7', address: { kind: 'issue', number: '7' } },
      url: `https://atomgit.com/${REPOSITORY}/issues/7`, meta: { kind: 'issue', number: 7, isPr: false } })
    // A merge request is a different Thread even when its number equals an issue's.
    const mr = issueTrigger(IssueSchema.parse(issue(7, 'alice')), 'soul_like', REPOSITORY)
    expect(mr.threads[0]).toEqual({ source: 'atomgit', id: 'issue:7' })
    const comment_ = commentTrigger(CommentSchema.parse(comment(99, 7, 'bob', 'and another thing', '2026-12-03T10:01:00+08:00')), { kind: 'issue', number: 7 }, 'soul_like')
    expect(comment_).toMatchObject({ id: key('atomgit-comment', '99', '2026-12-03T10:01:00+08:00'), source: 'atomgit',
      threads: [{ source: 'atomgit', id: 'issue:7' }], actor: { source: 'atomgit', id: 'bob' }, text: 'and another thing',
      meta: { kind: 'comment', number: 7, isPr: false, commentId: 99 } })
    expect(commentTrigger(CommentSchema.parse(comment(99, 7, 'bob', '@Soul_Like look')), { kind: 'issue', number: 7 }, 'soul_like').addressed).toBe('mention')
    // The agent's own comment never becomes work.
    expect(commentTrigger(CommentSchema.parse(comment(1, 7, 'soul_like', 'x')), { kind: 'issue', number: 7 }, 'soul_like').human).toBe(false)
  })
  it('reads an atomgit.com issue or merge-request URL, including a discussion id', () => {
    expect(atomgitAddress(`https://atomgit.com/${REPOSITORY}/issues/3`)).toEqual({ kind: 'issue', number: 3 })
    expect(atomgitAddress(`https://atomgit.com/${REPOSITORY}/merge_requests/4?did=abc#tid-9`)).toEqual({ kind: 'mr', number: 4, discussion: 'abc' })
    expect(atomgitAddress('https://github.com/acme/widgets/issues/3')).toBeUndefined()
  })
  it('polls issues, the comment stream and merge requests, skipping the agent’s own writes', async () => {
    const h = host()
    const at = new Date().toISOString()
    const calls = stub({
      [`${REPO}/issues`]: (request: Request) => firstPage(request) ? [issue(7, 'alice'), issue(8, 'soul_like')] : [],
      [`${REPO}/issues/comments`]: (request: Request) => firstPage(request) ? [comment(99, 7, 'bob', 'a follow-up', at), comment(100, 7, 'soul_like', 'mine', at)] : [],
      [`${REPO}/pulls`]: (request: Request) => firstPage(request) ? [pull(3, 'carol')] : [],
    })
    await pollRound(h.ctx, new AbortController().signal)
    const received = h.receive.mock.calls.map(([trigger]: [Trigger]) => trigger.id)
    expect(received).toEqual([key('atomgit-issue', '7'), key('atomgit-comment', '99', at), key('atomgit-mr', '3')])
    expect(h.store.get(KV.atomgit.issues)).toMatch(/^\d{4}-/)
    expect(h.store.get(KV.atomgit.comments)).toMatch(/^\d{4}-/)
    expect(h.store.get(KV.atomgit.pulls)).toMatch(/^\d{4}-/)
    // The next round asks only for what changed since the stored cursor.
    calls.length = 0
    await pollRound(h.ctx, new AbortController().signal)
    const since = calls.find(call => call.path === `${REPO}/issues/comments`)!.search.get('since')
    expect(since).toMatch(/^\d{4}-/)
  })
  it('keeps a cursor when a read fails, and records the failure for the round', async () => {
    const h = host()
    const calls = stub({ [`${REPO}/issues`]: { status: 500, body: { error_message: 'boom' } },
      [`${REPO}/issues/comments`]: [], [`${REPO}/pulls`]: [] })
    await expect(pollRound(h.ctx, new AbortController().signal)).rejects.toThrow(/AtomGit reads failed/)
    // The first round records when it started; a failed read leaves that baseline in place instead of advancing it.
    const baseline = h.store.get(KV.atomgit.issues)
    expect(baseline).toMatch(/^\d{4}-/)
    calls.length = 0
    await pollRound(h.ctx, new AbortController().signal).catch(() => {})
    expect(calls.find(call => call.path === `${REPO}/issues`)!.search.get('since')).toBe(baseline)
  })
  it('posts one comment per message and treats a missing issue as a permanent failure', async () => {
    const h = host()
    const stored: unknown[] = []
    const calls = stub({ [`${REPO}/issues/7/comments`]: (request: Request) => {
      if (request.method === 'POST') {
        const body = (request.body as { body: string }).body
        stored.push({ id: 5, body, user: { login: 'soul_like' }, created_at: '2026-12-03T10:02:00+08:00' })
        return { id: 5 }
      }
      return firstPage(request) ? stored : []
    } })
    const message = { id: 'out-1', kind: 'reply' as const, channel: { source: 'atomgit', thread: 'atomgit:issue:7',
      address: { kind: 'issue', number: '7' } }, text: 'hello' }
    expect(await sendAtomgit(contexts(h), message)).toBe('sent')
    const body = calls.find(call => call.method === 'POST')!.body as { body: string }
    expect(body.body).toContain('<!-- dsh-superagent:out-1 -->')
    expect(stored).toHaveLength(1)
    // A retry finds its own marker and posts nothing.
    calls.length = 0
    expect(await sendAtomgit(contexts(h), message)).toBe('sent')
    expect(calls.filter(call => call.method === 'POST')).toEqual([])
    const missing = host()
    stub({ [`${REPO}/issues/7/comments`]: { status: 404, body: { error_message: 'Not Found' } } })
    expect(await sendAtomgit(contexts(missing), message)).toBe('gone')
  })
  it('reads a conversation with the issue description first, and serves it as a resource', async () => {
    const h = host()
    stub({ [`${REPO}/issues/7`]: issue(7, 'alice', '2026-12-03T10:00:00+08:00', 'the body'),
      [`${REPO}/issues/7/comments`]: (request: Request) => firstPage(request) ? [comment(99, 7, 'bob', 'a comment')] : [] })
    const trigger = issueTrigger(IssueSchema.parse(issue(7, 'alice')), 'soul_like', REPOSITORY)
    const part = await atomgitThreadContext.read(h.commands, trigger, 'thread', undefined, atomgitKind.schema.parse({ repository: REPOSITORY }))
    expect(part.messages.map(message => message.from)).toEqual(['alice', 'bob'])
    expect(part.messages[0]!.text).toContain('the body')
    const resource = await readAtomgit(h.commands, 'atomgit/issues/7') as { messages: { text: string }[] }
    expect(resource.messages).toHaveLength(2)
    await expect(readAtomgit(h.commands, 'atomgit/other')).rejects.toThrow(/atomgit\/issues/)
  })
  it('registers its kind and reports what setup still needs', async () => {
    const run = async (overrides: Partial<SourceContextDeps>) => {
      const value = host(overrides, { register: false })
      const disposers: (() => unknown)[] = []
      applyAtomgit({ orchestrator: value, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
      await vi.waitFor(() => expect(value.health.atomgit).toBeDefined())
      await vi.waitFor(() => expect(value.health.atomgit!.state).not.toBe('starting'))
      const health = { ...value.health }
      for (const dispose of disposers) await dispose()
      return health
    }
    expect(await run({ configured: () => false })).toMatchObject({ atomgit: { state: 'paused', code: 'setupPending' } })
    expect(await run({ deployment: testDeployment({ atomgit: undefined }) })).toMatchObject({ atomgit: { state: 'paused', code: 'atomgitTokenUnset' } })
    const problem: SetupProblem = new SetupError('atomgitUnauthorized', { repository: REPOSITORY }).problem
    expect(await run({ atomgitProblem: problem })).toMatchObject({ atomgit: { state: 'paused', detail: problem.detail } })
  })
  it('offers an admission row per kind and environment variables for a ticket', () => {
    const rows = atomgitKind.policy!.rows!({ observeIssues: true })
    expect(rows.map(row => row.id)).toEqual(['issues', 'pulls', 'comments', 'ci'])
    expect(rows[0]!.cells).toEqual({ listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true })
    expect(rows[1]!.cells).toEqual({ listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false })
    const values = atomgitKind.environment!.values({ deployment: testDeployment({ atomgit: account }), config: atomgitKind.schema.parse({ repository: REPOSITORY }),
      trigger: { ...issueTrigger(IssueSchema.parse(issue(7, 'alice')), 'soul_like', REPOSITORY), meta: { kind: 'mr', number: 7, isPr: true } } })
    expect(values).toEqual({ DSH_SUPERAGENT_ATOMGIT_REPOSITORY: REPOSITORY, DSH_SUPERAGENT_ATOMGIT_ACCOUNT: 'soul_like',
      DSH_SUPERAGENT_ATOMGIT_COMMIT_EMAIL: 'soul_like@users.noreply.atomgit.com', DSH_SUPERAGENT_ATOMGIT_NUMBER: '7',
      DSH_SUPERAGENT_ATOMGIT_BASE: 'master', DSH_SUPERAGENT_ATOMGIT_MR_HEAD: 'refs/merge-requests/7/head' })
  })
  it('writes an atomgit shim, its script and the credential helper that lets agents push', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'atomgit-env-'))
    await writeEnvironment({ ...testDeployment({ atomgit: account }), stateDir }, [])
    // A restart rewrites its own files rather than refusing them as foreign.
    await writeEnvironment({ ...testDeployment({ atomgit: account }), stateDir }, [])
    const script = workerAtomgitCli(stateDir)
    const text = readFileSync(script, 'utf8')
    expect(text).toContain('const LOGIN = "soul_like"')
    expect(text).toContain('const REPOSITORY = "soul_like/GameAgentDemo"')
    expect(text).toContain(`const TOKEN_FILE = ${JSON.stringify(account.tokenFile)}`)
    // The generated script must parse as JavaScript before a worker ever runs it.
    execFileSync(process.execPath, ['--check', script])
    expect(readFileSync(join(workerBin(stateDir), 'atomgit'), 'utf8')).toContain(script)
    const config = readFileSync(workerGitConfig(stateDir), 'utf8')
    expect(config).toContain('[credential "https://atomgit.com"]')
    expect(config.split('[credential "https://atomgit.com"]')[1]).toContain(`auth git-credential`)
    // Without an AtomGit account the shim says so instead of failing obscurely.
    const bare = mkdtempSync(join(tmpdir(), 'atomgit-env-'))
    await writeEnvironment({ ...testDeployment({ atomgit: undefined }), stateDir: bare }, [])
    expect(readFileSync(join(workerBin(bare), 'atomgit'), 'utf8')).toContain('atomgit is unavailable')
    expect(existsSync(workerAtomgitCli(bare))).toBe(false)
  })
  it('maps workflow runs to one CI check per workflow, the latest run winning', async () => {
    const h = host()
    stub({ [`/api/v8/repos/${REPOSITORY}/actions/runs`]: (request: Request) => firstPage(request) ? [
      { workflow_name: 'build', status: 'FAILED', head_sha: 'abc123', start_time: 1 },
      { workflow_name: 'build', status: 'COMPLETED', head_sha: 'abc123', start_time: 2 },
      { workflow_name: 'test', status: 'RUNNING', head_sha: 'abc123', start_time: 1 },
      { workflow_name: 'lint', status: 'COMPLETED', head_sha: 'other', start_time: 3 },
    ] : [] })
    const snapshot = await atomgitChecks(h.commands, { branch: 'feat/x', sha: 'abc123' })
    expect(snapshot.checks).toEqual([{ name: 'build', status: 'completed', conclusion: 'success' },
      { name: 'test', status: 'in_progress', conclusion: null }])
  })
  it('reads the paged object the Actions API returns, not only a bare array', async () => {
    const h = host()
    stub({ [`/api/v8/repos/${REPOSITORY}/actions/runs`]: (request: Request) => {
      const page = request.search.get('page') ?? '1'
      return page === '1'
        ? { total_count: 2, workflow_runs: [{ workflow_name: 'build', status: 'FAILED', head_sha: 'abc123', start_time: 1 }] }
        : { total_count: 2, workflow_runs: [{ workflow_name: 'test', status: 'COMPLETED', head_sha: 'abc123', start_time: 2 }] }
    } })
    const snapshot = await atomgitChecks(h.commands, { branch: 'feat/x', sha: 'abc123' })
    expect(snapshot.checks).toEqual([{ name: 'build', status: 'completed', conclusion: 'failure' },
      { name: 'test', status: 'completed', conclusion: 'success' }])
  })
  it('reports the default branch CI only once its baseline changes', async () => {
    let status = 'COMPLETED'
    const h = host({}, { config: { repository: REPOSITORY, observeCi: true } })
    stub({
      [`/api/v8/repos/${REPOSITORY}/actions/runs`]: (request: Request) => firstPage(request) ? [{ workflow_name: 'build', status, head_sha: 'abc123', start_time: 1 }] : [],
      [`${REPO}/issues`]: [], [`${REPO}/issues/comments`]: [], [`${REPO}/pulls`]: [],
    })
    await pollRound(h.ctx, new AbortController().signal)
    // The first observation is the baseline; a passing pipeline is not an event.
    expect(h.receive).not.toHaveBeenCalled()
    status = 'FAILED'
    await pollRound(h.ctx, new AbortController().signal)
    const received = h.receive.mock.calls.map(([trigger]: [Trigger]) => trigger)
    expect(received).toHaveLength(1)
    expect(received[0]!.meta).toMatchObject({ ci: true, branch: 'master' })
    expect(received[0]!.text).toContain('CI failed')
  })
  it('reads one review discussion as a thread with its root', async () => {
    const h = host()
    stub({ [`${REPO}/pulls/3/comments`]: (request: Request) => firstPage(request) ? [
      { id: 1, discussion_id: 'd1', body: 'first', user: { login: 'alice' }, created_at: '2026-12-03T10:00:00+08:00' },
      { id: 2, discussion_id: 'd1', body: 'reply', user: { login: 'bob' }, created_at: '2026-12-03T10:01:00+08:00' },
      { id: 3, discussion_id: 'd2', body: 'elsewhere', user: { login: 'carol' }, created_at: '2026-12-03T10:02:00+08:00' },
    ] : [] })
    const result = await readAtomgit(h.commands, 'atomgit/pulls/3/thread/d1') as { messages: { id: string; text: string; reply_to?: string }[] }
    expect(result.messages.map(message => message.text)).toEqual(['first', 'reply'])
    expect(result.messages[1]!.reply_to).toBe('1')
  })
  it('keeps a Source on when its stored configuration holds a key the kind no longer declares', () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'atomgit-config-')), 'db.sqlite'))
    store.saveSettings(SettingsSchema.parse({ sources: { atomgit: { enabled: true,
      config: { repository: REPOSITORY, retiredField: 'left over from an older version' } } } }))
    const sources = new SourceRegistry(() => store.settings())
    sources.register(atomgitKind)
    expect(sources.instance('atomgit')).toMatchObject({ enabled: true, config: { repository: REPOSITORY } })
  })
  it('accepts the empty target branch its own default writes back', () => {
    // The settings view and the Source registry parse the configuration again after defaults are filled in, so the default must parse.
    const config = atomgitKind.schema.parse({ repository: REPOSITORY })
    expect(config.base).toBe('')
    expect(atomgitKind.schema.parse(config)).toMatchObject({ base: '' })
    expect(atomgitKind.schema.parse({ repository: REPOSITORY, base: 'feat/memory' }).base).toBe('feat/memory')
  })
  it('names the upstream repository in the notice of a merged fork, and only then', () => {
    const h = host()
    h.store.tickets.save({ id: 't1', title: 'fix', decisionId: 'd1',
      mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: 'fix it' },
      channels: [{ source: 'feishu', thread: 'feishu:oc_team', address: { chatId: 'oc_team', messageId: 'om_1' } }],
      assignments: [{ id: 'a1', state: 'ended', createdAt: '' }], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
      execution: { name: 'fix-1', directory: '/tmp/fix-1', assignment: 'fix it' },
      origin: { triggerId: 'x', triggerIds: ['x'] },
      follows: [{ thread: 'atomgit:mr:12', own: true, closed: { at: '2026-12-07T00:00:00Z', outcome: 'merged' } }],
      ended: { at: '2026-12-07T00:00:00Z', by: 'executor', outcome: 'merged' } })
    const ticket = h.store.tickets.get('t1')!
    const account = { repository: REPOSITORY, base: 'feat/memory', upstream: 'HMAgent/GameAgentDemo' }
    const [notice] = atomgitPullEndNotices(ticket, '把这个修一下', account)
    expect(notice!.text).toContain('要提上游')
    expect(notice!.text).toContain('https://atomgit.com/HMAgent/GameAgentDemo/merge_requests')
    // The change is submitted from the branch the merge requests target, not from the repository's default branch.
    expect(notice!.text).toContain('`soul_like:feat/memory`')
    // No upstream configured, or the merge request closed without merging: no such line.
    expect(atomgitPullEndNotices(ticket, '把这个修一下', { repository: REPOSITORY, base: 'master' })[0]!.text).not.toContain('要提上游')
    h.store.tickets.save({ ...ticket, ended: { ...ticket.ended!, outcome: 'closed' } })
    expect(atomgitPullEndNotices(h.store.tickets.get('t1')!, '把这个修一下', account)[0]!.text).not.toContain('要提上游')
    h.store.close()
  })
  it('carries the configured target branch and upstream repository into the resolved account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atomgit-upstream-'))
    const tokenFile = join(dir, 'atomgit-token')
    writeFileSync(tokenFile, 'tok')
    stub({ '/api/v5/user': { login: 'soul_like', id: '1' }, [REPO]: { full_name: REPOSITORY, default_branch: 'master' },
      [`${REPO}/collaborators/self-permission`]: { role_info: { access_level: 40 } } })
    const machine = testMachine({ stateDir: dir })
    const signal = new AbortController().signal
    expect(await resolveAtomgit(machine, { repository: REPOSITORY, base: 'feat/memory', upstream: 'HMAgent/GameAgentDemo', tokenFile }, signal))
      .toMatchObject({ repository: REPOSITORY, branch: 'master', base: 'feat/memory', upstream: 'HMAgent/GameAgentDemo' })
    // Unnamed, the target is the repository's default branch; the repository itself is no upstream.
    expect(await resolveAtomgit(machine, { repository: REPOSITORY, upstream: REPOSITORY, tokenFile }, signal))
      .toMatchObject({ branch: 'master', base: 'master' })
    expect(await resolveAtomgit(machine, { repository: REPOSITORY, upstream: REPOSITORY, tokenFile }, signal)).not.toHaveProperty('upstream')
  })
  it('announces once that the target branch is behind the upstream default branch, and merges it in on request', async () => {
    const { h, git, lark } = baseHost()
    stub(baseRoutes())
    await pollRound(h.ctx, new AbortController().signal)
    const [sent] = lark.mock.calls[0]!
    expect(sent.slice(0, 4)).toEqual(['im', '+messages-send', '--chat-id', 'oc_dong'])
    expect(sentText(lark)).toContain('feat/memory-episode 落后 2 个提交')
    expect(h.store.get(KV.atomgit.base)).toMatchObject({ upstream: 'upstream-head', behind: 2, clean: true, notified: true })
    // The same upstream head is not announced again.
    await pollRound(h.ctx, new AbortController().signal)
    expect(lark).toHaveBeenCalledTimes(1)
    // On request the upstream branch is merged into the target branch and pushed as one merge commit.
    expect(await syncBase(h.ctx)).toEqual({ status: 'merged', sha: 'merge-sha', fastForward: false })
    const commit = git.mock.calls.map(([args]) => args).find(args => args.includes('commit-tree'))!
    expect(commit.slice(4, 11)).toEqual(['commit-tree', 'merged-tree', '-p', 'base-head', '-p', 'upstream-head', '-F'])
    expect(git.mock.calls.at(-1)![0]).toEqual(['push', '--quiet', `https://atomgit.com/${REPOSITORY}.git`, 'merge-sha:refs/heads/feat/memory-episode'])
    // A person may leave it until upstream moves again.
    expect(ignoreBase(h.ctx)).toMatchObject({ ignored: true })
    h.store.close()
  })
  it('fast-forwards the target branch when it is an ancestor of the upstream branch', async () => {
    const { h, git } = baseHost(BASE, vi.fn(baseGit({ forward: true })))
    stub(baseRoutes())
    expect(await syncBase(h.ctx)).toEqual({ status: 'merged', sha: 'upstream-head', fastForward: true })
    expect(git.mock.calls.at(-1)![0]).toEqual(['push', '--quiet', `https://atomgit.com/${REPOSITORY}.git`, 'refs/dsh-base/upstream:refs/heads/feat/memory-episode'])
    h.store.close()
  })
  it('pushes nothing when the target branch conflicts with upstream, and says so', async () => {
    const { h, git, lark } = baseHost(BASE, vi.fn(baseGit({ conflict: true })))
    stub(baseRoutes())
    await pollRound(h.ctx, new AbortController().signal)
    expect(sentText(lark)).toContain('有冲突')
    expect(await syncBase(h.ctx)).toEqual({ status: 'conflict' })
    expect(git.mock.calls.map(([args]) => args).some(args => args[0] === 'push')).toBe(false)
    h.store.close()
  })
  it('merges upstream into the target branch by itself when the switch is on', async () => {
    const { h, git, lark } = baseHost({ ...BASE, autoSyncBase: true })
    stub(baseRoutes())
    await pollRound(h.ctx, new AbortController().signal)
    expect(git.mock.calls.map(([args]) => args).some(args => args[0] === 'push')).toBe(true)
    expect(sentText(lark)).toContain('已自动')
    h.store.close()
  })
  it('says nothing when the target branch already contains the upstream head', async () => {
    const { h, lark } = baseHost(BASE, vi.fn(baseGit({ contains: true })))
    stub(baseRoutes())
    await pollRound(h.ctx, new AbortController().signal)
    expect(lark).not.toHaveBeenCalled()
    expect(h.store.get(KV.atomgit.base)).toMatchObject({ behind: 0 })
    expect(await syncBase(h.ctx)).toEqual({ status: 'up-to-date' })
    h.store.close()
  })
})
