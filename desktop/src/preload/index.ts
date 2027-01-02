import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge, WebState } from '../shared'
contextBridge.exposeInMainWorld('banjang', {
  library: {
    load: legacy => ipcRenderer.invoke('library:load', legacy),
    save: (items, revision) => ipcRenderer.invoke('library:save', items, revision),
    list: () => ipcRenderer.invoke('library:list'),
    preview: name => ipcRenderer.invoke('library:preview', name),
    folder: () => ipcRenderer.invoke('library:folder'),
    importFile: () => ipcRenderer.invoke('library:importFile'),
    exportFile: revision => ipcRenderer.invoke('library:exportFile', revision),
  },
  openWeb: url => ipcRenderer.invoke('web:open', url),
  webAction: action => ipcRenderer.invoke('web:action', action),
  webBounds: bounds => ipcRenderer.invoke('web:bounds', bounds),
  onWebState: receive => {
    const listener = (_event: unknown, state: WebState) => receive(state)
    ipcRenderer.on('web:state', listener)
    return () => { ipcRenderer.removeListener('web:state', listener) }
  },
  notify: (notice) => ipcRenderer.invoke('task:notify', notice),
  onOpenChat: (open) => {
    const listener = (_event: unknown, id: string) => open(id)
    ipcRenderer.on('chat:open-conversation', listener)
    return () => { ipcRenderer.removeListener('chat:open-conversation', listener) }
  },
  onOpenRun: (open) => {
    const listener = (_event: unknown, id: string) => open(id)
    ipcRenderer.on('task:open', listener)
    return () => { ipcRenderer.removeListener('task:open', listener) }
  },
  setTheme: (theme) => ipcRenderer.invoke('theme:set', theme),
  openFile: (id, path) => ipcRenderer.invoke('chat:open', id, path),
  revealFile: (id, path) => ipcRenderer.invoke('chat:reveal', id, path),
  readSvg: (id, path) => ipcRenderer.invoke('chat:read-svg', id, path),
  saveSvg: (svg) => ipcRenderer.invoke('chat:save-svg', svg),
  connection: () => ipcRenderer.invoke('engine:connection'),
  chooseFolder: () => ipcRenderer.invoke('folder:choose'),
  chooseWorkflow: () => ipcRenderer.invoke('workflow:choose'),
} satisfies Bridge)
