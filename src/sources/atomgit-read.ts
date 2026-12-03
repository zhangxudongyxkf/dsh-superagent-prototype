/** Read-only AtomGit conversation and pull-request inspection for assessments and workers. */
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { atomgitOf } from '../infra/atomgit.ts'
import { validItems, type Commands, type Tally } from '../infra/commands.ts'
import type { ContextMessage, ContextPart, ContextPartName, ThreadContext } from './kind.ts'
import { CommentSchema, IssueSchema, PullCommentSchema, PullSchema } from './atomgit-trigger.ts'
import type { CiSnapshot } from './ci.ts'
import type { AtomgitConfig } from './atomgit.ts'

/** Comments read per page; a full page names the next one, as AtomGit pages bare arrays. */
const PAGE = 100
const message = (id: string, from: string, at: string, text: string, extra: Partial<ContextMessage> = {}): ContextMessage =>
  ({ id, from, at, text, ...extra })
/**
 * One page of an Issue's conversation, with the Issue's title and body as the first message of page 1.
 * AtomGit lists comments oldest first, so pages can be followed without re-reading earlier ones.
 */
export async function readIssueConversation(commands: Commands, number: number, page: number, tally?: Tally):
Promise<{ messages: ContextMessage[]; next?: string; body: Record<string, unknown> }> {
  const client = atomgitOf(commands)
  const messages: ContextMessage[] = []
  if (page === 1) {
    const issue = await client.get(IssueSchema, client.repo(`issues/${number}`))
    messages.push(message(issue.html_url ?? `issue-${number}`, issue.user.login, issue.created_at, `${issue.title}\n\n${issue.body ?? ''}`))
  }
  const listed = await client.page(CommentSchema, client.repo(`issues/${number}/comments`), { page, order: 'asc' }, tally)
  messages.push(...listed.map(comment => message(String(comment.id), comment.user.login, comment.created_at ?? '', comment.body ?? '')))
  const next = listed.length === PAGE ? String(page + 1) : undefined
  return { messages, ...next ? { next } : {}, body: { messages } }
}
/** One page of a pull request's conversation, with the pull request's description as the first message of page 1. */
export async function readPullConversation(commands: Commands, number: number, page: number, tally?: Tally):
Promise<{ messages: ContextMessage[]; next?: string; body: Record<string, unknown> }> {
  const client = atomgitOf(commands)
  const messages: ContextMessage[] = []
  if (page === 1) {
    const pull = await client.get(PullSchema, client.repo(`pulls/${number}`))
    messages.push(message(`pull-${number}`, pull.user.login, pull.created_at ?? '', `${pull.title}\n\n${pull.body ?? ''}`))
  }
  const listed = await client.page(PullCommentSchema, client.repo(`pulls/${number}/comments`), { page, direction: 'asc' }, tally)
  messages.push(...listed.map(comment => message(String(comment.id), comment.user.login, comment.created_at ?? '', comment.body ?? '')))
  const next = listed.length === PAGE ? String(page + 1) : undefined
  return { messages, ...next ? { next } : {}, body: { messages } }
}
/** Reads one page of a conversation: an Issue's, or a pull request's. */
export async function readConversation(commands: Commands, ref: { kind: 'issue' | 'mr'; number: number }, page: number, tally?: Tally) {
  return ref.kind === 'mr' ? readPullConversation(commands, ref.number, page, tally) : readIssueConversation(commands, ref.number, page, tally)
}
/**
 * Context reader for an AtomGit Trigger. Issues and pull requests both keep one flat conversation, so `root` and
 * `parent` read its first page, whose first message is the Issue or pull request description itself.
 */
/** One AtomGit workflow run, as the `/api/v8` Actions API lists it. */
const RunSchema = z.looseObject({
  workflow_run_id: z.string().nullish(), workflow_name: z.string().nullish(), title: z.string().nullish(), status: z.string(),
  head_sha: z.string().nullish(), head_branch: z.string().nullish(), run_number: z.number().nullish(), event: z.string().nullish(),
  start_time: z.number().nullish(), end_time: z.number().nullish(),
})
const FINISHED = new Set(['COMPLETED', 'FAILED', 'CANCELED', 'IGNORED'])
const conclusionOf = (status: string): string | null => status === 'COMPLETED' ? 'success' : status === 'FAILED' ? 'failure'
  : status === 'CANCELED' ? 'cancelled' : status === 'IGNORED' ? 'skipped' : null
/**
 * Reads a branch's workflow runs as a CI snapshot, keeping the newest run of each workflow for `sha`.
 * AtomGit has no commit status or check-run API, so its Actions runs are the only CI signal it offers.
 */
