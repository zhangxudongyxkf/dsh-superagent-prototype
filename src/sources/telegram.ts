/** Telegram Source kind: configuration, policy, replies, and the plugin entry that runs the long-poll loop. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { sendTelegram, telegramLink } from './telegram-channel.ts'
import { runTelegram } from './telegram-poll.ts'
import { sourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import { SOURCE } from './telegram-trigger.ts'

export { SOURCE, telegramChannel, telegramThreadId, telegramTrigger, telegramTriggerId, type TelegramUpdate }
  from './telegram-trigger.ts'

const TelegramConfigSchema = z.object({
  tokenFile: z.string().trim().default(''),
  pollTimeoutSeconds: z.number().int().min(5).max(50).default(25),
}).strict()
export type TelegramConfig = z.infer<typeof TelegramConfigSchema>

export const telegramKind: SourceKind<TelegramConfig> = {
  kind: SOURCE,
  title: { zh: 'Telegram', en: 'Telegram' },
  description: { zh: '通过 Telegram 机器人的私聊和群内 @ 接收请求，并在原会话回复；不在群里读取未被提及的消息。', en: 'Receives requests in Telegram private chats and group mentions and replies in the same chat; messages that do not mention the bot are not read.' },
  schema: TelegramConfigSchema,
  fields: [
    { key: 'tokenFile', type: 'text', advanced: true, label: { zh: '令牌文件', en: 'Token file' },
      hint: { zh: 'BotFather 给的 bot token 所在文件（600，一行）；留空用 <stateDir>/telegram-token。代理从部署环境的 TELEGRAM_PROXY 读取。', en: 'The file holding the bot token from BotFather (600, one line); empty means <stateDir>/telegram-token. The proxy comes from TELEGRAM_PROXY in the deployment environment.' } },
    { key: 'pollTimeoutSeconds', type: 'number', advanced: true, min: 5, max: 50, label: { zh: '长轮询时长 / 秒', en: 'Long-poll timeout / seconds' },
      hint: { zh: 'getUpdates 一次最多等待多久；有消息时立即返回，不影响回复速度。', en: 'How long one getUpdates waits for a message; it returns at once when one arrives, so replies are not delayed.' } },
  ],
  health: ['telegram'],
  scope({ meta }) {
    if (meta.direct === true) return { listened: true, observed: false, row: 'direct' }
    return meta.mentioned === true ? { listened: true, observed: false, row: 'group' } : { listened: false, reason: 'not_addressed' }
  },
  channel: { send: sendTelegram, link: telegramLink },
  policy: {
    unnamed: { person: { zh: 'Telegram 用户', en: 'Telegram user' }, bot: { zh: 'Telegram 机器人', en: 'Telegram bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^-?\d+$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate Telegram user IDs').default([]),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Telegram 用户', en: 'Telegram users who may originate work' },
        hint: { zh: '用户 ID 是数字，不是用户名；给机器人发 /start 后可在 getUpdates 里看到，或让机器人回复你的 ID。', en: 'A user ID is numeric, not a username; message the bot and the ID appears in getUpdates, or have the bot report it.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '用户 ID', en: 'User ID' }, pattern: '-?\\d+' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '名单内的人私聊机器人或 @ 机器人，总是明确的请求，不需要配置。', en: 'Someone on the list who messages the bot directly or mentions it always makes an explicit request; that needs no setting.' },
    rows: () => [
      { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: { zh: '接收', en: 'Received' },
        cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false } },
      { id: 'group', label: { zh: '群内 @', en: 'Group mentions' }, note: { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } },
    ],
  },
}

export const name = 'dsh-superagent-telegram'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(telegramKind), 'telegram: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = runTelegram(sourceContext(ctx.orchestrator, telegramKind), controller.signal)
    return async () => { controller.abort(); await running }
  })
}
