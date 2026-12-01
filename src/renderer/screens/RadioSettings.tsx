import { useEffect, useState } from 'react'
import type { RadioStation, RadioStatus, Settings } from '../../shared/types'
import { useStore } from '../store'

// Library → Radio: radio as a fallback vocabulary. Off by default. Old-time radio from the
// Internet Archive (public domain) and live stations the user picks.
export function RadioSettings({ settings }: { settings: Settings }) {
  const [status, setStatus] = useState<RadioStatus>()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<RadioStation[]>()
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState<string>()
  const stations = settings.radioStations ?? []

  useEffect(() => {
    let live = true
    const poll = async () => {
      try {
        const s = await window.bridge.radio.status()
        if (live) setStatus(s)
      } catch {
        /* ignore */
      }
    }
    void poll()
    const timer = setInterval(poll, 5000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])

  const set = async (patch: Partial<Settings>) =>
    useStore.setState({ settings: await window.bridge.settings.set(patch) })
  const search = async () => {
    setSearching(true)
    setError(undefined)
    try {
      setResults(await window.bridge.radio.search(query))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSearching(false)
    }
  }

  return (
    <section className="settings radio-settings">
      <p className="lede">
        When a reply needs a phrase your library doesn't have, Bumblebee can reach for radio. Your own films and shows
        always come first.
      </p>
      <label>
        <input
          type="checkbox"
          checked={!!settings.radioEnabled}
          onChange={e => void set({ radioEnabled: e.target.checked })}
        />{' '}
        Use radio as a fallback vocabulary
      </label>
      <label>
        <input
          type="checkbox"
          checked={settings.radioArchive !== false}
          onChange={e => void set({ radioArchive: e.target.checked })}
        />{' '}
        Old-time radio from the Internet Archive (public-domain recordings only)
      </label>
      <label>
        Listening per day
        <input
          type="number"
          min="5"
          max="600"
          step="5"
          defaultValue={settings.radioDailyMinutes}
          onChange={e => void set({ radioDailyMinutes: Number(e.target.value) || 60 })}
        />
        <small>minutes recorded or downloaded each day</small>
      </label>
      <label>
        Storage cap
        <input
          type="number"
          min="0.5"
          max="50"
          step="0.5"
          defaultValue={settings.radioMaxGB}
          onChange={e => void set({ radioMaxGB: Number(e.target.value) || 2 })}
        />
        <small>GB of radio clips; the oldest go first. Live recordings are deleted after 30 days.</small>
      </label>

      <h2>Live stations</h2>
      <p className="lede">
        Recorded in five-minute pieces. Music-heavy pieces and repeated adverts are dropped. Live radio clips play in
        replies but are never exported.
      </p>
      {stations.length ? (
        stations.map(s => (
          <article key={s.id}>
            <div>
              <b>{s.name}</b>
              <small>{[s.country, s.tags].filter(Boolean).join(' · ')}</small>
            </div>
            <button onClick={() => void set({ radioStations: stations.filter(x => x.id !== s.id) })}>REMOVE</button>
          </article>
        ))
      ) : (
        <small>No live stations. Search for talk, news or drama stations below.</small>
      )}
      <form
        onSubmit={e => {
          e.preventDefault()
          void search()
        }}
      >
        <input
          value={query}
          placeholder="Station name, or leave empty for popular talk stations"
          onChange={e => setQuery(e.target.value)}
        />
        <button disabled={searching}>{searching ? 'SEARCHING…' : 'SEARCH'}</button>
      </form>
      {error && <small className="gate">{error}</small>}
      {results?.map(r => (
        <article key={r.id}>
          <div>
            <b>{r.name}</b>
            <small>{[r.country, r.tags].filter(Boolean).join(' · ')}</small>
          </div>
          {stations.some(s => s.id === r.id) ? (
            <em>ADDED</em>
          ) : (
            <button onClick={() => void set({ radioStations: [...stations, r] })}>ADD</button>
          )}
        </article>
      ))}

      <h2>Status</h2>
      {status && (
        <p className="lede">
          {status.todayMinutes} of {status.budgetMinutes} min today · {status.sources} recordings ·{' '}
          {status.clips.toLocaleString()} clips · {status.storageMB} of {status.capMB} MB
          {status.busy && (
            <>
              <br />
              Now: {status.busy}
            </>
          )}
          {status.lastError && (
            <>
              <br />
              Last problem: {status.lastError}
            </>
          )}
        </p>
      )}
      <div>
        <button disabled={!!status?.busy} onClick={() => void window.bridge.radio.collectNow()}>
          COLLECT NOW
        </button>
        <button
          onClick={async () => {
            await window.bridge.radio.clear()
            useStore.setState({
              sources: await window.bridge.corpus.sources(),
              stats: await window.bridge.corpus.stats()
            })
          }}
        >
          DELETE ALL RADIO
        </button>
      </div>
    </section>
  )
}
