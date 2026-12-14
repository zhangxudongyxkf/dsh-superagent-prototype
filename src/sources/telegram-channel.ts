/** Sends replies into Telegram chats, splitting text at the Bot API's 4096-character limit. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import type { SourceContext } from './host.ts'
import { telegramClient } from './telegram-client.ts'

const LIMIT = 4000
/** Splits text into Bot API-sized parts, preferring a newline so a code block or paragraph is not cut mid-line. */
export function chunks(text: string): string[] {
  const value = text.trim()
  if (value.length <= LIMIT) return [value]
  const parts: string[] = []
  let rest = value
  while (rest.length > LIMIT) {
    const at = rest.lastIndexOf('\n', LIMIT)
    const cut = at > LIMIT / 2 ? at + 1 : LIMIT
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) parts.push(rest)
  return parts
}

/** True when Telegram says the chat can never receive this reply again: a removed bot, a blocked bot, a deleted chat. */
const cannotReply = (error: unknown): boolean => error instanceof CliError && (error.code === 403 ||
  (error.code === 400 && /chat not found|bot was blocked|user is deactivated|peer_id_invalid|chat_id is empty/i.test(error.message)))

export async function sendTelegram(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const chatId = message.channel.address.chatId
  if (!chatId) return 'gone'
  const client = telegramClient(host.commands)
  try {
    for (const part of chunks(message.text)) {
      await client.call('sendMessage', { chat_id: chatId, text: part, disable_web_page_preview: true }, z.looseObject({ message_id: z.number() }))
    }
    return 'sent'
  } catch (error) {
    if (cannotReply(error)) return 'gone'
    throw error
  }
}

/** A chat has no public link, so the panel names it instead. */
export const telegramLink = (address: Record<string, string>, _links: ChannelLinks): ChannelLink =>
  ({ url: '', label: { zh: `Telegram ${address.chatId ?? ''}`, en: `Telegram ${address.chatId ?? ''}` } })
