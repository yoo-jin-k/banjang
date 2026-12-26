import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge } from '../shared'
contextBridge.exposeInMainWorld('banjang', {
  setTheme: (theme) => ipcRenderer.invoke('theme:set', theme),
  openFile: (id, path) => ipcRenderer.invoke('chat:open', id, path),
  revealFile: (id, path) => ipcRenderer.invoke('chat:reveal', id, path),
  readSvg: (id, path) => ipcRenderer.invoke('chat:read-svg', id, path),
  saveSvg: (svg) => ipcRenderer.invoke('chat:save-svg', svg),
  connection: () => ipcRenderer.invoke('engine:connection'),
  chooseFolder: () => ipcRenderer.invoke('folder:choose'),
  chooseWorkflow: () => ipcRenderer.invoke('workflow:choose'),
} satisfies Bridge)
