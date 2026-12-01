// Reply quality check: runs 50 fixed messages through the real reply pipeline against your
// library and the local model, and reports how often the model answered (vs. falling back),
// how long replies took, and what it said. Run it before and after a prompt or model change.
//   npm run eval -- [--model qwen3:4b-instruct] [--cap 100] [--fast] [--out results.json]
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CorpusDb } from '../src/main/library/db'
import { generateReply } from '../src/main/reply/reply'
import type { Settings } from '../src/shared/types'

const MESSAGES = [
  'hello',
  'good morning',
  'how are you?',
  'I miss you',
  'I am scared',
  'are you there?',
  'what should I do?',
  'thank you',
  'I passed my exam!',
  'my dog died today',
  "I can't sleep",
  'where are you going?',
  'do you trust me?',
  'we need to run',
  'someone is following me',
  'tell me a joke',
  "I'm bored",
  'want to grab pizza?',
  "it's raining again",
  'happy birthday',
  'I got the job',
  'I lost my keys',
  'can you keep a secret?',
  "what's your name?",
  'goodbye',
  'see you tomorrow',
  "I'm so tired",
  'that was amazing',
  "I'm sorry",
  'I forgive you',
  "let's go on an adventure",
  'stay with me',
  "I don't feel well",
  "the car won't start",
  'turn left here',
  'is it going to be okay?',
  'I need help',
  'be quiet',
  'what time is it?',
  'I love you',
  "you're my best friend",
  "they're coming",
  'hide!',
  "that's not fair",
  'I did it',
  'say something',
  'are you angry with me?',
  "let's celebrate",
  "I'm home",
  'good night'
]

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const overrides: Partial<Settings> = { replyMode: 'llm', rememberConversation: false }
if (arg('model')) overrides.chatModel = arg('model')!
if (arg('cap')) overrides.phraseCap = Number(arg('cap'))
if (process.argv.includes('--fast')) overrides.replySpeed = 'fast'

const userData = process.env.BUMBLEBEE_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'bumblebee-radio')
const corpus = new CorpusDb(join(userData, 'corpus.db'))
const results: Array<{ input: string; reply: string; fragments: number; model: string; ms: number }> = []
for (const input of MESSAGES) {
  const t = performance.now()
  const r = await generateReply(corpus.db, input, { convo: null, overrides })
  const ms = Math.round(performance.now() - t)
  results.push({ input, reply: r.reply, fragments: r.fragments.length, model: r.model, ms })
  console.log(`${String(ms).padStart(6)} ms  ${r.model === 'local' ? 'FALLBACK' : 'model   '}  ${input}  →  ${r.reply}`)
}
const answered = results.filter(r => r.model !== 'local'),
  times = answered.map(r => r.ms).sort((a, b) => a - b)
const pct = (p: number): number => times[Math.min(times.length - 1, Math.floor(p * times.length))] ?? 0
console.log(`\nanswered by the model: ${answered.length}/${results.length}`)
console.log(`reply time: median ${pct(0.5)} ms, 90th percentile ${pct(0.9)} ms`)
console.log(
  `fragments per reply: ${(answered.reduce((a, r) => a + r.fragments, 0) / Math.max(1, answered.length)).toFixed(1)}`
)
const out = arg('out')
if (out) writeFileSync(out, JSON.stringify({ overrides, results }, null, 2))
corpus.db.close()
