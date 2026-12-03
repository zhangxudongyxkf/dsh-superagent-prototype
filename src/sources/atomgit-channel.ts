/** AtomGit outbound channel: posts Issue comments and pull-request discussion replies under the agent account. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { atomgitOf } from '../infra/atomgit.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { CommentSchema, PullCommentSchema } from './atomgit-trigger.ts'
import type { ThreadKind } from './atomgit-trigger.ts'

/** A hidden marker that makes a retried send recognizable, as GitHub's comment marker does. */
const marker = (id: string): string => `<!-- dsh-superagent:${id} -->`
/** Only an object that no longer exists is permanently unable to receive a reply; every other failure may pass. */
const gone = (error: unknown): boolean => error instanceof CliError && error.code === 404
/**
 * Posts a comment idempotently: an existing marker means the message already arrived, so a retry after a lost answer
 * does not duplicate it. A pull-request inline comment is answered in its discussion; anything else is a new comment.
 */
export async function sendAtomgit(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { commands } = host
  const { repository } = commands.deployment.atomgit ?? {}
  if (!repository) throw new Error('The AtomGit Source has no working token')
  const kind: ThreadKind = message.channel.address.kind === 'mr' ? 'mr' : 'issue'
  const number = Number(message.channel.address.number)
  if (!Number.isInteger(number) || number <= 0) throw new Error('Missing AtomGit reply target')
  const text = `${message.text}\n\n${marker(message.id)}`
  const client = atomgitOf(commands)
  try {
    if (kind === 'issue') {
      const existing = await client.list(CommentSchema, client.repo(`issues/${number}/comments`), { order: 'asc' })
      if (existing.some(comment => (comment.body ?? '').includes(marker(message.id)))) return 'sent'
      await client.post(z.unknown(), client.repo(`issues/${number}/comments`), { body: text })
      return 'sent'
    }
    const existing = await client.list(PullCommentSchema, client.repo(`pulls/${number}/comments`))
    if (existing.some(comment => (comment.body ?? '').includes(marker(message.id)))) return 'sent'
    const discussion = message.channel.address.discussion
    if (discussion) await client.post(z.unknown(), client.repo(`pulls/${number}/discussions/${discussion}/comments`), { body: text })
    else await client.post(z.unknown(), client.repo(`pulls/${number}/comments`), { body: text })
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
/** Deep link for a reply target; the Trigger's own URL is preferred when it has one. */
export const atomgitLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => {
  const kind: ThreadKind = address.kind === 'mr' ? 'mr' : 'issue'
  const number = address.number ?? ''
  const repository = links.atomgit?.repository
  const url = address.url ?? (repository ? `https://atomgit.com/${repository}/${kind === 'mr' ? 'merge_requests' : 'issues'}/${number}` : '')
  return { url, label: kind === 'mr'
    ? { zh: `GitCode 合并请求 !${number}`, en: `GitCode merge request !${number}` }
    : { zh: `GitCode Issue #${number}`, en: `GitCode issue #${number}` } }
}
/** True when the account that would reply is the agent's own; used by pollers to skip its own comments. */
export const ownComment = (login: string | undefined, agent: string): boolean => !!login && sameName(login, agent)
