/** The Telegram loop: long polling `getUpdates` and turning each update into a Trigger. */
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { KV } from '../kv.ts'
import { health, type SourceContext } from './host.ts'
import { BotSchema, telegramClient, telegramToken, type TelegramBot } from './telegram-client.ts'
import { SOURCE, TelegramUpdateSchema, telegramLabel, telegramTrigger } from './telegram-trigger.ts'
import type { TelegramConfig } from './telegram.ts'

/** How long a run that reached Telegram waits before retrying after a failure. */
export const telegramRetry = (previous: number | undefined): number => Math.min((previous ?? 1000) * 2, 60_000)

/** Polls until the Source is turned off or the process stops. */
export async function runTelegram(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  let retry: number | undefined
  while (!signal.aborted) {
    const config = ctx.config<TelegramConfig>(SOURCE)
    if (!config) {
      ctx.report('telegram', health('paused', 'sourceOff'))
      await delay(5000, undefined, { signal }).catch(() => {})
      continue
    }
    try {
      // A missing token waits for the operator, like a Source setup check, instead of retrying as a poll failure.
      try { telegramToken(ctx.deployment.stateDir, config.tokenFile) }
      catch { ctx.report('telegram', health('paused', 'telegramTokenMissing')); await delay(5000, undefined, { signal }).catch(() => {}); continue }
      const commands = ctx.commands.withSignal(signal)
      const client = telegramClient(commands, config.tokenFile)
      const me: TelegramBot = await client.call('getMe', {}, BotSchema, 15_000)
      ctx.report('telegram', { state: 'ready', detail: `Listening as @${me.username ?? me.id}`, at: new Date().toISOString() })
      await updates(ctx, client, me, signal, config)
      retry = undefined
    } catch (error) {
      if (signal.aborted) return
      ctx.report('telegram', { state: 'error', detail: String(error) })
      retry = telegramRetry(retry)
      await delay(retry, undefined, { signal }).catch(() => {})
    }
  }
}

/** Reads updates from the stored offset on, hands each message to the Engine before acknowledging it. */
async function updates(ctx: SourceContext, client: ReturnType<typeof telegramClient>, me: TelegramBot, signal: AbortSignal,
  config: TelegramConfig): Promise<void> {
  let offset = ctx.state.get(KV.telegram.offset) ?? 0
  while (!signal.aborted) {
    const began = Date.now()
    const list = await client.call('getUpdates', {
      offset, timeout: String(config.pollTimeoutSeconds), allowed_updates: JSON.stringify(['message']),
    }, z.array(z.unknown()), (config.pollTimeoutSeconds + 15) * 1000)
    for (const raw of list) {
      const update = TelegramUpdateSchema.parse(raw)
      if (update.update_id >= offset) offset = update.update_id + 1
      const trigger = telegramTrigger(update, me.id, me.username)
      if (!trigger) { ctx.state.set(KV.telegram.offset, offset); continue }
      ctx.threads.describe(`telegram:${trigger.meta.chatId}`, { label: telegramLabel(update) })
      await ctx.receive(trigger)
      ctx.state.set(KV.telegram.offset, offset)
    }
    // A long poll that answered at once (an error page answered as JSON, say) must not spin; a normal empty poll waited.
    if (Date.now() - began < 1000) await delay(1000, undefined, { signal }).catch(() => {})
  }
}
