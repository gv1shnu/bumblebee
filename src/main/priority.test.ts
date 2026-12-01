import { afterEach, describe, expect, it, vi } from 'vitest'
import { background, chatBusy, chatTurn, yieldToChat } from './priority'

describe('chat priority', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('lets work through when chat is quiet', async () => {
    expect(chatBusy()).toBe(false)
    await background(() => yieldToChat())
  })

  it('holds background work until chat has been quiet for a while', async () => {
    vi.useFakeTimers()
    await chatTurn(async () => 'reply')
    expect(chatBusy()).toBe(true)

    let resumed = false
    const waiting = background(async () => {
      await yieldToChat()
      resumed = true
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(resumed).toBe(false)

    // Chat work itself is never held back.
    await yieldToChat()

    await vi.advanceTimersByTimeAsync(11_000)
    await waiting
    expect(resumed).toBe(true)
    expect(chatBusy()).toBe(false)
  })
})
