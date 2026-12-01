// Setup: this Mac's specs, the recommended models, the essential settings, and the media
// folder to import ("Tune the library").
import { useEffect, useState } from 'react'
import type { IngestProgress } from '../../shared/types'
import { useStore } from '../store'

const MODEL_SIZES: Record<string, string> = {
  'large-v3': '3.1 GB',
  'medium.en': '1.5 GB',
  'small.en': '488 MB',
  'base.en': '148 MB'
}
export function Setup() {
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
