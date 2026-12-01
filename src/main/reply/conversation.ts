// Short-term memory for one conversation, held in the main process only (never written to
// disk unless the user saves transcripts). Gives the model the last few exchanges, so "what
// about tomorrow?" makes sense, and lets retrieval steer away from phrases just used.
import type { Turn } from './prompt'

export interface MemoryTurn extends Turn {
  phraseKeys: string[]
  at: number
}

export class Conversation {
  private turns: MemoryTurn[] = []
  constructor(
    private readonly keep = 4,
    private readonly idleMs = 30 * 60_000
  ) {}

  // The remembered exchanges, oldest first. A long pause starts a new conversation.
  history(now = Date.now()): MemoryTurn[] {
    const last = this.turns.at(-1)
    if (last && now - last.at > this.idleMs) this.turns = []
    return [...this.turns]
  }

  add(turn: Omit<MemoryTurn, 'at'>, now = Date.now()): void {
    this.history(now)
    this.turns.push({ ...turn, at: now })
    if (this.turns.length > this.keep) this.turns.splice(0, this.turns.length - this.keep)
  }

  // Phrases used in the last n replies.
  recentPhraseKeys(n = 3, now = Date.now()): Set<string> {
    return new Set(
      this.history(now)
        .slice(-n)
        .flatMap(t => t.phraseKeys)
    )
  }

  previousInput(now = Date.now()): string | undefined {
    return this.history(now).at(-1)?.input
  }

  reset(): void {
    this.turns = []
  }
}
