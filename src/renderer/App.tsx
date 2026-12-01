import { useEffect, useMemo, useState } from 'react'
import type { IngestProgress } from '../shared/types'
import { RadioEngine } from './audio/engine'
import { matchText } from './audio/matcher'
import { useStore } from './store'
import { DeviceRadio } from './screens/RadioScreen'
import { RadioSettings } from './screens/RadioSettings'

const MODEL_SIZES: Record<string, string> = {
  'large-v3': '3.1 GB',
  'medium.en': '1.5 GB',
  'small.en': '488 MB',
  'base.en': '148 MB'
}
function Setup() {
  const { machine, settings, refresh } = useStore()
  const [folder, setFolder] = useState(settings?.mediaFolders[0] ?? '')
  const [progress, setProgress] = useState<IngestProgress>()
  const [pull, setPull] = useState<{ name: string; pct: number }>()
  useEffect(() => window.bridge.ingest.onProgress(setProgress), [])
  useEffect(() => window.bridge.setup.onPullProgress(setPull), [])
  useEffect(() => {
    if (pull && pull.pct >= 100) void refresh()
  }, [pull?.pct, refresh])
  if (!machine) return null
  const chosenWhisper = settings?.whisperModel || machine.recommendedWhisper
  const whisperReady = machine.whisperModels.includes(chosenWhisper)
  const binariesReady = machine.hasFfmpeg && machine.hasWhisper
  const ready = !!folder && binariesReady && whisperReady
  const choose = async () => {
    const f = await window.bridge.ingest.pickFolder()
    if (f) setFolder(f)
  }
  const tuning = !!progress && progress.stage !== 'done' && progress.stage !== 'error'
  const reset = async () => {
    if (await window.bridge.corpus.reset()) {
      setProgress(undefined)
      await refresh()
    }
  }
  const ingest = async () => {
    if (!ready) return
    await window.bridge.settings.set({
      mediaFolders: [folder],
      ...(settings?.whisperModel ? {} : { whisperModel: machine.recommendedWhisper }),
      ...(settings?.chatModel ? {} : { chatModel: machine.recommendedChat })
    })
    await window.bridge.ingest.start([folder])
  }
  return (
    <main className="setup">
      <p className="eyebrow">SIGNAL CALIBRATION</p>
      <h1>Build your voice</h1>
      <p className="lede">
        Everything stays on this Mac. Set your essentials, install the models for your Mac, then point the receiver at
        films and television you own.
      </p>
      <section className="machine">
        <div>
          <span>CHIP</span>
          <b>{machine.chip}</b>
        </div>
        <div>
          <span>MEMORY</span>
          <b>{machine.ramGB} GB</b>
        </div>
        <div>
          <span>CORES</span>
          <b>{machine.cores}</b>
        </div>
      </section>
      <section className="checks">
        {[
          ['ffmpeg', machine.hasFfmpeg],
          ['whisper-cli', machine.hasWhisper],
          ['ollama', machine.hasOllama]
        ].map(([n, ok]) => (
          <div key={String(n)}>
            <i className={ok ? 'ok' : 'bad'} />
            {n}
            <small>{ok ? 'ready' : 'not found'}</small>
          </div>
        ))}
      </section>
      <section className="models">
        <h2>Recommended models</h2>
        <div>
          <b>Speech · {machine.recommendedWhisper}</b>
          <span>{MODEL_SIZES[machine.recommendedWhisper]} download</span>
          {machine.whisperModels.includes(machine.recommendedWhisper) ? (
            <em>INSTALLED</em>
          ) : (
            <button
              onClick={() => {
                void window.bridge.settings.set({ whisperModel: machine.recommendedWhisper })
                window.bridge.setup.pullWhisper(machine.recommendedWhisper)
              }}
            >
              Pull model
            </button>
          )}
        </div>
        <div>
          <b>Reply · {machine.recommendedChat}</b>
          <span>{machine.recommendedChatSizeGB} GB download</span>
          {machine.ollamaModels.includes(machine.recommendedChat) ? (
            <em>INSTALLED</em>
          ) : (
            <button
              onClick={() => {
                void window.bridge.settings.set({ chatModel: machine.recommendedChat })
                window.bridge.setup.pullOllama(machine.recommendedChat)
              }}
            >
              Pull model
            </button>
          )}
        </div>
        <div>
          <b>Search · {machine.embedModel}</b>
          <span>274 MB download</span>
          {machine.ollamaModels.includes(machine.embedModel) ? (
            <em>INSTALLED</em>
          ) : (
            <button onClick={() => window.bridge.setup.pullOllama(machine.embedModel)}>Pull model</button>
          )}
        </div>
        <div>
          <b>Dialogue cleanup · {machine.vocalModel.name}</b>
          <span>{machine.vocalModel.sizeMB} MB download · removes music under speech at import</span>
          {machine.vocalModel.installed ? (
            <em>INSTALLED</em>
          ) : (
            <button onClick={() => window.bridge.setup.pullVocal()}>Pull model</button>
          )}
        </div>
        {pull && pull.pct < 100 && (
          <div className="ingest">
            <progress value={pull.pct} max="100" />
            <span>
              {pull.name} · {pull.pct}%
            </span>
          </div>
        )}
      </section>
      <section className="settings">
        <h2>Essentials</h2>
        <label>
          Reply mode
          <select
            defaultValue={settings?.replyMode ?? 'llm'}
            onChange={e => window.bridge.settings.set({ replyMode: e.target.value as 'llm' | 'local' })}
          >
            <option value="llm">LLM · Ollama</option>
            <option value="local">Local · no model</option>
          </select>
        </label>
        <label>
          Reply speed
          <select
            defaultValue={settings?.replySpeed ?? 'balanced'}
            onChange={async e => {
              const settings = await window.bridge.settings.set({ replySpeed: e.target.value as 'balanced' | 'fast' })
              useStore.setState({ settings, machine: await window.bridge.setup.detect() })
            }}
          >
            <option value="balanced">Quality · up to ~25 s a reply</option>
            <option value="fast">Fast · up to ~8 s a reply</option>
          </select>
          <small>picks the recommended reply model for this Mac</small>
        </label>
        <label>
          Reply model
          <input
            defaultValue={settings?.chatModel || machine.recommendedChat}
            onChange={e => window.bridge.settings.set({ chatModel: e.target.value })}
          />
        </label>
        <label>
          Context length
          <input
            type="number"
            min="0"
            step="512"
            defaultValue={settings?.contextLength ?? 0}
            onChange={e => window.bridge.settings.set({ contextLength: Number(e.target.value) || 0 })}
          />
          <small>0 = auto ({machine.recommendedContext} tokens for this Mac)</small>
        </label>
        <label>
          Keep model loaded
          <input
            type="number"
            min="0"
            step="1"
            defaultValue={settings?.keepAlive ?? 30}
            onChange={e => window.bridge.settings.set({ keepAlive: Number(e.target.value) || 0 })}
          />
          <small>minutes held in memory</small>
        </label>
        <label>
          Max fragments
          <input
            type="number"
            min="1"
            max="12"
            step="1"
            defaultValue={settings?.maxFragments ?? 6}
            onChange={e => window.bridge.settings.set({ maxFragments: Number(e.target.value) || 6 })}
          />
          <small>clips per reply (1–12); more means longer, slower replies</small>
        </label>
        <label>
          <input
            type="checkbox"
            defaultChecked={settings?.persona !== false}
            onChange={e => window.bridge.settings.set({ persona: e.target.checked })}
          />{' '}
          Bumblebee persona pre-prompt
        </label>
        <label>
          <input
            type="checkbox"
            defaultChecked={settings?.cleanDialogue !== false}
            onChange={e => window.bridge.settings.set({ cleanDialogue: e.target.checked })}
          />{' '}
          Clean up dialogue (remove background music at import; slower import)
        </label>
        <label>
          <input
            type="checkbox"
            defaultChecked={settings?.rememberConversation !== false}
            onChange={e => window.bridge.settings.set({ rememberConversation: e.target.checked })}
          />{' '}
          Remember the last few messages
        </label>
      </section>
      <section className="folder">
        <h2>Media library</h2>
        <button className="path" onClick={choose}>
          {folder || 'Choose a folder…'}
        </button>
        <button className="primary" disabled={!ready || tuning} onClick={ingest}>
          Tune the library
        </button>
        <button disabled={tuning} onClick={reset}>
          Reset library
        </button>
        {folder && !ready && (
          <small className="gate">
            {!binariesReady
              ? 'Install ffmpeg and whisper-cli to continue'
              : `Pull the ${chosenWhisper} speech model to continue`}
          </small>
        )}
        {progress && (
          <div className="ingest">
            <progress value={progress.pct} max="100" />
            <span>{progress.message}</span>
          </div>
        )}
      </section>
      {progress?.stage === 'done' && (
        <button className="primary" onClick={refresh}>
          Enter radio
        </button>
      )}
    </main>
  )
}

function Library() {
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
export default function App() {
  const { route, setRoute, refresh, sources, stats } = useStore()
  useEffect(() => {
    void refresh()
  }, [refresh])
  return (
    <div className="device-shell">
      <nav className="service-nav" aria-label="Device controls">
        {(['radio', 'library', 'setup'] as const).map(r => (
          <button key={r} className={route === r ? 'active' : ''} onClick={() => setRoute(r)}>
            {r}
          </button>
        ))}
      </nav>
      <div className="route-view">
        {route === 'setup' ? (
          <Setup />
        ) : route === 'library' ? (
          <Library />
        ) : (
          <DeviceRadio sources={sources} stats={stats} />
        )}
      </div>
      <footer className="credits">
        <a
          className="gh"
          href="https://github.com/gv1shnu/bumblebee"
          target="_blank"
          rel="noreferrer"
          aria-label="View source on GitHub"
        >
          <svg viewBox="0 0 16 16" width="17" height="17" fill="currentColor" aria-hidden="true">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
          </svg>
        </a>
        <a className="by" href="https://vishnugandarapu.in" target="_blank" rel="noreferrer">
          Transformed By Vishnu Gandarapu.
        </a>
      </footer>
    </div>
  )
}
