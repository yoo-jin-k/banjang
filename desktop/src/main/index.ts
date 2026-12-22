import {
  app,
  nativeTheme,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  protocol,
  session,
  type IpcMainInvokeEvent,
} from 'electron'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchEngine } from './engine'

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
])
const dev = !app.isPackaged && !!process.env.ELECTRON_RENDERER_URL
const page = dev ? 'http://localhost:5173/' : 'app://banjang/index.html'
let engine: ReturnType<typeof launchEngine> | undefined
let quitting = false
app.on('before-quit', (event) => {
  if (!engine) return
  event.preventDefault()
  if (quitting) return
  quitting = true
  void engine.stop().finally(() => {
    engine = undefined
    app.quit()
  })
})
app.on('window-all-closed', () => app.quit())
process.on('SIGTERM', () => app.quit())
process.on('SIGINT', () => app.quit())
app
  .whenReady()
  .then(async () => {
    const root = resolve(__dirname, '../renderer')
    protocol.handle('app', (request) => {
      const url = new URL(request.url)
      const file = resolve(root, '.' + decodeURIComponent(url.pathname))
      if (url.host !== 'banjang' || !file.startsWith(root + sep))
        return new Response(null, { status: 403 })
      return net.fetch(pathToFileURL(file).href)
    })
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    )
    nativeTheme.themeSource = 'dark'
    const win = new BrowserWindow({
      width: 1240,
      height: 820,
      minWidth: 760,
      minHeight: 580,
      title: '반장',
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    win.webContents.on('will-redirect', (e) => e.preventDefault())
    function verify(e: IpcMainInvokeEvent) {
      if (
        e.sender !== win.webContents ||
        e.senderFrame !== win.webContents.mainFrame ||
        e.senderFrame.url !== page
      )
        throw new Error('허용되지 않은 화면입니다.')
    }
    const start = () =>
      launchEngine(
        process.env.BANJANG_ENGINE_DIR || resolve(__dirname, '../../../engine'),
        process.env.BANJANG_DB_PATH,
      )
    engine = start()
    ipcMain.handle('engine:connection', async (e) => {
      verify(e)
      if (quitting) throw new Error('앱을 종료하고 있습니다.')
      const current = (engine ??= start())
      try {
        return await current.connection()
      } catch (error) {
        await current.stop()
        if (engine === current) engine = undefined
        throw error
      }
    })
    ipcMain.handle('workflow:choose', async (e) => {
      verify(e)
      const choice = await dialog.showOpenDialog(win, {
        title: '순서표 선택',
        properties: ['openFile'],
        filters: [{ name: '순서표', extensions: ['yml', 'yaml'] }],
      })
      return choice.filePaths[0] ?? null
    })
    await win.loadURL(page)
    win.show()
  })
  .catch(() => {
    dialog.showErrorBox('반장', '화면을 시작할 수 없습니다.')
    app.quit()
  })
