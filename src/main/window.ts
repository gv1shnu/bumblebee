// The app's single window, and a helper to send events to it.
import { BrowserWindow, shell } from 'electron'
import { join } from 'node:path'

let mainWindow: BrowserWindow | null = null

export const getWindow = (): BrowserWindow | null => mainWindow

// Send an event to the renderer, if the window is open.
export const send = (channel: string, payload: unknown): void => mainWindow?.webContents.send(channel, payload)

export async function createWindow(): Promise<BrowserWindow> {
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
  mainWindow.on('closed', () => (mainWindow = null))
  // Links open in the browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) await mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  return mainWindow
}

// Bring the window to the front, opening it if it was closed.
export async function showWindow(): Promise<BrowserWindow> {
  const win = mainWindow ?? (await createWindow())
  win.show()
  win.focus()
  return win
}
