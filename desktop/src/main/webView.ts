import { ipcMain, session, shell, WebContentsView, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { WebBounds, WebState } from '../shared'
import { webAddress } from '../webAddress'

export function registerWebView(win: BrowserWindow, verify: (e: IpcMainInvokeEvent) => void,
  enginePort: () => number | undefined) {
  const isolated = session.fromPartition('conversation-web')
  const allowed = (value: unknown) => {
    const port = enginePort()
    return port ? webAddress(value, port) : undefined
  }
  function allowedRequest(address: string, main: boolean) {
    if (!main && enginePort()) {
      if (/^(about|data):/i.test(address) || address.startsWith('blob:null/')) return true
      // blob 주소에 포함된 원본 사이트도 엔진 포트 검사를 거칩니다.
      if (address.startsWith('blob:')) return !!allowed(address.slice(5))
    }
    return !!allowed(address)
  }
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.on('will-download', event => event.preventDefault())
  isolated.webRequest.onBeforeRequest((details, finish) => {
    const frame = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame'
    const address = frame ? details.url : details.url.replace(/^ws(s?):/i, 'http$1:')
    finish({ cancel: !allowedRequest(address, details.resourceType === 'mainFrame') })
  })

  let view: WebContentsView | undefined
  let bounds: WebBounds | null = null
  let url = ''
  let failure: WebState['failure']
  function position() {
    if (!view) return
    if (!bounds || failure || !win.isVisible() || win.isMinimized()) {
      view.setVisible(false)
      return
    }
    const area = win.getContentBounds()
    const zoom = win.webContents.getZoomFactor()
    const x = Math.round(bounds.x * zoom)
    const y = Math.round(bounds.y * zoom)
    const width = Math.min(area.width, Math.round((bounds.x + bounds.width) * zoom)) - x
    const height = Math.min(area.height, Math.round((bounds.y + bounds.height) * zoom)) - y
    if (width > 0 && height > 0) view.setBounds({ x, y, width, height })
    view.setVisible(width > 0 && height > 0)
  }
  function close() {
    const old = view
    view = undefined
    bounds = null
    if (!old) return
    if (!win.isDestroyed()) win.contentView.removeChildView(old)
    if (!old.webContents.isDestroyed()) old.webContents.close({ waitForBeforeUnload: false })
  }
  win.on('closed', close)
  win.on('resize', position)
  win.on('restore', position)
  win.on('show', position)
  win.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) close()
  })
  win.webContents.on('render-process-gone', close)

  function create() {
    const next = new WebContentsView({ webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      disableDialogs: true, navigateOnDragDrop: false,
    } })
    next.setVisible(false)
    win.contentView.addChildView(next)
    const page = next.webContents
    const history = page.navigationHistory
    function publish() {
      if (view !== next || win.isDestroyed() || page.isDestroyed()) return
      position()
      win.webContents.send('web:state', {
        url, back: history.canGoBack(), forward: history.canGoForward(),
        loading: !failure && page.isLoadingMainFrame(), failure,
      } satisfies WebState)
    }
    function guard(event: { url: string; isMainFrame?: boolean; preventDefault(): void }) {
      if (!allowedRequest(event.url, event.isMainFrame !== false)) event.preventDefault()
    }
    page.on('will-frame-navigate', guard)
    page.on('will-navigate', guard)
    page.on('will-redirect', guard)
    page.setWindowOpenHandler(details => {
      const target = allowed(details.url)
      if (target) setImmediate(() => {
        if (view === next && allowed(target)) load(target)
      })
      return { action: 'deny' }
    })
    page.on('did-start-navigation', event => {
      if (view !== next || !event.isMainFrame || !allowed(event.url)) return
      url = event.url
      failure = undefined
      publish()
    })
    function arrived() {
      if (view !== next) return
      url = allowed(page.getURL()) ?? url
      publish()
    }
    page.on('did-navigate', arrived)
    page.on('did-navigate-in-page', arrived)
    page.on('did-start-loading', publish)
    page.on('did-stop-loading', publish)
    page.on('did-fail-load', (_event, code, _description, address, main) => {
      if (view !== next || !main || code === -3) return
      url = allowed(address) ?? url
      failure = [-102, -105, -109, -118].includes(code) ? 'connection' : 'page'
      publish()
    })
    page.on('render-process-gone', () => {
      if (view !== next) return
      failure = 'crash'
      publish()
    })
    return next
  }
  function load(target: string) {
    const page = (view ??= create()).webContents
    failure = undefined
    url = target
    // 중단된 이동과 실제 실패는 did-fail-load에서 구분합니다.
    void page.loadURL(target).catch(() => {})
  }
  ipcMain.handle('web:open', (event, value: unknown) => {
    verify(event)
    const target = allowed(value)
    if (!target) {
      close()
      throw new Error('열 수 없는 주소입니다.')
    }
    load(target)
  })
  ipcMain.handle('web:bounds', (event, value: WebBounds | null) => {
    verify(event)
    if (value !== null && (typeof value !== 'object' || Array.isArray(value) ||
        ![value.x, value.y, value.width, value.height].every(n => Number.isFinite(n) && n >= 0 && n <= 100000) ||
        value.width === 0 || value.height === 0)) throw new Error('잘못된 웹 영역입니다.')
    bounds = value
    position()
  })
  ipcMain.handle('web:action', (event, action: unknown) => {
    verify(event)
    if (action === 'close') return close()
    const page = view?.webContents
    if (!page || page.isDestroyed()) throw new Error('웹 화면이 닫혔습니다.')
    const history = page.navigationHistory
    switch (action) {
      case 'back':
        if (history.canGoBack()) history.goBack()
        break
      case 'forward':
        if (history.canGoForward()) history.goForward()
        break
      case 'reload':
        if (failure && allowed(url)) load(url)
        else page.reload()
        break
      case 'external': {
        const target = allowed(failure ? url : page.getURL())
        if (!target) throw new Error('열 수 없는 주소입니다.')
        return shell.openExternal(target)
      }
      default: throw new Error('지원하지 않는 웹 동작입니다.')
    }
  })
}
