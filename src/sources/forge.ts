/** The code-hosting side of a Ticket: the account its work lands on, and the merge-request rules that bind and observe it. */
export interface Forge {
  /** The Source kind the work comes from, such as `github` or `atomgit`. */
  readonly source: string
  /** The account workers act as on this forge. */
  readonly login: string
  /** Reads the merge request a worker reported so its ownership can be checked before it is bound. */
  readPull(number: number, signal?: AbortSignal): Promise<object>
  /** Binds it to the ticket, or explains why it may not be. */
  claimPull(ticketId: string, pull: object): string | undefined
}
/** Resolves the forge a Ticket's work happens on, by the Source kind its origin Trigger names. */
export type ForgeOf = (source: string) => Forge | undefined
/**
 * The forge a Ticket's work lands on. A Source that hosts code reports its own pull requests, so its Tickets stay there.
 * A chat Source hosts none: its work lands on the deployment's code forge, which is AtomGit when it is configured, because
 * the prepare command sends every Source but GitHub there; otherwise GitHub.
 */
export function forgeKind(source: string, atomgitConfigured: boolean): 'github' | 'atomgit' {
  if (source === 'atomgit' || (source !== 'github' && atomgitConfigured)) return 'atomgit'
  return 'github'
}
