/**
 * Base sync: watches the upstream default branch, tells a person when the fork's target branch falls behind it, and merges
 * it in on request or automatically when the deployment asks. The token stays with the Source, and no worker is involved.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { key } from '../core/index.ts'
import { ATOMGIT_WEB, atomgitOf, atomgitRepoPath } from '../infra/atomgit.ts'
import { CliError } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { SOURCE } from './atomgit-trigger.ts'
import type { SourceContext } from './host.ts'

/** What the Source remembers about the upstream default branch it last examined. */
export interface BaseSync { upstream: string; upstreamBase: string; base: string; behind: number; clean: boolean; subjects: string[]; notified?: boolean; ignored?: boolean }
export type SyncResult = { status: 'up-to-date' } | { status: 'merged'; sha: string; fastForward: boolean } | { status: 'conflict' }
/** The Source settings this module reads. */
type BaseConfig = { notifyChat?: string; autoSyncBase?: boolean }
/** Runs one git command in `cwd`, in the deployment's isolated git environment. */
type Git = (args: string[], cwd: string) => Promise<string>

const UpstreamRepository = z.looseObject({ default_branch: z.string().optional() })
const Branch = z.looseObject({ commit: z.looseObject({ id: z.string() }) })
const FORK_REF = 'refs/dsh-base/fork'
const UPSTREAM_REF = 'refs/dsh-base/upstream'
const SUBJECTS = 10

const gitOf = (ctx: SourceContext): Git => (args, cwd) => ctx.commands.git(args, cwd)
/** True when a git command exited with `code`, such as `merge-base --is-ancestor` answering 1 for "no". */
const exited = (error: unknown, code: number): boolean => error instanceof CliError && error.exitCode === code
const short = (sha: string): string => sha.slice(0, 8)
function accountOf(ctx: SourceContext) {
  const resolved = ctx.deployment.atomgit
  if (!resolved) throw new Error('The AtomGit Source has no working token')
  return resolved
}
/** The bare repository the Source keeps for this fork and its upstream, under the state directory. */
function bareRepository(ctx: SourceContext): string {
  const directory = join(ctx.deployment.stateDir, 'atomgit-upstream', `${accountOf(ctx).repository.replace('/', '__')}.git`)
  mkdirSync(directory, { recursive: true })
  return directory
}
/** Whether `older` is an ancestor of `newer` in the bare repository. */
async function ancestor(git: Git, directory: string, older: string, newer: string): Promise<boolean> {
  try { await git(['merge-base', '--is-ancestor', older, newer], directory); return true }
  catch (error) { if (exited(error, 1)) return false; throw error }
}

interface Snapshot { base: string; upstream: string; upstreamBase: string; behind: number; clean: boolean; subjects: string[] }

/** Reads the target branch and the upstream default branch into the bare repository and measures how far the target branch is behind. */
async function snapshot(ctx: SourceContext): Promise<Snapshot> {
  const account = accountOf(ctx)
  const upstream = account.upstream
  if (!upstream) throw new Error('The AtomGit Source names no upstream repository')
  const repository = await atomgitOf(ctx.commands).get(UpstreamRepository, atomgitRepoPath(upstream))
  const upstreamBase = repository.default_branch
  if (!upstreamBase) throw new Error(`The upstream repository ${upstream} reports no default branch`)
  const directory = bareRepository(ctx)
  const git = gitOf(ctx)
  if (!existsSync(join(directory, 'HEAD'))) await git(['init', '--bare', '--quiet'], directory)
  await git(['fetch', '--no-tags', '--quiet', `${ATOMGIT_WEB}/${account.repository}.git`, `+refs/heads/${account.base}:${FORK_REF}`], directory)
  await git(['fetch', '--no-tags', '--quiet', `${ATOMGIT_WEB}/${upstream}.git`, `+refs/heads/${upstreamBase}:${UPSTREAM_REF}`], directory)
  const base = (await git(['rev-parse', FORK_REF], directory)).trim()
  const head = (await git(['rev-parse', UPSTREAM_REF], directory)).trim()
  if (await ancestor(git, directory, UPSTREAM_REF, FORK_REF)) return { base, upstream: head, upstreamBase, behind: 0, clean: true, subjects: [] }
  const behind = Number((await git(['rev-list', '--count', `${FORK_REF}..${UPSTREAM_REF}`], directory)).trim())
  const subjects = (await git(['log', '--format=%h %s', '-n', String(SUBJECTS), `${FORK_REF}..${UPSTREAM_REF}`], directory)).split('\n').map(line => line.trim()).filter(Boolean)
  let clean = true
  try { await git(['merge-tree', '--write-tree', FORK_REF, UPSTREAM_REF], directory) }
  catch (error) { if (exited(error, 1)) clean = false; else throw error }
  return { base, upstream: head, upstreamBase, behind, clean, subjects }
}

/**
 * Merges the upstream default branch into the fork's target branch and pushes it: a fast-forward when the target branch is
 * an ancestor of the upstream head, else a merge commit when the merge is clean. Nothing is pushed when they conflict.
 */
