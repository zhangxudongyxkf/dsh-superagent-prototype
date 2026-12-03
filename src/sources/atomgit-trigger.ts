/** Normalizes AtomGit issues, pull requests, and comments into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { mentions, normalizeState } from '../infra/atomgit.ts'

export const SOURCE = 'atomgit'
/** Issue numbers and pull-request numbers are independent sequences in AtomGit, so a Thread id carries its kind. */
export type ThreadKind = 'issue' | 'mr'
export const atomgitThread = (kind: ThreadKind, number: number | string): string => `${kind}:${number}`
/** AtomGit reply address: an issue conversation, or a pull request's comment or discussion. */
export const atomgitChannel = (kind: ThreadKind, number: number | string, url?: string, discussion?: string): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${atomgitThread(kind, number)}`,
    address: { kind, number: String(number), ...url ? { url } : {}, ...discussion ? { discussion } : {} } })

/** AtomGit reports `number` as a string in most payloads and as a number in a few; both become a number. */
const Numeric = z.union([z.string(), z.number()]).transform(value => parseInt(String(value), 10))
/** An AtomGit user; `id` is a hex string for people and a number in notification actors, so it is never compared. */
export const UserSchema = z.looseObject({ login: z.string(), id: z.union([z.string(), z.number()]).nullish(), name: z.string().nullish() })
  .nullable().transform(user => user ?? { login: 'ghost' })
export type AtomgitUser = z.infer<typeof UserSchema>

/** An Issue as the list and detail endpoints return it. */
export const IssueSchema = z.looseObject({
  id: z.number().optional(), number: Numeric, state: z.string().optional(), title: z.string(),
  body: z.string().nullish(), user: UserSchema, created_at: z.string(), updated_at: z.string().nullish(),
  html_url: z.string().nullish(), labels: z.array(z.unknown()).nullish(),
})
export type AtomgitIssue = z.infer<typeof IssueSchema>
/** A repository-wide issue comment; its issue is named by `target.issue`. */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema,
  created_at: z.string().nullish(), updated_at: z.string().nullish(),
  target: z.looseObject({ issue: z.looseObject({ number: Numeric, title: z.string().nullish() }).nullish() }).nullish(),
})
export type AtomgitComment = z.infer<typeof CommentSchema>
/** A pull request as the list and detail endpoints return it. */
export const PullSchema = z.looseObject({
  number: Numeric, state: z.string(), title: z.string(), body: z.string().nullish(), user: UserSchema,
  created_at: z.string().nullish(), updated_at: z.string().nullish(), merged_at: z.string().nullish(), closed_at: z.string().nullish(),
  head: z.looseObject({ ref: z.string(), sha: z.string().optional(), repo: z.looseObject({ full_name: z.string() }).nullish() }).nullish(),
  base: z.looseObject({ ref: z.string() }).nullish(), web_url: z.string().nullish(), html_url: z.string().nullish(),
  mergeable: z.boolean().nullish(), draft: z.boolean().nullish(),
})
export type AtomgitPull = z.infer<typeof PullSchema>
/** A pull-request comment: `pr_comment` is a conversation comment, `diff_comment` an inline review comment. */
export const PullCommentSchema = z.looseObject({
  id: z.number(), discussion_id: z.string().nullish(), body: z.string().nullish(), user: UserSchema,
  created_at: z.string().nullish(), updated_at: z.string().nullish(), comment_type: z.string().nullish(), resolved: z.boolean().nullish(),
})
export type AtomgitPullComment = z.infer<typeof PullCommentSchema>
/** An atomgit.com issue or merge-request URL, as notifications and triggers carry it. */
export function atomgitAddress(url: string): { kind: ThreadKind; number: number; discussion?: string } | undefined {
  const match = /^https:\/\/atomgit\.com\/[^/]+\/[^/]+\/(issues|merge_requests)\/(\d+)/i.exec(url)
  if (!match) return undefined
  const discussion = /[?&]did=([A-Za-z0-9]+)/.exec(url)?.[1]
  return { kind: match[1]!.toLowerCase() === 'issues' ? 'issue' : 'mr', number: parseInt(match[2]!, 10), ...discussion ? { discussion } : {} }
}
/** AtomGit has no bot account type; a `[bot]` suffix is still treated as a bot so an integration cannot authorize work. */
export const isHumanLogin = (user: { login: string }): boolean => !/\[bot\]$/i.test(user.login)
const author = (user: AtomgitUser, agent: string) => ({ actor: { source: SOURCE, id: user.login },
  human: isHumanLogin(user) && !sameName(user.login, agent) })
/** The URL an issue or pull request is shown at, built from the repository when the payload omits it. */
const pageOf = (repository: string, kind: ThreadKind, number: number, url: string | null | undefined): string =>
  url && url.startsWith('https://') ? url : `https://atomgit.com/${repository}/${kind === 'mr' ? 'merge_requests' : 'issues'}/${number}`
