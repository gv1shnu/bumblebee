// Pure prompt-building for replies: ranking the candidate phrases, laying out the numbered
// prompt, the output schema, and reading the model's answer. No I/O, so it is unit tested.

export interface Candidate {
  id: string
  phrase: string
  phraseKey: string
  quality: number
  keyword?: number // 0..1, 1 = best keyword (FTS) hit
  similarity?: number // cosine similarity to the message (and, weaker, the previous message)
  tags?: string[] // delivery tags without the "tone:" prefix, e.g. ["urgent"]
  radio?: boolean // came from a radio recording rather than the user's library
}

export interface Turn {
  input: string
  reply: string
}

// Library phrases always outrank radio ones of similar fit; radio fills gaps.
const RADIO_PENALTY = 0.15
// Phrases used in the last few replies are pushed down so Bumblebee doesn't repeat itself.
const RECENT_PENALTY = 0.35

export function candidateScore(c: Candidate, recent?: Set<string>): number {
  const q = Math.max(0, Math.min(1, c.quality))
  return (
    0.55 * (c.similarity ?? 0) +
    0.25 * (c.keyword ?? 0) +
    0.2 * q -
    (c.radio ? RADIO_PENALTY : 0) -
    (recent?.has(c.phraseKey) ? RECENT_PENALTY : 0)
  )
}

// One clip per distinct phrase (the best-scoring one), best first, capped.
export function rankCandidates(cands: Candidate[], cap: number, recent?: Set<string>): Candidate[] {
  const best = new Map<string, { c: Candidate; s: number }>()
  for (const c of cands) {
    const s = candidateScore(c, recent),
      prev = best.get(c.phrase)
    if (!prev || s > prev.s) best.set(c.phrase, { c, s })
  }
  return [...best.values()]
    .sort((a, b) => b.s - a.s)
    .slice(0, Math.max(1, cap))
    .map(x => x.c)
}

const label = (c: Pick<Candidate, 'phrase' | 'tags' | 'radio'>): string =>
  [c.phrase, ...(c.tags ?? []).map(t => `[${t}]`), ...(c.radio ? ['[radio]'] : [])].join(' ')

// Worked examples. Small lists the model can check against, showing that the answer is
// numbers, that fitting the feeling beats fitting the words, and that short is fine.
const EXAMPLES = `EXAMPLE 1
INPUT: I'm nervous about my exam tomorrow
AVAILABLE PHRASES:
1. the exam
2. don't worry
3. you're gonna be fine [calm]
4. run
5. I believe in you
REPLY: {"fragments":[2,3,5]}

EXAMPLE 2
INPUT: want to grab pizza?
AVAILABLE PHRASES:
1. I'm starving
2. no
3. let's go [excited]
4. the pizza place downtown
REPLY: {"fragments":[1,3]}

EXAMPLE 3
INPUT: someone is following me
AVAILABLE PHRASES:
1. stay calm
2. I'm on my way [urgent]
3. good morning
4. get somewhere safe [urgent]
REPLY: {"fragments":[4,2]}`

export function buildTask(
  input: string,
  cands: Array<Pick<Candidate, 'phrase' | 'tags' | 'radio'>>,
  maxFragments: number,
  history: Turn[] = [],
  invalid?: number[]
): string {
  const hasTags = cands.some(c => c.tags?.length),
    hasRadio = cands.some(c => c.radio)
  const rules = [
    'You can only speak by splicing fragments of recorded dialogue. Choose phrases from the numbered AVAILABLE PHRASES list and answer with their numbers, in the order you would say them.',
    'Prefer longer phrases over chains of single words. Match the feeling of the message more than its exact words.',
    `Answer with one to ${maxFragments} numbers. Reply with JSON only: {"fragments":[numbers]}`,
    hasTags
      ? 'Words in [brackets] describe how a line is delivered. They are not spoken. Pick a delivery that suits the message.'
      : '',
    hasRadio ? 'Phrases marked [radio] come from radio broadcasts. Use them only when nothing else fits.' : ''
  ]
    .filter(Boolean)
    .join('\n')
  const recent = history.length
    ? `\nRECENT CONVERSATION (oldest first)\n${history.map(t => `THEY SAID: ${t.input}\nYOU SAID: ${t.reply}`).join('\n')}\n`
    : ''
  return `${rules}\n\n${EXAMPLES}\n${recent}\nNOW YOUR TURN\nINPUT: ${input}\n${invalid?.length ? `NOT IN THE LIST LAST TIME: ${invalid.join(', ')}\n` : ''}AVAILABLE PHRASES:\n${cands.map((c, i) => `${i + 1}. ${label(c)}`).join('\n')}\nREPLY:`
}

// Grammar-constrained output: the model can only emit numbers that exist in the list, so a
// reply never quotes a phrase wrong, and each fragment costs a couple of tokens, not fifteen.
export const replyFormat = (n: number, maxFragments: number): object => ({
  type: 'object',
  properties: {
    fragments: {
      type: 'array',
      items: { type: 'integer', enum: Array.from({ length: n }, (_, i) => i + 1) },
      minItems: 1,
      maxItems: maxFragments
    }
  },
  required: ['fragments']
})

// Generation ceiling: a number is ~2 tokens plus separators; the schema ends the reply first.
export const replyTokens = (maxFragments: number): number => 24 + 6 * maxFragments

// Reads {"fragments":[...]} into 0-based indexes. Out-of-range numbers come back as invalid
// so the caller can retry; consecutive repeats are dropped (a stutter, not a choice).
export function parseReply(
  raw: string,
  n: number,
  maxFragments: number
): { picks: number[]; invalid: number[] } | null {
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return null
  let parsed: { fragments?: unknown }
  try {
    parsed = JSON.parse(match[0])
  } catch {
    return null
  }
  if (!Array.isArray(parsed.fragments)) return null
  const nums = parsed.fragments
    .map(x => (typeof x === 'string' ? Number(x) : x))
    .filter((x): x is number => typeof x === 'number' && Number.isInteger(x))
  const invalid = nums.filter(x => x < 1 || x > n)
  const picks = nums
    .filter(x => x >= 1 && x <= n)
    .map(x => x - 1)
    .filter((x, i, a) => i === 0 || a[i - 1] !== x)
    .slice(0, maxFragments)
  return { picks, invalid }
}
