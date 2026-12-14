import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SourceContextDeps } from '../src/app/source-context.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { Store } from '../src/app/store.ts'
import type { Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { chunks, sendTelegram } from '../src/sources/telegram-channel.ts'
import { runTelegram } from '../src/sources/telegram-poll.ts'
import { telegramKind, telegramTrigger, telegramTriggerId, type TelegramUpdate } from '../src/sources/telegram.ts'
import { testDeployment } from './fixtures/deployment.ts'

const update = (message: Record<string, unknown>, id = 1): TelegramUpdate =>
  ({ update_id: id, message: { message_id: 5, date: 1_760_000_000, chat: { id: 42, type: 'private' },
    from: { id: 42, is_bot: false, username: 'alice' }, text: 'hello', ...message } }) as TelegramUpdate

function host(overrides: { stateDir?: string; config?: Record<string, unknown> } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-'))
  const stateDir = overrides.stateDir ?? directory
  const store = new Store(join(directory, 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ sources: { telegram: { enabled: true, config: overrides.config ?? {} } },
    policy: { sources: { telegram: { allowed: [{ id: '42', name: 'Alice' }] } } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(telegramKind)
  const deployment = testDeployment({ stateDir })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (_trigger: Trigger) => ({} as never))
  const parts: SourceContextDeps = { store, engine: { bindThread: () => ({} as never), threadClosed: () => {} },
    outbox: { send: () => {} }, commands, sources, deployment, ready: Promise.resolve(), configured: () => true, receive }
  const ctx = sourceContextOf(parts, { kind: 'telegram', health: ['telegram'] })
  return { ctx, receive, board, stateDir, store, commands, directory }
}

/** Answers the Bot API over the curl config file the client writes, so the test sees the method it calls. */
function api(commands: Commands, answers: (method: string) => unknown) {
  // The loop narrows its signal with `withSignal`, which would build a Commands instance the spy below misses.
  vi.spyOn(commands, 'withSignal').mockReturnValue(commands)
  return vi.spyOn(commands, 'run').mockImplementation(async (_program, args) => {
    const config = readFileSync(args[args.indexOf('--config') + 1]!, 'utf8')
    const method = /\/bot[^/]+\/(\w+)/.exec(config)?.[1] ?? ''
    return JSON.stringify(answers(method))
  })
}

const token = (stateDir: string): void => writeFileSync(join(stateDir, 'telegram-token'), '123456:ABC-DEF\n', { mode: 0o600 })

afterEach(() => vi.restoreAllMocks())

describe('telegram trigger', () => {
  it('makes a private message an addressed trigger on its chat thread', () => {
    const trigger = telegramTrigger(update({}), 7, 'mybot')!
    expect(trigger).toMatchObject({ id: telegramTriggerId(42, 5), source: 'telegram', threads: [{ source: 'telegram', id: '42' }],
      actor: { source: 'telegram', id: '42' }, human: true, addressed: 'direct', text: 'hello', at: new Date(1_760_000_000_000).toISOString(),
      channel: { source: 'telegram', thread: 'telegram:42', address: { chatId: '42', messageId: '5' } },
      meta: { chatId: '42', messageId: '5', fromId: '42', chatType: 'private', direct: true, mentioned: false } })
  })
  it('marks a group mention by entity or by answering the bot, and keeps other group messages unaddressed', () => {
    const mention = update({ chat: { id: -100, type: 'supergroup', title: 'Team' }, text: 'hey @mybot fix',
      entities: [{ type: 'mention', offset: 4, length: 6 }] })
    expect(telegramTrigger(mention, 7, 'mybot')).toMatchObject({ addressed: 'mention', text: 'hey @mybot fix',
      threads: [{ source: 'telegram', id: '-100' }], meta: { direct: false, mentioned: true, title: 'Team' } })
    const reply = update({ chat: { id: -100, type: 'group' }, reply_to_message: { message_id: 3, from: { id: 7, is_bot: true } } })
    expect(telegramTrigger(reply, 7, 'mybot')).toMatchObject({ addressed: 'mention' })
    const plain = update({ chat: { id: -100, type: 'group' }, text: 'nothing to see' })
    expect(telegramTrigger(plain, 7, 'mybot')!.addressed).toBeUndefined()
  })
  it('drops messages from bots, and gives a photo without a caption a readable placeholder', () => {
    expect(telegramTrigger(update({ from: { id: 7, is_bot: true } }), 7)).toBeUndefined()
    expect(telegramTrigger(update({ text: undefined, photo: [{}] }), 7)!.text).toBe('[图片]')
    expect(telegramTrigger({ update_id: 2 } as TelegramUpdate, 7)).toBeUndefined()
  })
})

describe('telegram kind', () => {
  it('validates its configuration, defaults the token file and the long-poll timeout', () => {
    expect(telegramKind.schema.parse({})).toEqual({ tokenFile: '', pollTimeoutSeconds: 25 })
    expect(telegramKind.schema.safeParse({ pollTimeoutSeconds: 1 }).success).toBe(false)
  })
  it('listens to direct messages and group mentions only', () => {
    expect(telegramKind.scope!({ meta: { direct: true } }, { tokenFile: '', pollTimeoutSeconds: 25 })).toMatchObject({ listened: true, row: 'direct' })
    expect(telegramKind.scope!({ meta: { direct: false, mentioned: true } }, { tokenFile: '', pollTimeoutSeconds: 25 })).toMatchObject({ listened: true, row: 'group' })
    expect(telegramKind.scope!({ meta: { direct: false, mentioned: false } }, { tokenFile: '', pollTimeoutSeconds: 25 })).toEqual({ listened: false, reason: 'not_addressed' })
  })
  it('declares its policy and its health entry', () => {
    expect(telegramKind.policy!.schema.parse({})).toEqual({ allowed: [] })
    expect(telegramKind.policy!.rows!({}).map(row => row.id)).toEqual(['direct', 'group'])
    expect(telegramKind.health).toEqual(['telegram'])
  })
})

describe('telegram replies', () => {
  it('splits long text below the Bot API limit, at a newline when one is close', () => {
    expect(chunks('short')).toEqual(['short'])
    const line = 'x'.repeat(3000)
    const parts = chunks(`${line}\n${line}`)
    expect(parts).toHaveLength(2)
    expect(parts[0]).toBe(`${line}\n`)
  })
  it('sends one message per part and reports a chat that can no longer take replies as gone', async () => {
    const h = host()
    token(h.stateDir)
    const sent: string[] = []
    let blocked = false
    api(h.commands, method => {
      if (method !== 'sendMessage') return { ok: true, result: {} }
      if (blocked) return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }
      sent.push('ok')
      return { ok: true, result: { message_id: 9 } }
    })
    const message = { id: 'm1', channel: { source: 'telegram', thread: 'telegram:42', address: { chatId: '42', messageId: '5' } },
      text: 'done', kind: 'reply' as const }
    expect(await sendTelegram({ commands: h.commands }, message)).toBe('sent')
    expect(sent).toHaveLength(1)
    blocked = true
    expect(await sendTelegram({ commands: h.commands }, message)).toBe('gone')
  })
})

describe('telegram polling', () => {
  it('reads updates from the stored offset, hands the trigger in, then advances it', async () => {
    const h = host()
    token(h.stateDir)
    const controller = new AbortController()
    let calls = 0
    api(h.commands, method => {
      if (method === 'getMe') return { ok: true, result: { id: 7, username: 'mybot' } }
      if (method !== 'getUpdates') return { ok: true, result: {} }
      calls += 1
      if (calls === 1) return { ok: true, result: [update({})] }
      controller.abort()
      return { ok: true, result: [] }
    })
    await runTelegram(h.ctx, controller.signal)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.receive.mock.calls[0]![0]).toMatchObject({ id: telegramTriggerId(42, 5), text: 'hello' })
    expect(h.store.get('telegram-offset')).toBe(2)
    expect(h.board.all.telegram?.state).toBe('ready')
  })
  it('waits with a paused health entry while the token file is missing', async () => {
    const h = host()
    api(h.commands, method => method === 'getMe' ? { ok: true, result: { id: 7, username: 'mybot' } } : { ok: true, result: [] })
    const controller = new AbortController()
    const running = runTelegram(h.ctx, controller.signal)
    await vi.waitFor(() => expect(h.board.all.telegram).toMatchObject({ state: 'paused', code: 'telegramTokenMissing' }))
    controller.abort()
    await running
  })
})
