/**
 * Telegram Bot API client. Node's fetch has no proxy support, so calls go through curl with a throwaway config file:
 * it carries the URL with the bot token, which keeps the token out of argv, process listings and error messages.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { CliError, type Commands } from '../infra/commands.ts'

export const TELEGRAM_API = 'https://api.telegram.org'
/** Default token file name under the state directory; the operator writes it (mode 600) and the Source only reads it. */
export const TELEGRAM_TOKEN_FILE = 'telegram-token'
/** Proxy used for every call, from the deployment environment; empty means a direct connection. */
export const telegramProxy = (): string | undefined => process.env.TELEGRAM_PROXY?.trim() || undefined

const AnswerSchema = z.object({ ok: z.boolean(), result: z.unknown().optional(), description: z.string().optional(), error_code: z.number().optional() })
export type TelegramAnswer = z.infer<typeof AnswerSchema>

/** Reads the bot token from `configured` or `<stateDir>/telegram-token`, whose first line must be `123456:ABC…`. */
export function telegramToken(stateDir: string, configured = ''): string {
  const file = configured || join(stateDir, TELEGRAM_TOKEN_FILE)
  let text: string
  try { text = readFileSync(file, 'utf8') } catch { throw new CliError(`The Telegram token file is missing: ${file}`) }
  const token = text.trim().split(/\s+/)[0] ?? ''
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new CliError(`The Telegram token file does not hold a bot token: ${file}`)
  return token
}

export interface TelegramOptions { commands: Commands; token: string; proxy?: string | undefined; timeoutMs?: number }
/** Calls one Bot API method and returns its `result`, translated into a `CliError` carrying Telegram's error code. */
export class Telegram {
  constructor(private readonly options: TelegramOptions) {}
  async call<T>(method: string, params: Record<string, string | number | boolean | undefined>, schema: z.ZodType<T>,
    timeoutMs = this.options.timeoutMs ?? 40_000): Promise<T> {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-telegram-'))
    const file = join(directory, 'curl.conf')
    try {
      const lines = [`url = "${TELEGRAM_API}/bot${this.options.token}/${method}"`]
      const proxy = this.options.proxy ?? telegramProxy()
      if (proxy) lines.push(`proxy = "${proxy}"`)
      writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 })
      const args = ['--silent', '--show-error', '--max-time', String(Math.ceil(timeoutMs / 1000)), '--config', file]
      for (const [name, value] of Object.entries(params)) if (value !== undefined) args.push('--data-urlencode', `${name}=${value}`)
      const output = await this.options.commands.run('curl', args)
      let answer: TelegramAnswer
      try { answer = AnswerSchema.parse(JSON.parse(output)) }
      catch { throw new CliError(`Telegram ${method} returned unreadable output: ${output.slice(0, 200)}`) }
      if (!answer.ok) throw new CliError(`Telegram ${method} failed: ${answer.description ?? 'unknown error'}`, answer.error_code)
      if (answer.result === undefined) throw new CliError(`Telegram ${method} returned no result`)
      return schema.parse(answer.result)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }
}

/** Builds a client from the deployment's state directory and the environment proxy. */
export const telegramClient = (commands: Commands, tokenFile = ''): Telegram =>
  new Telegram({ commands, token: telegramToken(commands.deployment.stateDir, tokenFile) })

/** The bot identity `getMe` answers with. */
export const BotSchema = z.looseObject({ id: z.number(), is_bot: z.boolean().optional(), username: z.string().optional(), first_name: z.string().optional() })
export type TelegramBot = z.infer<typeof BotSchema>
