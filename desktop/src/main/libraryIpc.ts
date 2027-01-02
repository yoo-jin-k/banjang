import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { libraryDirectory, LibraryStore } from './libraryStore'
import type { Bridge } from '../shared'

export function registerLibrary(win: BrowserWindow, verify: (event: IpcMainInvokeEvent) => void) {
  const directory = () =>
    libraryDirectory(
      process.env.BANJANG_LIBRARY_DIR,
      app.commandLine.hasSwitch('user-data-dir') ? app.getPath('userData') : undefined,
      app.getPath('home'),
    )
  let storage: LibraryStore
  const store = () => (storage ??= new LibraryStore(directory()))
  const actions: Bridge['library'] = {
    load: (legacy) => store().load(legacy),
    save: (items, revision) => store().save(items, revision),
    list: () => store().list(),
    preview: (name) => store().preview(name),
    async folder() {
      if (await shell.openPath(directory())) throw Error('폴더를 열 수 없어요.')
    },
    async importFile() {
      const choice = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: '지침함', extensions: ['json'] }],
      })
      return choice.canceled ? null : store().importFile(choice.filePaths[0])
    },
    async exportFile(base) {
      const choice = await dialog.showSaveDialog(win, {
        defaultPath: '지침함.json',
        filters: [{ name: '지침함', extensions: ['json'] }],
      })
      if (choice.canceled) return false
      await store().exportFile(choice.filePath, base)
      return true
    },
  }
  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle('library:' + name, async (e, ...args) => {
      verify(e)
      try {
        return await Reflect.apply(action, undefined, args)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EACCES' || code === 'EPERM')
          throw Error('폴더와 파일의 접근 권한을 확인해 주세요.')
        if (code === 'ENOSPC') throw Error('저장 공간이 부족해요.')
        if (code) throw Error('지침함 파일을 처리할 수 없어요. (' + code + ')')
        throw error
      }
    })
  }
}
