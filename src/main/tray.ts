// Menu bar presence and a global talk key, so Bumblebee can be asked something from anywhere.
// Global shortcuts only report presses, so ⌥Space toggles recording: press to talk, press to send.
import { app, globalShortcut, Menu, nativeImage, Tray } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '../shared/ipc'
import { send, showWindow } from './window'

const TALK_KEY = 'Alt+Space'
let tray: Tray | null = null

async function showAndTalk(): Promise<void> {
  await showWindow()
  send(IPC.voiceToggle, null)
}

export function applyTalkShortcut(on: boolean): void {
  globalShortcut.unregister(TALK_KEY)
  if (on && !globalShortcut.register(TALK_KEY, () => void showAndTalk()))
    console.warn('talk shortcut is taken by another app')
}

export function createTray(): void {
  const icon = join(app.getAppPath(), 'build', 'icon.png')
  const image = existsSync(icon)
    ? nativeImage.createFromPath(icon).resize({ width: 18, height: 18 })
    : nativeImage.createEmpty()
  tray = new Tray(image)
  if (image.isEmpty()) tray.setTitle('BB')
  tray.setToolTip('Bumblebee')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Bumblebee', click: () => void showWindow() },
      { label: 'Talk', accelerator: TALK_KEY, click: () => void showAndTalk() },
      { type: 'separator' },
      { label: 'Quit', role: 'quit' }
    ])
  )
}
