import { Notification, type BrowserWindow } from 'electron'
import { chatIdPattern, type ChatNotice, type TaskNotice } from '../shared'

const visible = new Set<Notification>()

function validLine(value: unknown, max: number) {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
}

function validNotice(value: unknown): value is TaskNotice | ChatNotice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { title, body } = value as Partial<TaskNotice>
  if (!validLine(title, 64) || !validLine(body, 160)) return false
  if ('chat_id' in value)
    return !('run_id' in value) && typeof value.chat_id === 'string' && chatIdPattern.test(value.chat_id)
  return 'run_id' in value && typeof value.run_id === 'string' && /^[a-z0-9]{1,64}$/.test(value.run_id)
}

export function showTaskNotice(win: BrowserWindow, value: unknown) {
  if (!validNotice(value)) throw new Error('작업 알림 형식이 잘못되었습니다.')
  const { title, body } = value
  let notice: Notification | undefined
  try {
    if (win.isDestroyed() || (win.isFocused() && !win.isMinimized()) || !Notification.isSupported()) return
    const item = new Notification({ title, body })
    notice = item
    visible.add(item)
    const release = () => visible.delete(item)
    item.once('failed', release)
    item.once('close', release)
    item.once('click', () => {
      if (!release() || win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      if (win.webContents.isDestroyed()) return
      if ('chat_id' in value) win.webContents.send('chat:open-conversation', value.chat_id)
      else win.webContents.send('task:open', value.run_id)
    })
    item.show()
  } catch {
    // 운영체제가 표시를 거부해도 실행 상태에는 영향을 주지 않습니다.
    if (notice) visible.delete(notice)
  }
}
