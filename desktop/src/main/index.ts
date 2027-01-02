import { registerLibrary } from './libraryIpc'
import { registerWebView } from './webView'
import {
  app,
  nativeImage,
  nativeTheme,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  protocol,
  session,
  shell,
  type IpcMainInvokeEvent,
} from 'electron'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { open, writeFile } from 'node:fs/promises'
import { engineDirectory } from './engineDirectory'
import { inlineSvgLimit } from '../shared'
import { showTaskNotice } from './notifications'
import { launchEngine, databasePath, chatFilePath } from './engine'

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
const primary = !app.isPackaged || app.requestSingleInstanceLock()
if (!primary) app.quit()
if (app.isPackaged && primary) {
  const activate = () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win || quitting) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
  app.on('second-instance', activate)
  app.on('activate', activate)
}
if (primary) void app
  .whenReady()
  .then(async () => {
    if (!app.isPackaged && app.dock) {
      try {
        const icon = nativeImage.createFromPath(join(__dirname, '../../resources/icon.png'))
        if (!icon.isEmpty()) app.dock.setIcon(icon)
      } catch {
        // 개발용 아이콘을 적용하지 못해도 기본 아이콘으로 실행합니다.
      }
    }
    let cwd: string
    try {
      cwd = engineDirectory(app.isPackaged, process.resourcesPath, process.env.BANJANG_ENGINE_DIR)
    } catch {
      dialog.showErrorBox('반장', '엔진 폴더를 찾을 수 없습니다. 앱을 다시 설치해 주세요.')
      app.quit()
      return
    }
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
    nativeTheme.themeSource = 'light'
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      ...(process.platform === 'darwin' ? {
        titleBarStyle: 'hiddenInset' as const,
        trafficLightPosition: { x: 12, y: 11 },
      } : {}),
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
    const db = databasePath(cwd, process.env.BANJANG_DB_PATH)
    const start = () => launchEngine(cwd, db)
    ipcMain.handle('task:notify', (e, notice: unknown) => {
      verify(e)
      if (!quitting) showTaskNotice(win, notice)
    })
    ipcMain.handle('theme:set', (e, theme: unknown) => {
      verify(e)
      if (theme !== 'light' && theme !== 'dark') throw new Error('화면 모드를 확인해 주세요.')
      nativeTheme.themeSource = theme
    })
    ipcMain.handle('chat:open', async (e, id, path) => {
      verify(e)
      const error = await shell.openPath(await chatFilePath(db, id, path))
      if (error) throw new Error(error)
    })
    ipcMain.handle('chat:reveal', async (e, id, path) => {
      verify(e)
      shell.showItemInFolder(await chatFilePath(db, id, path))
    })
    ipcMain.handle('chat:read-svg', async (e, id, path) => {
      verify(e)
      const file = await chatFilePath(db, id, path)
      if (!/\.svg$/i.test(file) || !/\.svg$/i.test(path)) throw new Error('SVG 파일만 표시합니다.')
      const handle = await open(file, 'r')
      try {
        const limit = 1024 * 1024
        if ((await handle.stat()).size > limit) throw new Error('1MB를 초과했습니다.')
        const buffer = Buffer.alloc(limit + 1)
        let offset = 0
        while (offset <= limit) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null)
          if (!bytesRead) return buffer.toString('utf8', 0, offset)
          offset += bytesRead
        }
        throw new Error('1MB를 초과했습니다.')
      } finally {
        await handle.close()
      }
    })
    ipcMain.handle('chat:save-svg', async (e, svg) => {
      verify(e)
      if (typeof svg !== 'string' || Buffer.byteLength(svg) > inlineSvgLimit ||
          !/^<svg\b[\s\S]*<\/svg>$/i.test(svg)) throw new Error('잘못된 SVG입니다.')
      const selection = await dialog.showSaveDialog(win, {
        defaultPath: 'image.svg',
        filters: [{ name: 'SVG', extensions: ['svg'] }],
      })
      if (!selection.canceled && selection.filePath) await writeFile(selection.filePath, svg)
    })
    let enginePort: number | undefined
    registerLibrary(win, verify)
    registerWebView(win, verify, () => enginePort)
    engine = start()
    ipcMain.handle('engine:connection', async (e) => {
      verify(e)
      if (quitting) throw new Error('앱을 종료하고 있습니다.')
      const current = (engine ??= start())
      try {
        const connection = await current.connection()
        if (current === engine) enginePort = connection.port
        return connection
      } catch (error) {
        await current.stop()
        if (engine === current) {
          enginePort = undefined
          engine = undefined
        }
        throw error
      }
    })
    ipcMain.handle('folder:choose', async (e) => {
      verify(e)
      const choice = await dialog.showOpenDialog(win, {
        title: '폴더 고르기',
        properties: ['openDirectory'],
      })
      return choice.canceled ? null : (choice.filePaths[0] ?? null)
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