export async function atomgitChecks(commands: Commands, input: { branch: string; sha?: string | undefined }, tally?: Tally): Promise<CiSnapshot> {
  const client = atomgitOf(commands)
  const path = `/api/v8/repos/${client.repository}/actions/runs`
  const runs: z.infer<typeof RunSchema>[] = []
  // This endpoint answers `{ total_count, workflow_runs }` rather than the bare arrays the v5 API returns, and a few
  // deployments answer an array, so both shapes are read and paged until the runs are all in.
  for (let page = 1; page <= 20; page++) {
    const body = await client.get(z.unknown(), path, { branch: input.branch, page, per_page: 100 })
    const items = Array.isArray(body) ? body : (body as { workflow_runs?: unknown[] }).workflow_runs ?? []
    const total = Array.isArray(body) ? undefined : (body as { total_count?: number }).total_count
    runs.push(...validItems(RunSchema, items, tally))
    if (items.length === 0 || (total !== undefined && runs.length >= total)) break
  }
  const wanted = input.sha ? runs.filter(run => (run.head_sha ?? '').startsWith(input.sha!)) : runs
  // A workflow may have several runs for one commit, such as a retry; the latest one is what its pipeline says.
  const newest = new Map<string, (typeof runs)[number]>()
  for (const run of wanted) {
    const name = run.workflow_name ?? run.title ?? `run ${run.run_number ?? ''}`.trim()
    const seen = newest.get(name)
    if (!seen || (run.start_time ?? 0) > (seen.start_time ?? 0)) newest.set(name, run)
  }
  const checks = [...newest].map(([name, run]) => ({ name, status: FINISHED.has(run.status) ? 'completed' : 'in_progress', conclusion: conclusionOf(run.status) }))
  return { head: input.sha ?? wanted[0]?.head_sha ?? '', checks: checks.sort((a, b) => a.name.localeCompare(b.name)), statuses: [] }
}
/** The comments of one review discussion, oldest first, the first one being the thread's root. */
async function discussion(commands: Commands, number: number, id: string, tally?: Tally): Promise<ContextMessage[]> {
  const client = atomgitOf(commands)
  const comments = (await client.list(PullCommentSchema, client.repo(`pulls/${number}/comments`), {}, tally))
    .filter(comment => comment.discussion_id === id).sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
  const root = comments[0]
  return comments.map(comment => message(String(comment.id), comment.user.login, comment.created_at ?? '', comment.body ?? '',
    root && comment !== root ? { reply_to: String(root.id) } : {}))
}
/**
 * Context reader for an AtomGit Trigger. An inline review comment is read with its discussion; everything else reads
 * the Issue or merge-request conversation, whose first page starts with the description.
 */
export const atomgitThreadContext: ThreadContext<AtomgitConfig> = {
  messageId: trigger => trigger.url ?? String(trigger.meta.commentId ?? trigger.id),
  async read(commands, trigger, part: ContextPartName, cursor) {
    const number = Number(trigger.meta.number)
    if (!Number.isInteger(number) || number <= 0) throw new Error('The AtomGit Trigger names no issue or pull request number')
    const kind = trigger.meta.isPr === true || trigger.meta.kind === 'mr' ? 'mr' : 'issue'
    const discussionId = typeof trigger.meta.discussion === 'string' ? trigger.meta.discussion : undefined
    if (kind === 'mr' && discussionId) {
      const messages = await discussion(commands, number, discussionId)
      const read = part === 'thread' ? messages : messages.slice(0, 1)
      return { messages: read, body: { status: 'discussion', messages: read } }
    }
    const page = part === 'thread' ? Math.max(1, Number(cursor ?? '1')) : 1
    const result = await readConversation(commands, { kind, number }, page)
    const read = part === 'thread' ? result.messages : result.messages.slice(0, 1)
    return { messages: read, ...part === 'thread' && result.next ? { next: result.next } : {}, body: { status: part, messages: read } }
  },
}
/**
 * Reads a conversation, a review discussion, or a merge request's CI checks as model-facing records, for
 * `orchestrator_read atomgit/...`.
 */
export async function readAtomgit(commands: Commands, resource: string): Promise<unknown> {
  const match = /^atomgit\/(issues|pulls)\/([1-9]\d*)(?:\/(comments|thread|checks)(?:\/([^/]+))?)?$/.exec(resource)
  if (!match) throw new Error('Use atomgit/issues/<number> or atomgit/pulls/<number>, optionally followed by /comments/<page>, /thread/<discussion-id> or /checks')
  const kind = match[1] === 'pulls' ? 'mr' : 'issue'
  const number = Number(match[2])
  const section = match[3]
  if (section === 'checks') {
    if (kind !== 'mr') throw new Error('Checks require a merge request: use atomgit/pulls/<number>/checks')
    const pull = await atomgitOf(commands).get(PullSchema, atomgitOf(commands).repo(`pulls/${number}`))
    return atomgitChecks(commands, { branch: pull.head?.ref ?? '', sha: pull.head?.sha })
  }
  if (section === 'thread') {
    if (kind !== 'mr') throw new Error('Review discussions require a merge request')
    if (!match[4]) throw new Error('Name the discussion by its id: atomgit/pulls/<number>/thread/<discussion-id>')
    const messages = await discussion(commands, number, match[4])
    if (!messages.length) throw new Error('No comment of this merge request has that discussion id')
    return { messages }
  }
  const page = Number(match[4] ?? '1')
  const result = await readConversation(commands, { kind, number }, page)
  return { ...result.body, ...result.next ? { next_resource: `atomgit/${match[1]}/${match[2]}/comments/${result.next}` } : {} }
}
/** An empty conversation used while a Trigger names something that is not an Issue or pull request. */
export const emptyPart = (status: string): ContextPart => ({ messages: [], body: { status, messages: [] } })
/** Reads a Trigger's own conversation, ignoring `cursor`, for callers that only need the first page. */
export async function firstPage(commands: Commands, trigger: Trigger): Promise<ContextPart> {
  const number = Number(trigger.meta.number)
  const kind = trigger.meta.isPr === true || trigger.meta.kind === 'mr' ? 'mr' : 'issue'
  if (!Number.isInteger(number) || number <= 0) return emptyPart('no_conversation')
  return readConversation(commands, { kind, number }, 1)
}