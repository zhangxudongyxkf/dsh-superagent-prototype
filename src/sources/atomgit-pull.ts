/** AtomGit merge-request binding, lifecycle observation, and terminal IM notification helpers. */
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { AtomgitAccount } from '../deployment.ts'
import { atomgitMergeRequestList, atomgitOf, atomgitPage } from '../infra/atomgit.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { PullSchema, SOURCE, type AtomgitPull } from './atomgit-trigger.ts'

export type AtomgitPullView = AtomgitPull & { number: number }
/** Reads one merge request, whose `state` reads `open`, `closed` or `merged`. */
export const readAtomgitPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<AtomgitPullView> =>
  ({ ...await atomgitOf(ctx.commands, signal).get(PullSchema, atomgitOf(ctx.commands, signal).repo(`pulls/${number}`)), number })
/** Thread id of a merge request in this Source, matching the ids its Triggers carry. */
export const mrThread = (number: number | string): string => `mr:${number}`
const pullNumber = (thread: string): number | undefined => thread.startsWith(`${SOURCE}:mr:`) ? Number(thread.slice(`${SOURCE}:mr:`.length)) : undefined
export const atomgitPullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullNumber(item.thread) ?? [])
/** True when the merge request was opened by the agent account from a branch in the configured repository (not a fork). */
export const agentMergeRequest = (pull: AtomgitPull, account: { login: string; repository: string }): boolean =>
  sameName(pull.user.login, account.login) && sameName(pull.head?.repo?.full_name ?? '', account.repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const account = (ctx: SourceContext) => {
  const resolved = ctx.deployment.atomgit
  if (!resolved) throw new Error('The AtomGit Source has no working token')
  return resolved
}
/**
 * Validates and binds an open merge request to a ticket when it is either the ticket's origin merge request or one the
 * agent opened from the ticket's branch, keeping one merge request on at most one open ticket.
 * @returns an error message when binding is rejected, or undefined when it is bound or the merge request is not open.
 */
export function claimAtomgitPull(ctx: SourceContext, ticketId: string, pull: AtomgitPullView): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its merge request was closed'
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  const started = trigger?.source === SOURCE && trigger.meta.isPr === true && Number(trigger.meta.number) === pull.number
  const opened = agentMergeRequest(pull, account(ctx)) && ticketBranch(ticket, pull.head?.ref ?? '')
  if (!started && !opened) {
    const { login } = account(ctx)
    return `Merge request does not belong to this ticket: use the source merge request or one by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no merge request exists`
  }
  const owner = ctx.tickets.open().find(item => atomgitPullsOf(item, true).includes(pull.number))
  if (owner && owner.id !== ticketId) return 'Merge request already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === `${SOURCE}:${mrThread(pull.number)}`)
  if (pull.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pull, opened)
  return undefined
}
/**
 * Reconciles a polled merge request's open, merged or closed state with any bound or branch-matching ticket.
 * An open agent merge request auto-binds to the single open ticket on its branch unless that ticket already follows
 * another open merge request.
 * @returns whether the merge request has ended.
 */
export async function observeAtomgitPull(ctx: SourceContext, pull: AtomgitPullView): Promise<boolean> {
  const ended = pull.state !== 'open'
  if (ended) closePull(ctx, pull)
  else {
    const candidates = agentMergeRequest(pull, account(ctx)) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pull.head?.ref ?? '')) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    const reopened = ticket?.follows?.some(item => item.thread === `${SOURCE}:${mrThread(pull.number)}` && item.closed)
    if (ticket && (reopened || atomgitPullsOf(ticket, true).every(number => number === pull.number))) claimAtomgitPull(ctx, ticket.id, pull)
  }
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pull: AtomgitPullView, own: boolean): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: mrThread(pull.number) }, own)
    ctx.threads.patch(`${SOURCE}:${mrThread(pull.number)}`, { number: pull.number, isPr: true,
      url: atomgitPage(account(ctx).repository, pull.number, true), prAuthor: pull.user.login })
  })
}
/**
 * Reports a merged or closed merge request once to the open tickets that follow it, whose end the core decides.
 * Their subscription stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pull: AtomgitPullView): void {
  if (!ctx.tickets.open().some(ticket => atomgitPullsOf(ticket, true).includes(pull.number))) return
  const at = pull.merged_at ?? pull.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: mrThread(pull.number) }, pull.state === 'merged' ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its merge request, selecting the
 * last-closed merge request it opened, else the last one it followed. A merge in a fork whose account names an upstream
 * repository also says where a person submits the change.
 */
export function atomgitPullEndNotices(ticket: Ticket, request: string, account: Pick<AtomgitAccount, 'repository' | 'branch' | 'upstream'>): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && pullNumber(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const number = pullNumber(follow.thread)!
  const url = atomgitPage(account.repository, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const owner = account.repository.split('/')[0] ?? ''
  const hint = outcome === 'merged' && account.upstream
    ? chinese
      ? `\n\n要提上游：在 [${account.upstream}](${atomgitMergeRequestList(account.upstream)}) 新建合并请求，源分支选 \`${owner}:${account.branch}\`。`
      : `\n\nTo submit it upstream, open a merge request in [${account.upstream}](${atomgitMergeRequestList(account.upstream)}) from \`${owner}:${account.branch}\`.`
    : ''
  const text = (chinese
    ? outcome === 'merged' ? `[合并请求 !${number}](${url}) 已合并。` : `[合并请求 !${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[merge request !${number}](${url}) has merged.` : `[merge request !${number}](${url}) was closed without merging.`) + hint
  // AtomGit timelines already show the merge or closure, so AtomGit channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('mr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
/** Thread fact for a merge request that has not ended, so the panel shows what a person must still do. */
export const mergeableFact = (pull: AtomgitPullView): ThreadFact | null =>
  pull.state === 'open' && pull.mergeable === true ? { label: { zh: '可合并', en: 'Mergeable' }, value: { zh: '是', en: 'yes' } } : null
