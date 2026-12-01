import { describe, expect, it } from 'vitest'
import { buildTask, parseReply, rankCandidates, replyFormat, type Candidate } from './prompt'
import { Conversation } from './conversation'

const c = (phrase: string, patch: Partial<Candidate> = {}): Candidate => ({
  id: phrase,
  phrase,
  phraseKey: phrase,
  quality: 0.8,
  ...patch
})

describe('candidate ranking', () => {
  it('ranks by meaning ahead of keyword-only hits', () => {
    const r = rankCandidates(
      [c('the weather', { keyword: 1, similarity: 0.1 }), c("don't worry", { similarity: 0.8 })],
      10
    )
    expect(r.map(x => x.phrase)).toEqual(["don't worry", 'the weather'])
  })
  it('keeps one clip per phrase and caps the list', () => {
    const r = rankCandidates(
      [c('go', { id: 'a', quality: 0.2 }), c('go', { id: 'b', quality: 0.9 }), c('run'), c('hide')],
      2
    )
    expect(r).toHaveLength(2)
    expect(r.find(x => x.phrase === 'go')?.id).toBe('b')
  })
  it('pushes down phrases used recently and radio phrases', () => {
    const r = rankCandidates(
      [c('used', { similarity: 0.6 }), c('fresh', { similarity: 0.5 }), c('on air', { similarity: 0.6, radio: true })],
      10,
      new Set(['used'])
    )
    expect(r.map(x => x.phrase)).toEqual(['fresh', 'on air', 'used'])
  })
})

describe('prompt and output', () => {
  it('numbers the phrases and shows delivery and radio marks', () => {
    const t = buildTask('hi', [c('hello'), c('hurry', { tags: ['urgent'] }), c('this just in', { radio: true })], 4)
    expect(t).toMatch(/\n1\. hello\n2\. hurry \[urgent\]\n3\. this just in \[radio\]\nREPLY:$/)
    expect(t).toContain('[radio] come from radio')
  })
  it('includes recent conversation when there is one', () => {
    expect(buildTask('and tomorrow?', [c('yes')], 3, [{ input: 'rain today?', reply: 'yes' }])).toContain(
      'THEY SAID: rain today?\nYOU SAID: yes'
    )
    expect(buildTask('hi', [c('yes')], 3)).not.toContain('RECENT CONVERSATION')
  })
  it('constrains output to the numbers in the list', () => {
    const f = replyFormat(3, 2) as { properties: { fragments: { items: { enum: number[] }; maxItems: number } } }
    expect(f.properties.fragments.items.enum).toEqual([1, 2, 3])
    expect(f.properties.fragments.maxItems).toBe(2)
  })
  it('reads numbers back as indexes and reports out-of-range ones', () => {
    expect(parseReply('{"fragments":[2,2,1]}', 3, 6)).toEqual({ picks: [1, 0], invalid: [] })
    expect(parseReply('{"fragments":[4]}', 3, 6)).toEqual({ picks: [], invalid: [4] })
    expect(parseReply('nope', 3, 6)).toBeNull()
  })
})

describe('conversation memory', () => {
  it('keeps the last four exchanges', () => {
    const m = new Conversation()
    for (let i = 0; i < 6; i++) m.add({ input: `m${i}`, reply: 'r', phraseKeys: [`k${i}`] }, 1000 + i)
    expect(m.history(1010).map(t => t.input)).toEqual(['m2', 'm3', 'm4', 'm5'])
    expect([...m.recentPhraseKeys(3, 1010)]).toEqual(['k3', 'k4', 'k5'])
  })
  it('forgets after half an hour idle and on reset', () => {
    const m = new Conversation()
    m.add({ input: 'a', reply: 'b', phraseKeys: [] }, 0)
    expect(m.history(29 * 60_000)).toHaveLength(1)
    expect(m.history(31 * 60_000)).toHaveLength(0)
    m.add({ input: 'a', reply: 'b', phraseKeys: [] }, 0)
    m.reset()
    expect(m.history(1)).toHaveLength(0)
  })
})
