import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge } from '../shared'
contextBridge.exposeInMainWorld('banjang', {
  connection: () => ipcRenderer.invoke('engine:connection'),
  chooseWorkflow: () => ipcRenderer.invoke('workflow:choose'),
} satisfies Bridge)
