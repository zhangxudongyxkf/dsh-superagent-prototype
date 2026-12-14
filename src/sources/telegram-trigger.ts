/** Normalizes Telegram bot updates into domain Triggers: a chat is the Thread, and only people's messages count. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'

export const SOURCE = 'telegram'

const FromSchema = z.looseObject({ id: z.number(), is_bot: z.boolean(), first_name: z.string().optional(),
  last_name: z.string().optional(), username: z.string().optional() })
const ChatSchema = z.looseObject({ id: z.number(), type: z.enum(['private', 'group', 'supergroup', 'channel']),
  title: z.string().optional(), username: z.string().optional() })
const EntitySchema = z.looseObject({ type: z.string(), offset: z.number(), length: z.number(), user: FromSchema.optional() })
export const TelegramMessageSchema = z.looseObject({
  message_id: z.number(), date: z.number(), chat: ChatSchema, from: FromSchema.optional(),
  text: z.string().optional(), caption: z.string().optional(),
  photo: z.array(z.unknown()).optional(), document: z.unknown().optional(), voice: z.unknown().optional(), sticker: z.unknown().optional(),
  reply_to_message: z.looseObject({ message_id: z.number(), from: FromSchema.optional() }).optional(),
  entities: z.array(EntitySchema).optional(), caption_entities: z.array(EntitySchema).optional(),
})
export type TelegramMessage = z.infer<typeof TelegramMessageSchema>
export const TelegramUpdateSchema = z.looseObject({ update_id: z.number(), message: TelegramMessageSchema.optional() })
export type TelegramUpdate = z.infer<typeof TelegramUpdateSchema>

/** A chat is the Thread: direct messages and a group each keep one conversation, as Telegram itself does. */
export const telegramThreadId = (chatId: number | string): string => String(chatId)
export const telegramChannel = (chatId: number | string, messageId: number | string): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${chatId}`, address: { chatId: String(chatId), messageId: String(messageId) } })
export const telegramTriggerId = (chatId: number | string, messageId: number | string): string => key(SOURCE, `${chatId}:${messageId}`)

/** Text an agent can read for a message that carries no text: a photo, a file, a voice note or a sticker. */
function placeholder(message: TelegramMessage): string {
  if (message.photo) return '[图片]'
  if (message.document) return '[文件]'
  if (message.voice) return '[语音]'
  if (message.sticker) return '[贴纸]'
  return ''
}
/** Whether the message addresses the bot, by an entity mention or by answering one of its messages. */
function mentions(message: TelegramMessage, botId: number | undefined, botUsername: string | undefined): boolean {
  if (message.reply_to_message?.from?.id === botId) return true
  const text = message.text ?? message.caption ?? ''
  for (const entity of [...message.entities ?? [], ...message.caption_entities ?? []]) {
    if (entity.type === 'text_mention' && entity.user?.id === botId) return true
    if (entity.type === 'mention' && botUsername) {
      const mention = text.slice(entity.offset, entity.offset + entity.length).toLowerCase()
      if (mention === `@${botUsername.toLowerCase()}`) return true
    }
  }
  return false
}

/** Converts one Bot API update into a Trigger, returning undefined for updates that carry no message or a bot's message. */
export function telegramTrigger(update: TelegramUpdate, botId: number, botUsername?: string): Trigger | undefined {
  const message = update.message
  if (!message || !message.from) return
  if (message.from.is_bot) return
  const direct = message.chat.type === 'private'
  const mentioned = !direct && mentions(message, botId, botUsername)
  const chatId = message.chat.id
  return {
    id: telegramTriggerId(chatId, message.message_id), source: SOURCE,
    threads: [{ source: SOURCE, id: telegramThreadId(chatId) }],
    actor: { source: SOURCE, id: String(message.from.id) }, human: true,
    ...(direct ? { addressed: 'direct' as const } : mentioned ? { addressed: 'mention' as const } : {}),
    at: new Date(message.date * 1000).toISOString(), text: message.text ?? message.caption ?? placeholder(message),
    channel: telegramChannel(chatId, message.message_id),
    meta: { chatId: String(chatId), messageId: String(message.message_id), fromId: String(message.from.id),
      chatType: message.chat.type, direct, mentioned, ...(message.chat.title ? { title: message.chat.title } : {}) },
  }
}
/** The display name of a chat or sender, for a Thread label the panel shows. */
export function telegramLabel(update: TelegramUpdate): string | undefined {
  const message = update.message
  if (!message) return
  return message.chat.title ?? message.from?.username ?? message.from?.first_name ?? String(message.chat.id)
}
