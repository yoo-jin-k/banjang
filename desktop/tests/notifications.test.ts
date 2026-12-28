// @vitest-environment jsdom
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, test, vi } from 'vitest'
import { showTaskNotice } from '../src/main/notifications'
import { subscribe } from '../src/renderer/src/api'
import { chooseNotifications, createNotifier, noticeText, taskName, useNotifications } from '../src/renderer/src/notifications'

const native = vi.hoisted(() => ({ supported: vi.fn(() => true), show: vi.fn() }))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    Notification: class extends EventEmitter {
      static isSupported = native.supported
      show() { native.show(this) }
    },
  }
})
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  chooseNotifications(true)
  localStorage.clear()
})

const state = (to: string, extra = {}, seq = 1) => ({
  type: 'state_changed', seq, created_at: '', payload: { to, reason: '/private/log', ...extra },
})
const interrupted = (reason: string) => ({ ...state(''), type: 'run_interrupted', payload: { reason } })
const reason = ' / 이유를 확인해 주세요.'
test.each([
  [state('awaiting_approval', { from: 'merging', revision_failed: true }), '원본에 합치지 못했어요', reason],
  [state('awaiting_approval', { revision_failed: true }), '의견대로 고치지 못했어요', reason],
  [state('awaiting_approval'), '확인할 작업이 있어요', ' / 바뀐 내용을 보고 승인해 주세요.'],
  [state('succeeded'), '작업을 원본에 합쳤어요', ''],
  [state('failed'), '작업이 실패했어요', reason],
  [state('usage_limited'), 'AI 사용량이 다 찼어요', ' / 작업이 끝났어요. 나중에 다시 맡겨 주세요.'],
  [interrupted('실행 처리 실패'), '작업이 멈췄어요', ' / 이어서 하기를 눌러 주세요.'],
] as const)('%s 알림에는 작업 이름과 안내만 담습니다', async (event, title, suffix) => {
  const send = vi.fn()
  await createNotifier()('abc', event, () => '정리', send)
  expect(send).toHaveBeenCalledWith({ run_id: 'abc', title, body: '정리' + suffix })
})

test('거절, 버리기, 중간 진행, 직접 중단, 종료와 로그는 제외합니다', () => {
  for (const event of [state('rejected'), state('rejected', { reason: '멈춘 작업을 버렸습니다.' }),
    state('testing'), interrupted('사용자 요청'), interrupted('앱 종료'), { ...state('failed'), type: 'log' }])
    expect(noticeText(event)).toBeUndefined()
})
test('카드 제목을 우선하고 첫 줄과 유니코드 60자까지만 사용합니다', () => {
  expect(taskName('제목\r\n정리', '본문')).toBe('제목 정리')
  expect(taskName(' ', '첫 줄\n비공개')).toBe('첫 줄')
  expect(taskName(null, '수정 /private/log')).toBe('수정')
  expect(taskName(null, '😀'.repeat(61))).toBe('😀'.repeat(60))
})
test('저장 실패, 꺼진 동안의 중복과 IPC 실패가 다음 알림에 영향을 주지 않습니다', async () => {
  expect(useNotifications.getState()).toBe(true)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error() })
  chooseNotifications(false)
  const notify = createNotifier()
  const send = vi.fn().mockRejectedValueOnce(new Error())
  const emit = (id: string, seq: number) => notify(id, state('failed', {}, seq), () => id, send)
  await emit('a', 1)
  chooseNotifications(true)
  await emit('a', 1)
  expect(send).not.toHaveBeenCalled()
  await Promise.all([emit('b', 1), emit('b', 1), emit('a', 2)])
  expect(send).toHaveBeenCalledTimes(2)
})
test('전역 구독은 재연결해도 과거 조회를 요청하지 않고 해제된 구독은 무시합니다', () => {
  vi.useFakeTimers()
  const sockets: Socket[] = []
  class Socket {
    constructor() { sockets.push(this) }
    send = vi.fn()
    close = vi.fn()
    onopen!: () => void
    onclose!: () => void
    onmessage!: (e: { data: string }) => void
  }
  vi.stubGlobal('WebSocket', Socket)
  const receive = vi.fn()
  const start = () => subscribe({ port: 1, token: 'test' }, null, 0, receive, vi.fn())
  start()()
  const stop = start()
  const event = state('failed')
  const packet = { data: JSON.stringify({ type: 'event', run_id: 'a', event }) }
  sockets[0].onmessage(packet)
  sockets[1].onopen()
  sockets[1].onmessage(packet)
  sockets[1].onclose()
  vi.advanceTimersByTime(1500)
  sockets[2].onopen()
  for (const socket of sockets.slice(1))
    expect(JSON.parse(socket.send.mock.calls[1][0])).toEqual({ type: 'subscribe', run_id: null })
  expect(receive).toHaveBeenCalledOnce()
  expect(receive).toHaveBeenCalledWith('a', event)
  stop()
})

