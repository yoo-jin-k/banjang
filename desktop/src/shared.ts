import type { Item } from './libraryRules'
export type ProposedTask = { id: string; depends_on?: string[]; task: string; title?: string | null; branch?: string | null }

export interface Connection {
  port: number
  token: string
}
export type Theme = 'light' | 'dark'
export type TaskNotice = { run_id: string; title: string; body: string }
export type ChatNotice = { chat_id: string; title: string; body: string }
export type WebBounds = { x: number; y: number; width: number; height: number }
export type WebAction = 'back' | 'forward' | 'reload' | 'external' | 'close'
export type WebState = {
  url: string
  back: boolean
  forward: boolean
  loading: boolean
  failure?: 'connection' | 'page' | 'crash'
}
export type LibrarySnapshot = { items: Item[]; defaults: Item[] | null; revision: string; warning: string }
export type Backup = { name: string; time: number; guide: number; template: number; skill: number }
export interface Bridge {
  library: {
    load: (legacy: string | null | undefined) => Promise<LibrarySnapshot>
    save: (items: Item[], revision: string) => Promise<string>
    list: () => Promise<Backup[]>
    preview: (name: string) => Promise<Item[]>
    folder: () => Promise<void>
    importFile: () => Promise<Item[] | null>
    exportFile: (revision: string) => Promise<boolean>
  }
  openWeb: (url: string) => Promise<void>
  webAction: (action: WebAction) => Promise<void>
  webBounds: (bounds: WebBounds | null) => Promise<void>
  onWebState: (receive: (state: WebState) => void) => () => void
  notify: (notice: TaskNotice | ChatNotice) => Promise<void>
  onOpenChat: (open: (id: string) => void) => () => void
  onOpenRun: (open: (id: string) => void) => () => void
  setTheme: (theme: Theme) => Promise<void>
  openFile: (chatId: string, path: string) => Promise<void>
  revealFile: (chatId: string, path: string) => Promise<void>
  readSvg: (chatId: string, path: string) => Promise<string>
  saveSvg: (svg: string) => Promise<void>
  connection: () => Promise<Connection>
  chooseFolder: () => Promise<string | null>
  chooseWorkflow: () => Promise<string | null>
}
declare global {
  interface Window {
    banjang: Bridge
  }
}

export const chatIdPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export const inlineSvgLimit = 200 * 1024

export function validChatPath(path: string) {
  return typeof path === 'string' && !/[\\:]/.test(path) && !path.includes('\0') &&
    path.split('/').every((part) => part.length > 0 && !part.startsWith('.'))
}

export type Usage = {
  agents: {
    agent: 'claude' | 'codex'
    ok: boolean
    detail: string | null
    windows: { label: string; used_percent: number; resets_at: string | null }[]
    checked_at: string
  }[]
}
