// Library: sources, saved replies (with replay), settings, radio and clip review.
import { useEffect, useMemo, useState } from 'react'
import { RadioEngine } from '../audio/engine'
import { matchText } from '../audio/matcher'
import { useStore } from '../store'
import { RadioSettings } from './RadioSettings'

export function Library() {
  const { stats, sources, history, settings, machine, refresh } = useStore()
  const [tab, setTab] = useState<'sources' | 'history' | 'settings' | 'review' | 'radio'>('sources')
  const [clip, setClip] = useState<any>()
  const next = async () => setClip(await window.bridge.review.next({ untaggedOnly: true }))
  const engine = useMemo(() => new RadioEngine(), [])
  const [playing, setPlaying] = useState<string>()
  useEffect(
    () => () => {
      void engine.stop()
    },
    [engine]
  )
  // Replays a saved reply: the same text re-matched to clips, with its saved seed, so the static and filter sound as they did.
  const replay = async (h: { id: string; reply: string; seed: number }) => {
    if (playing === h.id) {
      await engine.stop()
      setPlaying(undefined)
      return
    }
    setPlaying(h.id)
    try {
      const segs = await matchText(h.reply)
      const end = await engine.play(segs, h.seed)
      setTimeout(
        () => setPlaying(p => (p === h.id ? undefined : p)),
        Math.max(0, (end - engine.ctx.currentTime) * 1000) + 200
      )
    } catch (e) {
      console.warn('replay failed', e)
      setPlaying(undefined)
    }
  }
  return (
    <main className="library">
      <p className="eyebrow">ARCHIVE</p>
      <h1>Signal library</h1>
      <section className="stats">
        <div>
          <b>{stats?.clipCount ?? 0}</b>
          <span>CLIPS</span>
        </div>
        <div>
          <b>{stats?.phraseCount ?? 0}</b>
          <span>PHRASES</span>
        </div>
        <div>
          <b>{stats?.sourceCount ?? 0}</b>
          <span>SOURCES</span>
        </div>
        <div>
          <b>{stats?.hours.toFixed(1) ?? 0}</b>
          <span>HOURS</span>
        </div>
      </section>
      <nav className="tabs">
        {(['sources', 'history', 'settings', 'review', 'radio'] as const).map(t => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      {tab === 'sources' && (
        <section className="list">
          {sources.map(s => (
            <article>
              <span>{s.label}</span>
              <div>
                <b>{s.title}</b>
                <small>
                  {s.kind.toUpperCase()} · {s.era || 'UNKNOWN ERA'}
                </small>
              </div>
            </article>
          ))}
          <button
            onClick={async () => {
              if (await window.bridge.corpus.reset()) await refresh()
            }}
          >
            Reset library
          </button>
        </section>
      )}
      {tab === 'history' && (
        <section className="list">
          {history.map(h => (
            <article key={h.id}>
              <span>{new Date(h.createdAt).toLocaleDateString()}</span>
              <div>
                <b>{h.reply}</b>
                <small>{h.input}</small>
              </div>
              <button onClick={() => void replay(h)}>{playing === h.id ? 'STOP' : '↻ REPLAY'}</button>
              <button
                onClick={async () => {
                  await window.bridge.history.remove(h.id)
                  await refresh()
                }}
              >
                DELETE
              </button>
            </article>
          ))}
        </section>
      )}
      {tab === 'settings' && settings && (
        <section className="settings">
          <label>
            Reply model
            <input
              value={settings.chatModel}
              onChange={e => window.bridge.settings.set({ chatModel: e.target.value })}
            />
          </label>
          <label>
            Whisper model
            <input
              value={settings.whisperModel}
              onChange={e => window.bridge.settings.set({ whisperModel: e.target.value })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              defaultChecked={settings.saveTranscripts}
              onChange={e => window.bridge.settings.set({ saveTranscripts: e.target.checked })}
            />{' '}
            Save transcripts
          </label>
          <label>
            <input
              type="checkbox"
              defaultChecked={settings.exportSrt}
              onChange={e => window.bridge.settings.set({ exportSrt: e.target.checked })}
            />{' '}
            Export SRT sidecar
          </label>
          <label>
            <input
              type="checkbox"
              defaultChecked={settings.persona !== false}
              onChange={e => window.bridge.settings.set({ persona: e.target.checked })}
            />{' '}
            Bumblebee persona pre-prompt
          </label>
          <label>
            Context length
            <input
              type="number"
              min="0"
              step="512"
              defaultValue={settings.contextLength}
              onChange={e => window.bridge.settings.set({ contextLength: Number(e.target.value) || 0 })}
            />
            <small>0 = auto ({machine?.recommendedContext ?? '—'} tokens for this Mac)</small>
          </label>
          <label>
            Keep model loaded
            <input
              type="number"
              min="0"
              step="1"
              defaultValue={settings.keepAlive}
              onChange={e => window.bridge.settings.set({ keepAlive: Number(e.target.value) || 0 })}
            />
            <small>minutes held in memory between replies</small>
          </label>
          <label>
            Max fragments
            <input
              type="number"
              min="1"
              max="12"
              step="1"
              defaultValue={settings.maxFragments ?? 6}
              onChange={e => window.bridge.settings.set({ maxFragments: Number(e.target.value) || 6 })}
            />
            <small>clips per reply (1–12); more means longer, slower replies</small>
          </label>
          <label>
            Reply speed
            <select
              defaultValue={settings.replySpeed ?? 'balanced'}
              onChange={e => window.bridge.settings.set({ replySpeed: e.target.value as 'balanced' | 'fast' })}
            >
              <option value="balanced">Quality</option>
              <option value="fast">Fast</option>
            </select>
            <small>used when no reply model is set</small>
          </label>
          <label>
            Phrases offered
            <input
              type="number"
              min="20"
              max="300"
              step="10"
              defaultValue={settings.phraseCap ?? 100}
              onChange={e => window.bridge.settings.set({ phraseCap: Number(e.target.value) || 100 })}
            />
            <small>candidates shown to the model per reply; fewer is faster</small>
          </label>
          <label>
            <input
              type="checkbox"
              defaultChecked={settings.rememberConversation !== false}
              onChange={e => window.bridge.settings.set({ rememberConversation: e.target.checked })}
            />{' '}
            Remember the last few messages
          </label>
          <label>
            <input
              type="checkbox"
              defaultChecked={settings.cleanDialogue !== false}
              onChange={e => window.bridge.settings.set({ cleanDialogue: e.target.checked })}
            />{' '}
            Clean up dialogue at import
          </label>
          <label>
            <input
              type="checkbox"
              defaultChecked={settings.talkShortcut !== false}
              onChange={e => window.bridge.settings.set({ talkShortcut: e.target.checked })}
            />{' '}
            ⌥Space talks to Bumblebee from any app
          </label>
        </section>
      )}
      {tab === 'radio' && settings && <RadioSettings settings={settings} />}
      {tab === 'review' && (
        <section className="review">
          {clip ? (
            <>
              <p>“{clip.phrase}”</p>
              <small>
                {clip.sourceId} · quality {clip.quality.toFixed(2)}
                {clip.tags?.length ? ` · ${clip.tags.join(', ')}` : ''}
              </small>
              <div>
                <button
                  onClick={async () => {
                    await window.bridge.review.tag(clip.id, ['approved'])
                    await next()
                  }}
                >
                  APPROVE
                </button>
                <button
                  onClick={async () => {
                    await window.bridge.review.reject(clip.id)
                    await next()
                  }}
                >
                  REJECT
                </button>
              </div>
            </>
          ) : (
            <button onClick={next}>START REVIEW</button>
          )}
        </section>
      )}
    </main>
  )
}
