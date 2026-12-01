// Run by the .pkg installer's postinstall script (build/pkg-scripts/postinstall), as the user
// who is installing, through the app's own Electron in ELECTRON_RUN_AS_NODE mode. Downloads the
// models this Mac should use, so the app is ready the moment it first opens.
// Uses the same recommendation code as the app, so the installer and Setup always agree.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import {
  CHAT_MODELS,
  EMBED_MODEL,
  autoContext,
  loadCalibration,
  machine,
  recommendChat,
  recommendWhisper
} from './models/recommend'
import { calibrateChat, deleteModel, ensureServer, installedModels, pullModel, stopServer } from './models/ollama'
import { freeDiskGB, pullVocalModel, pullWhisper } from './models/setup'
import { hasVocalModel } from './import/separate'

// Electron's app.getPath('userData') for this app (named after package.json "name").
const userData = join(homedir(), 'Library', 'Application Support', 'bumblebee-radio')

const log = (msg: string) => console.log(`[bumblebee] ${msg}`)
const progress = (name: string) => {
  let last = -10
  return (pct: number) => {
    if (pct >= last + 10 || (pct === 100 && last !== 100)) {
      last = pct
      log(`${name} ${pct}%`)
    }
  }
}
const rank = (tag: string): number => CHAT_MODELS.findIndex(m => m.tag === tag)

async function main(): Promise<void> {
  const { ramGB, chip } = machine(),
    ctx = autoContext(ramGB),
    whisper = recommendWhisper(ramGB)
  loadCalibration(userData) // a reinstall on the same Mac keeps what was measured last time

  if (!existsSync(join(userData, 'models', `ggml-${whisper}.bin`)))
    await pullWhisper(userData, whisper, progress(whisper))
  if (!hasVocalModel(userData))
    await pullVocalModel(userData, progress('dialogue cleanup')).catch(e =>
      log(`dialogue cleanup model skipped: ${e instanceof Error ? e.message : e}`)
    )
  if (!(await ensureServer())) throw new Error('could not start the bundled Ollama')
  const have = await installedModels()
  const pick = async (): Promise<string> =>
    recommendChat(ramGB, chip, ctx, { freeDiskGB: await freeDiskGB(homedir()), installed: await installedModels() }).tag
  let chat = await pick()
  log(`${chip}, ${ramGB} GB: reply ${chat}, search ${EMBED_MODEL}, speech ${whisper}`)
  for (const m of [EMBED_MODEL, chat]) if (!have.includes(m)) await pullModel(m, progress(m))

  // Estimates can be off for a given Mac. Time one real reply-sized run and, if this model is
  // too slow here, step down to the model the measured speed points to. Never step up during
  // install (that would mean a bigger download); Setup offers it instead.
  for (let tries = 0; tries < 2; tries++) {
    const cal = await calibrateChat(userData, chat, ctx)
    if (!cal) {
      log('speed check skipped')
      break
    }
    log(`measured ${chat}: prompt ×${cal.prefill.toFixed(2)}, reply ×${cal.generate.toFixed(2)} of estimate`)
    const better = await pick()
    if (better === chat) break
    if (rank(better) < rank(chat)) {
      log(`this Mac is faster than estimated; Setup will offer ${better}`)
      break
    }
    log(`${chat} is too slow here; switching to ${better}`)
    if (!have.includes(chat)) await deleteModel(chat)
    chat = better
    if (!(await installedModels()).includes(chat)) await pullModel(chat, progress(chat))
  }
  log('models ready')
}

// Never fail the installation over a download: the app's Setup screen offers the same pulls.
main()
  .catch(e => log(`model download incomplete: ${e instanceof Error ? e.message : e}`))
  .finally(() => {
    stopServer()
    process.exit(0)
  })
