/** AtomGit (GitCode) source kind definition, repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type Thread } from '../core/index.ts'
import { atomgitOf, atomgitPage } from '../infra/atomgit.ts'
import type { Tally } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { AtomgitSourceSchema, type AtomgitAccount } from '../deployment.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, pollThreads as pollEach } from './poll.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import { atomgitLink, sendAtomgit } from './atomgit-channel.ts'
import { atomgitChecks, atomgitThreadContext } from './atomgit-read.ts'
import { atomgitPullsOf, observeAtomgitPull, readAtomgitPull, type AtomgitPullView } from './atomgit-pull.ts'
import { watchBase } from './atomgit-base.ts'
import { ciCounts, ciFact, ciFailures, ciSummary } from './ci.ts'
import { atomgitThread, branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, IssueSchema, issueTrigger, PullCommentSchema, pullTrigger, PullSchema, SOURCE }
  from './atomgit-trigger.ts'

export { commentTrigger, type AtomgitComment } from './atomgit-trigger.ts'
const AtomgitConfigSchema = AtomgitSourceSchema.extend({
  pollSeconds: z.number().int().min(60).max(3600).default(120),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
  notifyChat: z.string().trim().default(''),
  autoSyncBase: z.boolean().default(false),
}).strict()
export type AtomgitConfig = z.infer<typeof AtomgitConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
/** The admission row a Trigger belongs to; a pull request and an issue are told apart by their kind, not their number. */
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  // CI has no sender, so only the admission cell for a sender off the list who says nothing applies, as on GitHub.
  if (meta.ci === true) return 'ci'
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'mr') return 'pulls'
  return meta.kind === 'comment' ? 'comments' : undefined
}
export const atomgitKind: SourceKind<AtomgitConfig> = {
  kind: SOURCE,
  title: { zh: 'GitCode', en: 'GitCode' },
  description: { zh: '智能体的 AtomGit（GitCode）账号；接收仓库里的 Issue、合并请求和评论，并在原处回复。', en: 'The agent\'s AtomGit (GitCode) account; receives the repository\'s issues, merge requests and comments, and replies where they were written.' },
  schema: AtomgitConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写作 owner/name，例如 soul_like/GameAgentDemo。保存时用下面的令牌读取它，然后重启 dsh-superagent。', en: 'Written owner/name, such as soul_like/GameAgentDemo. Saving reads it with the token below, then restarts dsh-superagent.' } },
    { key: 'base', type: 'text', pattern: '[A-Za-z0-9_.\\/-]+', label: { zh: '合并请求的目标分支', en: 'Merge-request target branch' },
      hint: { zh: '智能体开的合并请求合入这个分支，工单也从它上面开新分支，例如 fork 的 feat/memory；留空用仓库默认分支。这个分支要先存在。', en: 'Merge requests the agent opens target this branch, and tickets branch from it, such as a fork\'s feat/memory; empty uses the repository\'s default branch. The branch must exist first.' } },
    { key: 'upstream', type: 'text', pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', label: { zh: '上游仓库', en: 'Upstream repository' },
      hint: { zh: '写作 owner/name，例如 HMAgent/GameAgentDemo。合并请求合并后，群里的通知会提示到这里提上游；留空则不提示。', en: 'Written owner/name, such as HMAgent/GameAgentDemo. After a merge request merges, the chat notice names it as where to submit the change upstream; empty turns the reminder off.' } },
    { key: 'notifyChat', type: 'text', label: { zh: '目标分支落后时通知的飞书会话', en: 'Feishu chat told when the target branch falls behind' },
      hint: { zh: '上游默认分支前进、目标分支落后时，往这个会话发一条提醒，填会话的 chat id，例如 oc_…。留空不提醒。', en: 'The chat, by chat id such as oc_…, that is told when the target branch falls behind the upstream default branch. Empty sends nothing.' } },
    { key: 'autoSyncBase', type: 'switch', label: { zh: '自动把上游合入目标分支', en: 'Merge upstream into the target branch automatically' },
      hint: { zh: '打开后，上游默认分支前进且能干净合入时，直接合入并推送到目标分支，不再询问；有冲突时只通知。', en: 'When on, a new upstream default branch commit that merges cleanly is merged into the target branch and pushed without asking; a conflict is only announced.' } },
    { key: 'tokenFile', type: 'text', label: { zh: '访问令牌文件', en: 'Token file' },
      hint: { zh: '保存个人访问令牌的文件的绝对路径；留空用 <stateDir>/atomgit-token。令牌不进入设置库，也不进入执行环境。', en: 'Absolute path of the file that holds the personal access token; empty uses <stateDir>/atomgit-token. The token enters neither the settings store nor the execution environment.' } },
    { key: 'account', type: 'fact', label: { zh: '当前账号', en: 'Current account' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' },
      hint: { zh: 'AtomGit 限制每个应用每分钟 400 次请求。', en: 'AtomGit allows 400 requests per minute per application.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新合并请求', en: 'Receive new merge requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新合并请求也会收到，由策略的接收表决定是否成为候选。', en: 'New merge requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收分支和合并请求的 CI', en: 'Receive branch and merge-request CI' },
      hint: { zh: '打开后，默认分支的 CI 失败与恢复、合并请求的 CI 变化会收到，由策略的接收表决定是否成为候选。', en: 'Failures and recovery of the default branch CI, and changes of a merge request\'s CI, are received; the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和合并请求上没有 @ 智能体的评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments on Issues and merge requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
  ],
  // The Source reads the whole repository it is configured with; the switches only widen what may become a candidate.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['atomgit'],
  channel: { send: sendAtomgit, link: atomgitLink },
  threadContext: atomgitThreadContext,
  // `atomgit/issues/12`, `atomgit/pulls/12`, or a merge request's bare `!12`.
  find: query => {
    const named = /atomgit\/(issues|pulls)\/(\d+)/i.exec(query)
    const bare = /(?:^|\s)!(\d+)(?:\s|$)/.exec(query)
    const thread = named ? `${SOURCE}:${atomgitThread(named[1]!.toLowerCase() === 'pulls' ? 'mr' : 'issue', named[2]!)}`
      : bare ? `${SOURCE}:${atomgitThread('mr', bare[1]!)}` : undefined
    return { threads: thread ? [thread] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 AtomGit 账号', en: 'AtomGit accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: 'AtomGit 没有机器人账号类型，只有以 [bot] 结尾的账号被当作机器人；它们的评论至多成为推断的候选。', en: 'AtomGit has no bot account type; only accounts ending in [bot] count as bots, and their comments become inferred candidates at most.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = AtomgitConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新合并请求', en: 'New merge requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        { id: 'ci', label: { zh: '分支 CI', en: 'Branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_ATOMGIT_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name。智能体在这里开的合并请求，分支最后一段是 DSH_SUPERAGENT_NAME 时会关联到工单', en: 'The repository this Source watches, as owner/name. A merge request the agent opens here from a branch whose last path segment is DSH_SUPERAGENT_NAME binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_ATOMGIT_ACCOUNT', description: { zh: '智能体的 AtomGit 账号；令牌以它行事，除合并外的操作都用它', en: 'The agent\'s AtomGit account; the token acts as it, and every operation except merging uses it' } },
      { key: 'DSH_SUPERAGENT_ATOMGIT_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_ATOMGIT_NUMBER', description: { zh: '接下工单的 Issue 或合并请求编号；工单不是从 GitCode 来的时为空', en: 'Number of the Issue or merge request that started the ticket; empty when the ticket did not start on GitCode' } },
      { key: 'DSH_SUPERAGENT_ATOMGIT_MR_HEAD', description: { zh: '接下工单的合并请求的 head 引用 refs/merge-requests/<编号>/head；不是合并请求时为空', en: 'Head ref refs/merge-requests/<number>/head of the merge request that started the ticket; empty when it was not a merge request' } },
      { key: 'DSH_SUPERAGENT_ATOMGIT_BASE', description: { zh: '合并请求的目标分支：工单的分支从它开，合并请求用 --base 合入它。默认是仓库默认分支，部署可以指定例如 fork 的 feat/memory', en: 'The branch merge requests target: a ticket branches from it and opens its merge request with --base against it. The repository\'s default branch unless the deployment names another, such as a fork\'s feat/memory' } },
    ],
    values: ({ deployment, trigger }) => {
      const number = trigger?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return { DSH_SUPERAGENT_ATOMGIT_REPOSITORY: deployment.atomgit?.repository ?? '', DSH_SUPERAGENT_ATOMGIT_ACCOUNT: deployment.atomgit?.login ?? '',
        DSH_SUPERAGENT_ATOMGIT_COMMIT_EMAIL: deployment.atomgit?.email ?? '', DSH_SUPERAGENT_ATOMGIT_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_ATOMGIT_BASE: deployment.atomgit?.base ?? '',
        DSH_SUPERAGENT_ATOMGIT_MR_HEAD: number && trigger?.meta.isPr === true ? `refs/merge-requests/${number}/head` : '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.atomgit
    ? { account: { zh: `当前账号 @${deployment.atomgit.login}`, en: `Current account @${deployment.atomgit.login}` } } : {},
}
export const name = 'dsh-superagent-atomgit'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(atomgitKind), 'atomgit: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, atomgitKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('atomgit', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the account; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('atomgit', health('paused', 'setupPending')); return }
  // A rejected token waits for the operator's fix and a check; it does not retry by itself.
  if (ctx.problem) { ctx.report('atomgit', { state: 'paused', detail: ctx.problem.detail }); return }
  while (!signal.aborted) {
    const config = ctx.config<AtomgitConfig>(SOURCE)
    if (!config) ctx.report('atomgit', health('paused', 'sourceOff'))
    else if (!ctx.deployment.atomgit) ctx.report('atomgit', health('paused', 'atomgitTokenUnset'))
    else {
      try {
        const started = new Date().toISOString()
        await pollRound(ctx, signal)
        failures = 0
        ctx.report('atomgit', { state: 'ready', detail: `Repository polled at ${started}`, at: started })
      } catch (error) {
        failures += 1
        const failed = pollFailure(failures, config.failuresBeforeError, error)
        if (!signal.aborted && failed) ctx.report('atomgit', failed)
      }
    }
    await pause((ctx.config<AtomgitConfig>(SOURCE)?.pollSeconds ?? 120) * 1000, signal)
  }
}
interface Round { started: string; signal?: AbortSignal | undefined; tally: Tally; failures: string[]; read: Set<string> }
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, tally: { skipped: 0 }, failures: [], read: new Set() })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
function account(ctx: SourceContext): AtomgitAccount {
  const resolved = ctx.deployment.atomgit
  if (!resolved) throw new Error('The AtomGit Source has no working token')
  return resolved
}
/**
 * One polling round: the upstream default branch against the target branch, new Issues, new Issue comments, new merge
 * requests, then the subscribed Threads. Each step fails independently so the others still run; a read that fails is
 * retried next round from the same cursor.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const round = newRound(signal)
  const step = async (label: string, run: () => Promise<void>): Promise<void> => {
    if (stopped(ctx, round)) return
    try { await run() } catch (error) { if (!stopped(ctx, round)) round.failures.push(`${label}: ${String(error)}`) }
  }
  await step('base sync', () => watchBase(ctx))
  await step('issues', () => pollIssues(ctx, round))
  await step('comments', () => pollComments(ctx, round))
  await step('merge requests', () => pollPulls(ctx, round))
  await step('ticket merge requests', () => pollTicketPulls(ctx, signal, round))
  // The default branch's CI is polled only when the Policy admits it; its revision survives switching it off.
  if (ctx.config<AtomgitConfig>(SOURCE)?.observeCi) await step('branch CI', () => pollBranchCi(ctx, round))
  else {
    const seen = ctx.state.get(KV.atomgit.branchCi)
    if (seen) ctx.state.set(KV.atomgit.branchCi, { revision: seen.revision })
  }
  await step('threads', () => pollThreads(ctx, signal, round))
  if (round.failures.length) throw new Error(`${round.failures.length} AtomGit reads failed: ${round.failures.slice(0, 3).join('; ')}`)
}
/** Reads Issues updated since the cursor, taking each Issue opened by someone else as one Trigger. */
export async function pollIssues(ctx: SourceContext, round: Round): Promise<void> {
  const { login, repository } = account(ctx)
  const client = atomgitOf(ctx.commands, round.signal)
  const cursor = KV.atomgit.issues
  // The baseline steps back five seconds, as cursorAt does, so an Issue opened just before the first round is still new.
  const since = ctx.state.get(cursor) ?? cursorAt(round.started)
  if (ctx.state.get(cursor) === undefined) ctx.state.set(cursor, since)
  const issues = await client.list(IssueSchema, client.repo('issues'), { state: 'all', sort: 'updated', direction: 'asc', since }, round.tally)
  for (const issue of issues) {
    if (stopped(ctx, round)) throw new Error('The AtomGit Source stopped during the poll')
    if (sameName(issue.user.login, login)) continue
    // An update is delivered by its comment stream; only an Issue opened since the cursor is new work.
    if (Date.parse(issue.created_at) < Date.parse(since)) continue
    await ctx.receive(issueTrigger(issue, login, repository))
    nameThread(ctx, 'issue', issue.number, issue.title, repository)
  }
  ctx.state.set(cursor, cursorAt(round.started))
}
/** Reads the repository-wide issue comment stream since the cursor, which is the only way a comment reaches a ticket. */
export async function pollComments(ctx: SourceContext, round: Round): Promise<void> {
  const { login, repository } = account(ctx)
  const client = atomgitOf(ctx.commands, round.signal)
  const cursor = KV.atomgit.comments
  // The baseline steps back five seconds, as cursorAt does, so an Issue opened just before the first round is still new.
  const since = ctx.state.get(cursor) ?? cursorAt(round.started)
  if (ctx.state.get(cursor) === undefined) ctx.state.set(cursor, since)
  const comments = await client.list(CommentSchema, client.repo('issues/comments'), { since, sort: 'created', direction: 'asc' }, round.tally)
  for (const comment of comments) {
    if (stopped(ctx, round)) throw new Error('The AtomGit Source stopped during the poll')
    if (sameName(comment.user.login, login)) continue
    const number = comment.target?.issue?.number
    if (!number) continue
    const trigger = commentTrigger(comment, { kind: 'issue', number, url: atomgitPage(repository, number) }, login)
    if (trigger.text) await ctx.receive(trigger)
  }
  ctx.state.set(cursor, cursorAt(round.started))
}
/** Reads merge requests updated since the cursor, taking each one opened by someone else as one Trigger. */
export async function pollPulls(ctx: SourceContext, round: Round): Promise<void> {
  const { login, repository } = account(ctx)
  const client = atomgitOf(ctx.commands, round.signal)
  const cursor = KV.atomgit.pulls
  // The baseline steps back five seconds, as cursorAt does, so an Issue opened just before the first round is still new.
  const since = ctx.state.get(cursor) ?? cursorAt(round.started)
  if (ctx.state.get(cursor) === undefined) ctx.state.set(cursor, since)
  const pulls = await client.list(PullSchema, client.repo('pulls'), { state: 'all', sort: 'updated', direction: 'asc', since }, round.tally)
  for (const pull of pulls) {
    if (stopped(ctx, round)) throw new Error('The AtomGit Source stopped during the poll')
    if (sameName(pull.user.login, login)) continue
    if (Date.parse(pull.created_at ?? '') < Date.parse(since)) continue
    await ctx.receive(pullTrigger(pull, login, repository))
    nameThread(ctx, 'mr', pull.number, pull.title, repository)
  }
  ctx.state.set(cursor, cursorAt(round.started))
}
/** Reads the merge requests open tickets follow and reconciles their state, which ends a ticket once one merges or closes. */
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const numbers = [...new Set(ctx.tickets.open().flatMap(ticket => atomgitPullsOf(ticket, true)))]
  for (const number of numbers) {
    if (stopped(ctx, round)) return
    try {
      const pull = await readAtomgitPull(ctx, number, round.signal)
      await observeAtomgitPull(ctx, pull)
      // An open merge request's CI is watched so a red pipeline reaches the ticket that owns it.
      if (pull.state === 'open') await pollChecks(ctx, round, pull)
    } catch (error) { if (!stopped(ctx, round)) round.failures.push("merge request !" + number + ": " + String(error)) }
  }
}
/** Compares one merge request's CI with the last observation, reporting a change once the baseline exists. */
async function pollChecks(ctx: SourceContext, round: Round, pull: AtomgitPullView): Promise<void> {
  const branch = pull.head?.ref ?? ''
  if (!branch) return
  const snapshot = await atomgitChecks(ctx.commands.withSignal(round.signal), { branch, sha: pull.head?.sha }, round.tally)
  // A branch with no workflow run has no CI to report yet, which is not the same as a passing pipeline.
  if (!snapshot.checks.length) return
  const fingerprint = key(JSON.stringify(snapshot.checks))
  const previous = ctx.state.get(KV.atomgit.ci(pull.number))
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(ciTrigger(pull, revision, ciSummary(snapshot, `merge request !${pull.number}`, `atomgit/pulls/${pull.number}/checks`), account(ctx).repository))
  ctx.state.set(KV.atomgit.ci(pull.number), { fingerprint, revision })
  ctx.threads.describe(`atomgit:mr:${pull.number}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
/** Watches the default branch's CI, reporting only a change of its failing set after the first baseline observation. */
async function pollBranchCi(ctx: SourceContext, round: Round): Promise<void> {
  const { branch, repository } = account(ctx)
  const snapshot = await atomgitChecks(ctx.commands.withSignal(round.signal), { branch }, round.tally)
  if (!snapshot.checks.length) return
  const previous = ctx.state.get(KV.atomgit.branchCi)
  const failures = JSON.stringify(ciFailures(snapshot))
  const known = previous?.branch === branch ? previous.fingerprint : undefined
  let revision = previous?.revision ?? 0
  if (known !== undefined && known !== failures) {
    revision += 1
    const url = `https://atomgit.com/${repository}/commit/${snapshot.head}`
    await ctx.receive(branchCiTrigger(branch, snapshot.head, revision,
      ciSummary(snapshot, `branch ${branch}`, `atomgit api /api/v8/repos/${repository}/actions/runs?branch=${encodeURIComponent(branch)}`), url))
    ctx.threads.describe(`atomgit:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: ciFact(ciCounts(snapshot)) } })
  }
  ctx.state.set(KV.atomgit.branchCi, { branch, fingerprint: failures, revision })
}
/**
 * Polls the subscribed Threads this round has not read yet. AtomGit has no repository-wide pull-request comment
 * stream, so a merge request's comments arrive only from here, and an Issue's are read again to catch missed ones.
 */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) } catch (error) {
      if (stopped(ctx, round)) throw error
      round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => round.read.has(thread.ref.id))
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  const { login, repository } = account(ctx)
  const [kind, id] = `${thread.ref.id}`.split(':')
  const number = Number(id)
  if (!number || (kind !== 'issue' && kind !== 'mr')) throw new Error('Subscribed thread is not an AtomGit issue or merge request')
  round.read.add(thread.ref.id)
  const client = atomgitOf(ctx.commands, round.signal)
  const checkpoint = KV.atomgit.cursor(thread.ref.id)
  const since = Date.parse(ctx.state.get(checkpoint) ?? thread.createdAt)
  const fresh = (at: string | null | undefined) => Date.parse(at ?? '') >= since
  if (kind === 'mr') {
    const comments = await client.list(PullCommentSchema, client.repo(`pulls/${number}/comments`), {}, round.tally)
    for (const comment of comments) {
      if (stopped(ctx, round)) throw new Error('The AtomGit Source stopped during the poll')
      if (sameName(comment.user.login, login) || !fresh(comment.updated_at ?? comment.created_at)) continue
      const trigger = commentTrigger(comment, { kind: 'mr', number, discussion: comment.discussion_id ?? undefined,
        author: typeof thread.meta.prAuthor === 'string' ? thread.meta.prAuthor : undefined,
        url: atomgitPage(repository, number, true) }, login)
      if (trigger.text) await ctx.receive(trigger)
    }
  } else {
    const comments = await client.list(CommentSchema, client.repo(`issues/${number}/comments`), { order: 'asc' }, round.tally)
    for (const comment of comments) {
      if (stopped(ctx, round)) throw new Error('The AtomGit Source stopped during the poll')
      if (sameName(comment.user.login, login) || !fresh(comment.updated_at ?? comment.created_at)) continue
      const trigger = commentTrigger(comment, { kind: 'issue', number, url: atomgitPage(repository, number) }, login)
      if (trigger.text) await ctx.receive(trigger)
    }
  }
  ctx.state.set(checkpoint, cursorAt(round.started))
  ctx.threads.patch(thread.key, { pollError: undefined })
}
/** Publishes a Thread's title and page so the panel and the agents name it the way the repository does. */
function nameThread(ctx: SourceContext, kind: 'issue' | 'mr', number: number, title: string, repository: string): void {
  const key = `${SOURCE}:${atomgitThread(kind, number)}`
  const url = atomgitPage(repository, number, kind === 'mr')
  ctx.threads.patch(key, { number, isPr: kind === 'mr', url, title })
  ctx.threads.describe(key, { label: `${kind === 'mr' ? '!' : '#'}${number} ${title}`, url,
    facts: { number: { label: { zh: kind === 'mr' ? '合并请求' : 'Issue', en: kind === 'mr' ? 'Merge request' : 'Issue' }, value: `${kind === 'mr' ? '!' : '#'}${number}` } } })
}
/** Exported for tests: the Thread key of an issue or merge request. */
export const atomgitThreadKey = (kind: 'issue' | 'mr', number: number): string => threadKey({ source: SOURCE, id: atomgitThread(kind, number) })
