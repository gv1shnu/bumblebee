import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  systemPreferences,
  Tray
} from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '../shared/ipc'
import type { Utterance } from '../shared/types'
import { CorpusDb, phrasesNeedingEmbeddings, storeEmbeddings } from './library/db'
import {
  calibrateChat,
  warmChat,
  warmEmbed,
  embedBatch,
  ensureServer,
  installedModels,
  pullModel,
  stopServer
} from './models/ollama'
import { defaultChatModel, getCalibration, loadCalibration } from './models/models'
import { Ingestor } from './import/ingest'
import { conversation, generateReply, replyContext } from './reply/reply'
import { detect, ensureFx, pullVocalModel, pullWhisper } from './models/setup'
import { transcribeVoice } from './reply/voice'
import { RadioCollector, searchStations } from './radio/radio'

let mainWindow: BrowserWindow | null = null
let corpus: CorpusDb
let ingestor: Ingestor
let radio: RadioCollector
const sender = (channel: string, payload: unknown) => mainWindow?.webContents.send(channel, payload)
function register(userData: string) {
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
  ipcMain.handle(IPC.generate, async (_, input) => {
    if (typeof input !== 'string' || !input.trim()) throw new Error('Message required')
    const result = await generateReply(corpus.db, input.slice(0, 2000))
    if (corpus.settings().saveTranscripts) {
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
  ipcMain.handle(IPC.resetLibrary, async () => {
    const { response } = await dialog.showMessageBox(mainWindow!, {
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
  ipcMain.handle(IPC.settingsGet, () => corpus.settings())
  ipcMain.handle(IPC.settingsSet, (_, p) => {
    const s = corpus.setSettings(p)
    if ('talkShortcut' in (p ?? {})) applyShortcut(s.talkShortcut)
    return s
  })
  ipcMain.handle(IPC.pickExport, async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle(IPC.radioSearch, (_, q) => searchStations(String(q ?? '').slice(0, 100)))
  ipcMain.handle(IPC.radioStatus, () => radio.status())
  ipcMain.handle(IPC.radioCollect, () => radio.tick(true))
  ipcMain.handle(IPC.radioClear, async () => {
    await radio.clear()
  })
  ipcMain.handle(
    IPC.voicePermission,
    async () =>
      process.platform !== 'darwin' ||
      systemPreferences.getMediaAccessStatus('microphone') === 'granted' ||
      (await systemPreferences.askForMediaAccess('microphone'))
  )
  ipcMain.handle(IPC.voiceTranscribe, (_, wav: ArrayBuffer) =>
    transcribeVoice(userData, wav, corpus.settings().whisperModel)
  )
  ipcMain.handle(IPC.detect, () => detect(userData, corpus.settings().replySpeed))
  ipcMain.handle(IPC.conversationReset, () => conversation.reset())
  ipcMain.handle(IPC.pullWhisper, (_, m) => pullWhisper(userData, m, pct => sender(IPC.pullProgress, { name: m, pct })))
  ipcMain.handle(IPC.pullVocal, () =>
    pullVocalModel(userData, pct => sender(IPC.pullProgress, { name: 'dialogue cleanup', pct }))
  )
  ipcMain.handle(IPC.pullOllama, (_, m) => pullModel(m, pct => sender(IPC.pullProgress, { name: m, pct })))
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
// Menu bar presence and a global talk key, so Bumblebee can be asked something from anywhere.
// Global shortcuts only report presses, so ⌥Space toggles recording: press to talk, press to send.
let tray: Tray | null = null
const TALK_KEY = 'Alt+Space'
async function showAndTalk() {
  if (!mainWindow) await createWindow()
  mainWindow!.show()
  mainWindow!.focus()
  sender(IPC.voiceToggle, null)
}
function applyShortcut(on: boolean) {
  globalShortcut.unregister(TALK_KEY)
  if (on && !globalShortcut.register(TALK_KEY, () => void showAndTalk()))
    console.warn('talk shortcut is taken by another app')
}
function createTray() {
  const icon = join(app.getAppPath(), 'build', 'icon.png')
  tray = new Tray(
    existsSync(icon) ? nativeImage.createFromPath(icon).resize({ width: 18, height: 18 }) : nativeImage.createEmpty()
  )
  if (!existsSync(icon)) tray.setTitle('BB')
  tray.setToolTip('Bumblebee')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Show Bumblebee',
        click: () => {
          if (mainWindow) {
            mainWindow.show()
            mainWindow.focus()
          } else void createWindow()
        }
      },
      { label: 'Talk', accelerator: TALK_KEY, click: () => void showAndTalk() },
      { type: 'separator' },
      { label: 'Quit', role: 'quit' }
    ])
  )
}
async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 720,
    minHeight: 560,
    backgroundColor: '#0a0a0b',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) await mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}
// Models are downloaded by the installer (src/main/install.ts), not here; launch only starts the
// bundled Ollama and loads what's installed. Setup offers the same pulls if a download failed.
async function warmAndBackfill() {
  try {
    if (!(await ensureServer())) return
    const s = corpus.settings()
    const chat = s.chatModel || defaultChatModel(s.replySpeed)
    if (s.replyMode !== 'local') await warmChat(chat, Number(s.keepAlive) || 30, replyContext(s.contextLength))
    // Installs from before the speed check have no measurement yet: take one once, in the background.
    if (s.replyMode !== 'local' && !getCalibration().measuredAt && (await installedModels()).includes(chat))
      await calibrateChat(app.getPath('userData'), chat, replyContext(s.contextLength))
    await warmEmbed()
    for (;;) {
      const need = phrasesNeedingEmbeddings(corpus.db, 64)
      if (!need.length) break
      const vecs = await embedBatch(need)
      const entries = need.flatMap((k, i) => (vecs[i] ? [{ phraseKey: k, vec: vecs[i]! }] : []))
      if (!entries.length) break
      storeEmbeddings(corpus.db, entries)
    }
  } catch (e) {
    console.warn('warm/backfill failed', e)
  }
}
app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    const icon = join(app.getAppPath(), 'build', 'icon.png')
    if (existsSync(icon)) app.dock?.setIcon(icon)
  }
  const userData = app.getPath('userData')
  loadCalibration(userData)
  corpus = new CorpusDb(join(userData, 'corpus.db'))
  ingestor = new Ingestor(corpus.db, userData, p => sender(IPC.ingestProgress, p))
  radio = new RadioCollector(
    corpus.db,
    userData,
    new Ingestor(corpus.db, userData, p => {
      if (p.stage === 'error') console.warn('[radio]', p.message)
    }),
    () => corpus.settings(),
    () => ingestor.running
  )
  radio.start()
  register(userData)
  await ensureFx(userData)
  warmAndBackfill()
  await createWindow()
  createTray()
  applyShortcut(corpus.settings().talkShortcut !== false)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow()
  })
})
app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  stopServer()
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
