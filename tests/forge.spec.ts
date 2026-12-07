import { describe, expect, it } from 'vitest'
import { forgeKind } from '../src/sources/forge.ts'

describe('forge', () => {
  it('takes a ticket\'s forge from its Source, and a chat Source\'s from the deployment', () => {
    // A Source that hosts code keeps its Tickets on its own pull requests, whatever else is configured.
    expect(forgeKind('github', true)).toBe('github')
    expect(forgeKind('github', false)).toBe('github')
    expect(forgeKind('atomgit', true)).toBe('atomgit')
    // A chat Source hosts no code: its work lands on the deployment's code forge, AtomGit when it is configured.
    expect(forgeKind('feishu', true)).toBe('atomgit')
    expect(forgeKind('feishu', false)).toBe('github')
  })
})
