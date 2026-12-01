// Every request the renderer can make goes through here (the channel list is in shared/ipc.ts).
import { app, dialog, ipcMain, systemPreferences } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC } from '../shared/ipc'
import type { Utterance } from '../shared/types'
import type { CorpusDb } from './library/db'
import type { Ingestor } from './import/ingest'
import { pullModel } from './models/ollama'
import { detect, pullVocalModel, pullWhisper } from './models/setup'
import { searchStations, type RadioCollector } from './radio/radio'
import { conversation, generateReply } from './reply/reply'
import { transcribeVoice } from './reply/voice'
import { applyTalkShortcut } from './tray'
import { getWindow, send } from './window'
import { background, chatTurn } from './priority'

export interface AppContext {
  userData: string
  corpus: CorpusDb
  ingestor: Ingestor
  radio: RadioCollector
}

export function registerIpc({ userData, corpus, ingestor, radio }: AppContext): void {
  // Library: stats, sources, clip audio and the sound effects
  ipcMain.handle(IPC.stats, () => corpus.stats())
  ipcMain.handle(IPC.sources, () => corpus.sources())
  ipcMain.handle(IPC.lookup, (_, k) => corpus.lookup(k))
  ipcMain.handle(IPC.clipAudio, async (_, id) => {
    const r = corpus.db.prepare('SELECT file FROM clips WHERE id=? AND rejected=0').get(id) as
      | { file: string }
      | undefined
    if (!r) throw new Error('Clip not found')
    const b = await readFile(r.file)
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
  })
  ipcMain.handle(IPC.fxAudio, async (_, name) => {
    if (!['staticShort', 'staticLong', 'sweep', 'bed'].includes(name)) throw new Error('Invalid effect')
    const b = await readFile(join(userData, 'fx', `${name}.wav`))
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
  })

  // Replies
  ipcMain.handle(IPC.generate, async (_, input) => {
    if (typeof input !== 'string' || !input.trim()) throw new Error('Message required')
    // Background radio work pauses for the reply and while it plays (priority.ts).
    const result = await chatTurn(() => generateReply(corpus.db, input.slice(0, 2000)))
    // An empty reply (no clips to say it with) isn't worth keeping in History.
    if (corpus.settings().saveTranscripts && result.fragments.length) {
      const u = {
        id: randomUUID(),
        input,
        reply: result.reply,
        fragments: JSON.stringify(result.fragments),
        seed: result.seed,
        model: result.model,
        createdAt: new Date().toISOString()
      }
      corpus.db.prepare('INSERT INTO utterances VALUES(@id,@input,@reply,@fragments,@seed,@model,@createdAt)').run(u)
    }
    return result
  })
  ipcMain.handle(IPC.conversationReset, () => conversation.reset())

  // Library maintenance and import
  ipcMain.handle(IPC.resetLibrary, async () => {
    const { response } = await dialog.showMessageBox(getWindow()!, {
      type: 'warning',
      buttons: ['Cancel', 'Reset Library'],
      defaultId: 0,
      cancelId: 0,
      message: 'Reset the library?',
      detail:
        'This removes every clip, source and saved reply. Your media files, settings and downloaded models are kept, and tuning the same media again reuses its saved transcripts.'
    })
    if (response !== 1) return false
    corpus.resetLibrary()
    await rm(join(userData, 'clips'), { recursive: true, force: true })
    return true
  })
  ipcMain.handle(IPC.pickFolder, async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle(IPC.startIngest, (_, f) => ingestor.start(f))
  ipcMain.handle(IPC.cancelIngest, (_, id) => ingestor.cancel(id))

  // Saved replies
  ipcMain.handle(IPC.historyList, (_, l, o) => corpus.history(l, o))
  ipcMain.handle(IPC.historySave, (_, u: Omit<Utterance, 'id' | 'createdAt'>) => {
    const row = { ...u, id: randomUUID(), createdAt: new Date().toISOString() }
    corpus.db
      .prepare('INSERT INTO utterances VALUES(?,?,?,?,?,?,?)')
      .run(row.id, row.input, row.reply, JSON.stringify(row.fragments), row.seed, row.model, row.createdAt)
    return row
  })
  ipcMain.handle(IPC.historyRemove, (_, id) => corpus.db.prepare('DELETE FROM utterances WHERE id=?').run(id))
  ipcMain.handle(IPC.historyClear, () => corpus.db.prepare('DELETE FROM utterances').run())

  // Settings
  ipcMain.handle(IPC.settingsGet, () => corpus.settings())
  ipcMain.handle(IPC.settingsSet, (_, p) => {
    const s = corpus.setSettings(p)
    if ('talkShortcut' in (p ?? {})) applyTalkShortcut(s.talkShortcut)
    return s
  })
  ipcMain.handle(IPC.pickExport, async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })

  // Radio
  ipcMain.handle(IPC.radioSearch, (_, q) => searchStations(String(q ?? '').slice(0, 100)))
  ipcMain.handle(IPC.radioStatus, () => radio.status())
  ipcMain.handle(IPC.radioCollect, () => background(() => radio.tick(true)))
  ipcMain.handle(IPC.radioClear, async () => {
    await radio.clear()
  })

  // Push-to-talk
  ipcMain.handle(
    IPC.voicePermission,
    async () =>
      process.platform !== 'darwin' ||
      systemPreferences.getMediaAccessStatus('microphone') === 'granted' ||
      (await systemPreferences.askForMediaAccess('microphone'))
  )
  ipcMain.handle(IPC.voiceTranscribe, (_, wav: ArrayBuffer) =>
    chatTurn(() => transcribeVoice(userData, wav, corpus.settings().whisperModel))
  )

  // Setup: machine detection and model downloads
  ipcMain.handle(IPC.detect, () => detect(userData, corpus.settings().replySpeed))
  ipcMain.handle(IPC.pullWhisper, (_, m) => pullWhisper(userData, m, pct => send(IPC.pullProgress, { name: m, pct })))
  ipcMain.handle(IPC.pullVocal, () =>
    pullVocalModel(userData, pct => send(IPC.pullProgress, { name: 'dialogue cleanup', pct }))
  )
  ipcMain.handle(IPC.pullOllama, (_, m) => pullModel(m, pct => send(IPC.pullProgress, { name: m, pct })))

  // Review
  ipcMain.handle(IPC.reviewNext, (_, filter) => {
    let sql = 'SELECT id,phrase,dur,sourceId,quality,phones FROM clips c WHERE rejected=0',
      args: unknown[] = []
    if (filter?.sourceId) {
      sql += ' AND sourceId=?'
      args.push(filter.sourceId)
    }
    if (filter?.untaggedOnly)
      sql += " AND NOT EXISTS(SELECT 1 FROM clip_tags t WHERE t.clipId=c.id AND t.tag NOT LIKE 'tone:%')"
    sql += ' ORDER BY quality ASC LIMIT 1'
    const clip = corpus.db.prepare(sql).get(...args) as { id: string } | undefined
    if (!clip) return null
    return {
      ...clip,
      tags: (
        corpus.db.prepare("SELECT tag FROM clip_tags WHERE clipId=? AND tag LIKE 'tone:%'").all(clip.id) as Array<{
          tag: string
        }>
      ).map(t => t.tag.slice(5))
    }
  })
  ipcMain.handle(IPC.reviewTag, (_, id, tags: string[]) =>
    corpus.db.transaction(() => {
      const s = corpus.db.prepare('INSERT OR IGNORE INTO clip_tags VALUES(?,?)')
      tags.forEach(t => s.run(id, t.trim().toLowerCase()))
    })()
  )
  ipcMain.handle(IPC.reviewReject, (_, id) => corpus.db.prepare('UPDATE clips SET rejected=1 WHERE id=?').run(id))

  // Export
  ipcMain.handle(IPC.exportWrite, async (_, bytes: ArrayBuffer, ext: string, slug: string, srt?: string) => {
    const settings = corpus.settings(),
      folder = settings.exportFolder || app.getPath('music')
    await mkdir(folder, { recursive: true })
    const now = new Date(),
      safe = slug.replace(/[^a-z0-9-_]+/gi, '-').slice(0, 64),
      base = settings.filenamePattern
        .replace('{date}', now.toISOString().slice(0, 10))
        .replace('{time}', now.toTimeString().slice(0, 8).replace(/:/g, '-'))
        .replace('{slug}', safe)
    const path = join(folder, `${base}.${ext}`)
    await writeFile(path, Buffer.from(bytes))
    if (srt && settings.exportSrt) await writeFile(join(folder, `${base}.srt`), srt)
    return path
  })
}
