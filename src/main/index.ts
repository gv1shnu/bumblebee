// Main process entry: opens the library, starts the background work and the window.
import { app, BrowserWindow, globalShortcut } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '../shared/ipc'
import { Ingestor } from './import/ingest'
import { registerIpc } from './ipc'
import { CorpusDb, phrasesNeedingEmbeddings, storeEmbeddings } from './library/db'
import { defaultChatModel, getCalibration, loadCalibration } from './models/recommend'
import {
  calibrateChat,
  embedBatch,
  ensureServer,
  installedModels,
  stopServer,
  warmChat,
  warmEmbed
} from './models/ollama'
import { ensureFx } from './models/setup'
import { RadioCollector } from './radio/radio'
import { replyContext } from './reply/reply'
import { applyTalkShortcut, createTray } from './tray'
import { createWindow, send } from './window'

// Models are downloaded by the installer (install.ts), not here; launch only starts the
// bundled Ollama and loads what's installed. Setup offers the same pulls if a download failed.
async function warmAndBackfill(corpus: CorpusDb) {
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
  const corpus = new CorpusDb(join(userData, 'corpus.db'))
  const ingestor = new Ingestor(corpus.db, userData, p => send(IPC.ingestProgress, p))
  // Radio imports in the background with its own importer, so it never shows in Setup's progress bar.
  const radioImporter = new Ingestor(corpus.db, userData, p => {
    if (p.stage === 'error') console.warn('[radio]', p.message)
  })
  const radio = new RadioCollector(
    corpus.db,
    userData,
    radioImporter,
    () => corpus.settings(),
    () => ingestor.running
  )
  registerIpc({ userData, corpus, ingestor, radio })
  radio.start()
  await ensureFx(userData)
  void warmAndBackfill(corpus)
  await createWindow()
  createTray()
  applyTalkShortcut(corpus.settings().talkShortcut !== false)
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