const value = { title: '확인', body: '정리', run_id: 'a1' }
function windowStub(focused: boolean, minimized = false) {
  return {
    isDestroyed: () => false, isFocused: () => focused, isMinimized: () => minimized,
    restore: vi.fn(), show: vi.fn(), focus: vi.fn(),
    webContents: { isDestroyed: () => false, send: vi.fn() },
  } as unknown as BrowserWindow
}
test('IPC 타입, 길이, 제어 문자와 식별자를 검증합니다', () => {
  for (const bad of [null, { title: '' }, { run_id: 'A' }, { run_id: 'a-' }, { run_id: 'a'.repeat(65) },
    { run_id: 1 }, { body: [] }, { title: false }, { title: '\n' }, { body: 'a\u0085b' },
    { title: 'a'.repeat(65) }, { body: 'a'.repeat(161) }, { body: 'a\u2028b' }])
    expect(() => showTaskNotice(windowStub(false), bad && { ...value, ...bad })).toThrow()
  expect(native.show).not.toHaveBeenCalled()
})
test('앞 창에서는 생략하고 최소화된 창은 누르면 복원한 뒤 해당 작업을 엽니다', () => {
  showTaskNotice(windowStub(true), value)
  expect(native.show).not.toHaveBeenCalled()
  const win = windowStub(true, true)
  showTaskNotice(win, value)
  const item: EventEmitter = native.show.mock.calls[0][0]
  item.emit('click')
  item.emit('click')
  expect(win.restore).toHaveBeenCalledOnce()
  expect(win.focus).toHaveBeenCalledOnce()
  expect(win.webContents.send).toHaveBeenCalledOnce()
  expect(win.webContents.send).toHaveBeenCalledWith('task:open', 'a1')
})
test('미지원, 표시 예외, 실패와 닫힘 뒤에는 클릭을 처리하지 않습니다', () => {
  const win = windowStub(false)
  native.supported.mockReturnValueOnce(false)
  showTaskNotice(win, value)
  expect(native.show).not.toHaveBeenCalled()
  native.show.mockImplementationOnce(() => { throw new Error() })
  showTaskNotice(win, value)
  for (const action of ['failed', 'close']) {
    showTaskNotice(win, value)
    const item = native.show.mock.calls.at(-1)![0]
    item.emit(action)
    item.emit('click')
  }
  expect(win.focus).not.toHaveBeenCalled()
})

test('대화 알림은 대화 ID만 허용하고 클릭하면 대화 열기를 요청합니다', () => {
  const win = windowStub(false)
  const chat_id = '12345678-abcd-abcd-abcd-123456789abc'
  const notice = { chat_id, title: '답변이 왔어요', body: '질문' }
  for (const bad of [{ chat_id: 'a1' }, { chat_id: 1 }, { chat_id: [chat_id] },
    { chat_id: chat_id + '/' }, { run_id: 'a1' }, { body: '두\n줄' }])
    expect(() => showTaskNotice(win, { ...notice, ...bad })).toThrow()
  showTaskNotice(windowStub(true), notice)
  expect(native.show).not.toHaveBeenCalled()
  showTaskNotice(win, notice)
  const item: EventEmitter = native.show.mock.calls[0][0]
  item.emit('click')
  expect(win.focus).toHaveBeenCalledOnce()
  expect(win.webContents.send).toHaveBeenCalledWith('chat:open-conversation', chat_id)
})
