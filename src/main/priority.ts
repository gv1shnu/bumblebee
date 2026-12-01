// Chat comes first. Background work (radio collection and its imports) runs at low priority
// and steps aside while a reply is being made or played:
//  - Code that runs inside background(...) is "background work". Its child processes start at
//    the lowest CPU priority and are paused (SIGSTOP) while chat is busy, then resumed.
//  - Background loops call yieldToChat() between steps, so heavy work in this process (music
//    removal, tone analysis, embeddings) waits until chat is quiet again.
// User-started imports aren't background work: the user asked for them, so they run at full speed.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ChildProcess } from 'node:child_process'
import { setPriority } from 'node:os'

const context = new AsyncLocalStorage<true>()
const paused = new Set<ChildProcess>()
const children = new Set<ChildProcess>()

// Chat stays "busy" this long after a reply comes back, while its clips load and play.
const QUIET_MS = 20_000
let active = 0
let quietAt = 0
let quietTimer: NodeJS.Timeout | undefined
let waiters: Array<() => void> = []

export const isBackground = (): boolean => context.getStore() === true
export const background = <T>(work: () => Promise<T>): Promise<T> => context.run(true, work)
export const chatBusy = (): boolean => active > 0 || Date.now() < quietAt

const signal = (child: ChildProcess, sig: NodeJS.Signals) => {
  try {
    child.kill(sig)
  } catch {
    /* already exited */
  }
}

// A child process started by background work: lowest priority, and paused while chat is busy.
// `live` children (a radio stream being recorded) aren't paused, or the stream would drop.
export function adoptBackgroundChild(child: ChildProcess, live = false): void {
  if (child.pid)
    try {
      setPriority(child.pid, 19)
    } catch {
      /* not permitted: run at normal priority */
    }
  if (live) return
  children.add(child)
  child.once('exit', () => {
    children.delete(child)
    paused.delete(child)
  })
  if (chatBusy() && process.platform !== 'win32') {
    signal(child, 'SIGSTOP')
    paused.add(child)
  }
}

// Never leave a paused child behind when the app quits.
process.once('exit', () => {
  for (const child of paused) signal(child, 'SIGCONT')
})

function settle() {
  if (chatBusy()) return
  if (process.platform !== 'win32') for (const child of paused) signal(child, 'SIGCONT')
  paused.clear()
  const ready = waiters
  waiters = []
  ready.forEach(r => r())
}

// Wrap each reply. Background children pause at once; they resume QUIET_MS after the last reply.
export async function chatTurn<T>(work: () => Promise<T>): Promise<T> {
  active++
  if (process.platform !== 'win32')
    for (const child of children)
      if (!paused.has(child)) {
        signal(child, 'SIGSTOP')
        paused.add(child)
      }
  try {
    return await work()
  } finally {
    active--
    quietAt = Date.now() + QUIET_MS
    clearTimeout(quietTimer)
    quietTimer = setTimeout(settle, QUIET_MS + 50)
  }
}

// Background work waits here while chat is busy; anything else passes straight through.
export function yieldToChat(): Promise<void> {
  if (!isBackground() || !chatBusy()) return Promise.resolve()
  return new Promise(resolve => waiters.push(resolve))
}