export async function syncBase(ctx: SourceContext): Promise<SyncResult> {
  const account = accountOf(ctx)
  const directory = bareRepository(ctx)
  const git = gitOf(ctx)
  const state = await snapshot(ctx)
  if (!state.behind) return { status: 'up-to-date' }
  if (!state.clean) return { status: 'conflict' }
  const fork = `${ATOMGIT_WEB}/${account.repository}.git`
  if (await ancestor(git, directory, FORK_REF, UPSTREAM_REF)) {
    await git(['push', '--quiet', fork, `${UPSTREAM_REF}:refs/heads/${account.base}`], directory)
    return { status: 'merged', sha: state.upstream, fastForward: true }
  }
  const tree = (await git(['merge-tree', '--write-tree', FORK_REF, UPSTREAM_REF], directory)).split('\n')[0]!.trim()
  const file = join(directory, 'BASE_MERGE_MSG')
  writeFileSync(file, `Merge upstream ${state.upstreamBase} into ${account.base}\n`)
  let sha: string
  try {
    sha = (await git(['-c', `user.name=${account.login}`, '-c', `user.email=${account.email}`, 'commit-tree', tree, '-p', state.base, '-p', state.upstream, '-F', file], directory)).trim()
  } finally { rmSync(file, { force: true }) }
  await git(['push', '--quiet', fork, `${sha}:refs/heads/${account.base}`], directory)
  return { status: 'merged', sha, fastForward: false }
}

/** Records that a person chose to leave the target branch behind this upstream head; the next upstream head is announced again. */
export function ignoreBase(ctx: SourceContext): BaseSync | undefined {
  const record = ctx.state.get(KV.atomgit.base)
  if (!record) return undefined
  const ignored = { ...record, ignored: true }
  ctx.state.set(KV.atomgit.base, ignored)
  return ignored
}

/**
 * One polling round's look at the upstream default branch: a head it has not examined is measured, and a target branch that
 * falls behind it is announced once, or merged in automatically when the deployment asks and the merge is clean.
 */
export async function watchBase(ctx: SourceContext): Promise<void> {
  const account = accountOf(ctx)
  if (!account.upstream) return
  const client = atomgitOf(ctx.commands)
  const repository = await client.get(UpstreamRepository, atomgitRepoPath(account.upstream))
  const upstreamBase = repository.default_branch
  if (!upstreamBase) return
  const head = (await client.get(Branch, atomgitRepoPath(account.upstream, `branches/${upstreamBase}`))).commit.id
  const known = ctx.state.get(KV.atomgit.base)
  let record = known?.upstream === head ? known : undefined
  if (!record) {
    const state = await snapshot(ctx)
    record = { upstream: state.upstream, upstreamBase: state.upstreamBase, base: account.base, behind: state.behind, clean: state.clean, subjects: state.subjects }
    ctx.state.set(KV.atomgit.base, record)
  }
  if (!record.behind || record.ignored || record.notified) return
  const config = ctx.config<BaseConfig>(SOURCE)
  if (config?.autoSyncBase && record.clean) {
    const result = await syncBase(ctx)
    await announce(ctx, config.notifyChat, autoText(record, result), key(KV.atomgit.base, 'auto', record.upstream))
  } else if (config?.notifyChat) await announce(ctx, config.notifyChat, reminderText(record), key(KV.atomgit.base, record.upstream))
  else return
  const current = ctx.state.get(KV.atomgit.base)
  if (current?.upstream === record.upstream) ctx.state.set(KV.atomgit.base, { ...current, notified: true })
}

/** Sends one notice to the configured Feishu chat; an idempotency key keeps a retried round from sending it twice. */
async function announce(ctx: SourceContext, chat: string | undefined, text: string, id: string): Promise<void> {
  if (!chat) return
  await ctx.commands.lark(['im', '+messages-send', '--chat-id', chat, '--markdown', text, '--idempotency-key', id])
}

function reminderText(record: BaseSync): string {
  const lines = record.subjects.map(subject => `- ${subject}`).join('\n')
  const answer = record.clean ? '能干净合入。回复"同步基线"就合入并推送；回复"先不合"这次忽略。' : '与它有冲突，需要人解。'
  return `上游 ${record.upstreamBase} 前进到 ${short(record.upstream)}，${record.base} 落后 ${record.behind} 个提交，${answer}${lines ? `\n${lines}` : ''}`
}

function autoText(record: BaseSync, result: SyncResult): string {
  if (result.status === 'merged') {
    const how = result.fastForward ? '快进' : `合并提交 ${short(result.sha)}`
    return `已自动把上游 ${record.upstreamBase}（${short(record.upstream)}）合入 ${record.base} 并推送（${how}）。`
  }
  if (result.status === 'conflict') return `上游 ${record.upstreamBase} 前进到 ${short(record.upstream)}，与 ${record.base} 有冲突，没有自动合入，需要人解。`
  return `${record.base} 已包含上游 ${record.upstreamBase} 的 ${short(record.upstream)}。`
}