/**
 * Builds the Trigger for an Issue's title and body. The id is derived from the number alone, so re-reading an Issue
 * never makes a second Trigger; an edited body is not read again, because only its author could be the actor.
 */
export function issueTrigger(issue: AtomgitIssue, agent: string, repository: string): Trigger {
  const number = Number(issue.number)
  const body = issue.body ?? ''
  const url = pageOf(repository, 'issue', number, issue.html_url)
  return { id: key('atomgit-issue', String(number)), source: SOURCE, threads: [{ source: SOURCE, id: atomgitThread('issue', number) }],
    ...author(issue.user, agent), at: issue.created_at, text: `${issue.title}\n\n${body}`,
    ...mentions(body, agent) ? { addressed: 'mention' as const } : {},
    channel: atomgitChannel('issue', number, url), url, meta: { kind: 'issue', number, isPr: false } }
}
/** Builds the Trigger for a newly opened pull request's title and description. */
export function pullTrigger(pull: AtomgitPull, agent: string, repository: string): Trigger {
  const number = Number(pull.number)
  const body = pull.body ?? ''
  const url = pageOf(repository, 'mr', number, pull.web_url ?? pull.html_url)
  return { id: key('atomgit-mr', String(number)), source: SOURCE, threads: [{ source: SOURCE, id: atomgitThread('mr', number) }],
    ...author(pull.user, agent), at: pull.created_at ?? new Date().toISOString(), text: `${pull.title}\n\n${body}`,
    ...mentions(body, agent) ? { addressed: 'mention' as const } : {},
    channel: atomgitChannel('mr', number, url), url,
    meta: { kind: 'mr', number, isPr: true, prAuthor: pull.user.login, state: normalizeState(pull.state) } }
}
/** Where a comment lives: the issue or pull request it belongs to, and the discussion of an inline review comment. */
export interface CommentRef { kind: ThreadKind; number: number; url?: string; discussion?: string; author?: string }
/**
 * Builds the Trigger for a comment. The id carries the comment's update time, so an edited comment is a new event,
 * while an unchanged one re-read after a cursor step stays a duplicate.
 */
export function commentTrigger(comment: AtomgitComment | AtomgitPullComment, ref: CommentRef, agent: string): Trigger {
  const at = comment.updated_at ?? comment.created_at ?? new Date().toISOString()
  const discussion = 'discussion_id' in comment && typeof comment.discussion_id === 'string' ? comment.discussion_id : ref.discussion
  return { id: key('atomgit-comment', String(comment.id), at), source: SOURCE,
    threads: [{ source: SOURCE, id: atomgitThread(ref.kind, ref.number) }], ...author(comment.user, agent), at,
    text: comment.body ?? '',
    ...mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {},
    channel: atomgitChannel(ref.kind, ref.number, ref.url, discussion),
    ...ref.url ? { url: ref.url } : {},
    meta: { kind: 'comment', number: ref.number, isPr: ref.kind === 'mr', commentId: comment.id, ...(discussion ? { discussion } : {}),
      ...(ref.author ? { prAuthor: ref.author } : {}) } }
}
/** Builds a Trigger for a merge request's CI change; like GitHub's, it has no person to answer, but replies where the review is. */
export function ciTrigger(pull: AtomgitPull, revision: number, summary: string, repository: string): Trigger {
  const number = Number(pull.number)
  const url = pageOf(repository, 'mr', number, pull.web_url ?? pull.html_url)
  return { id: key('atomgit-ci', String(number), String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: atomgitThread('mr', number) }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary,
    channel: atomgitChannel('mr', number, url), url,
    meta: { kind: 'mr', number, isPr: true, prAuthor: pull.user.login, ci: true, revision } }
}
/** Builds a Trigger for the default branch's CI change; that branch has no conversation, so it has no Channel. */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string): Trigger {
  return { id: key('atomgit-ci', `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: `ci:${branch}` }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { ci: true, branch, sha, revision } }
}