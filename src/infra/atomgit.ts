/**
 * AtomGit (GitCode) REST client: token-scoped reads and writes against one repository.
 * The business API is Gitee v5-shaped (`/api/v5/repos/<owner>/<repo>/…`) and answers bare arrays
 * paged by `page`/`per_page`, so lists are read page by page until an empty page arrives.
 */
import { z } from 'zod'
import type { AtomgitAccount } from '../deployment.ts'
import { CliError, validItems, type Commands, type Tally } from './commands.ts'

/** Business API origin; `gitcode.com` serves the same API, but the documented host is this one. */
export const ATOMGIT_API = 'https://api.atomgit.com'
/** Web origin, used for links and notification URLs. */
export const ATOMGIT_WEB = 'https://atomgit.com'
const PREFIX = '/api/v5'
const PAGE_SIZE = 100
const MAX_PAGES = 50
const DEFAULT_TIMEOUT_MS = 30_000

export interface AtomgitOptions {
  account: AtomgitAccount
  /** API origin, so tests can answer without the network. */
  origin?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Resolved at call time so a test can stub the global `fetch` after the client exists. */
  fetch?: typeof fetch
}
/** Query values are URL-encoded; `undefined` drops the parameter. */
export type Query = Record<string, string | number | boolean | undefined>

/** AtomGit state values differ per endpoint: creation answers `opened`, reads answer `open`. */
export function normalizeState(state: string | null | undefined): 'open' | 'closed' | 'merged' {
  const value = (state ?? '').toLowerCase()
  return value === 'merged' ? 'merged' : value === 'closed' ? 'closed' : 'open'
}
/**
 * True when `text` mentions `login` as a person rather than as part of a longer name.
 * AtomGit has no structured mention field, so a mention is punctuation-delimited text.
 */
export function mentions(text: string, login: string): boolean {
  if (!login) return false
  return new RegExp(`(?:^|[^A-Za-z0-9_@])@${login.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'i').test(text)
}
const trimmed = (text: string): string => text.length > 500 ? `${text.slice(0, 500)}…` : text
/** Reads the message of an AtomGit error body, which uses `error_message` for failures and `message` for auth errors. */
function errorMessage(text: string, status: number): string {
  try {
    const body = JSON.parse(text) as { error_message?: unknown; message?: unknown }
    const message = typeof body.error_message === 'string' ? body.error_message : typeof body.message === 'string' ? body.message : ''
    if (message) return trimmed(message)
  } catch { /* A non-JSON body is reported as it is. */ }
  return trimmed(text || `HTTP ${status}`)
}

/** Path under `repos/<owner>/<repo>/` for any repository, such as the upstream one; `relative` is empty for the repository itself. */
export const atomgitRepoPath = (repository: string, relative = ''): string => `${PREFIX}/repos/${repository}${relative ? `/${relative}` : ''}`

/**
 * Calls the AtomGit REST API as the deployment's account.
 * Every non-2xx answer becomes a `CliError` carrying the HTTP status as `code`, which channels and pollers inspect
 * to tell a deleted object (404) from a retryable failure.
 */
export class Atomgit {
  constructor(private readonly options: AtomgitOptions) {}
  get account(): AtomgitAccount { return this.options.account }
  get repository(): string { return this.options.account.repository }
  private get origin(): string { return this.options.origin ?? ATOMGIT_API }
  /** Path under `repos/<owner>/<repo>/`; `relative` is empty for the repository itself. */
  repo(relative = ''): string { return atomgitRepoPath(this.repository, relative) }
  /** Path under `repos/<owner>/`; issue creation and update are owner-scoped and name the repository in the body. */
  owner(relative: string): string { return `${PREFIX}/repos/${this.repository.split('/')[0]}/${relative}` }
  private url(path: string, query: Query = {}): string {
    const search = new URLSearchParams()
    for (const [name, value] of Object.entries(query)) if (value !== undefined) search.set(name, String(value))
    const suffix = search.toString()
    return `${this.origin}${path}${suffix ? `?${suffix}` : ''}`
  }
  private signal(timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs)
    return this.options.signal ? AbortSignal.any([this.options.signal, timeout]) : timeout
  }
  private async request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', path: string, query: Query = {}, body?: unknown): Promise<string> {
    const send = this.options.fetch ?? fetch
    const response = await send(this.url(path, query), {
      method,
      signal: this.signal(),
      headers: { authorization: `Bearer ${this.options.account.token}`, accept: 'application/json', ...body === undefined ? {} : { 'content-type': 'application/json' } },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
    })
    const text = await response.text()
    if (!response.ok) throw new CliError(`AtomGit ${method} ${path} failed (${response.status}): ${errorMessage(text, response.status)}`, response.status)
    return text
  }
  /** Reads one object and validates it against `schema`. */
  async get<T>(schema: z.ZodType<T>, path: string, query: Query = {}): Promise<T> {
    return schema.parse(JSON.parse(await this.request('GET', path, query)))
  }
  /** Reads one page of a bare array; callers that need every page use `list`. */
  async page<T>(item: z.ZodType<T>, path: string, query: Query = {}, tally?: Tally): Promise<T[]> {
    return validItems(item, z.array(z.unknown()).parse(JSON.parse(await this.request('GET', path, { ...query, per_page: PAGE_SIZE }))), tally)
  }
  /** Reads every page of a bare array, skipping items `item` rejects; an empty page ends the read. */
  async list<T>(item: z.ZodType<T>, path: string, query: Query = {}, tally?: Tally): Promise<T[]> {
    const all: unknown[] = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = z.array(z.unknown()).parse(JSON.parse(await this.request('GET', path, { ...query, page, per_page: PAGE_SIZE })))
      all.push(...items)
      if (items.length === 0) break
    }
    return validItems(item, all, tally)
  }
  async post<T>(schema: z.ZodType<T>, path: string, body: unknown, query: Query = {}): Promise<T> {
    return schema.parse(JSON.parse(await this.request('POST', path, query, body)))
  }
  async patch<T>(schema: z.ZodType<T>, path: string, body: unknown, query: Query = {}): Promise<T> {
    return schema.parse(JSON.parse(await this.request('PATCH', path, query, body)))
  }
  async delete(path: string, query: Query = {}): Promise<void> { await this.request('DELETE', path, query) }
}
/** Issue and pull-request web pages, built from the repository because list and detail payloads may omit URLs. */
export const atomgitPage = (repository: string, number: number | string, pull = false): string =>
  `${ATOMGIT_WEB}/${repository}/${pull ? 'merge_requests' : 'issues'}/${number}`
/** A repository's merge-request list, where a person opens a merge request from a fork's branch. */
export const atomgitMergeRequestList = (repository: string): string => `${ATOMGIT_WEB}/${repository}/merge_requests`
/** The pre-merge ref AtomGit exposes per pull request, analogous to GitHub's `refs/pull/<n>/head`. */
export const atomgitPullHead = (number: number | string): string => `refs/merge-requests/${number}/head`
/** Client for the deployment's AtomGit account, aborting with the Commands instance (and `signal` when given). */
export function atomgitOf(commands: Commands, signal?: AbortSignal): Atomgit {
  const account = commands.deployment.atomgit
  if (!account) throw new Error('The AtomGit Source has no working token')
  return new Atomgit({ account, signal: signal ? AbortSignal.any([commands.signal, signal]) : commands.signal })
}
