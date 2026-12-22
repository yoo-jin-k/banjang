import { test, vi, expect } from 'vitest'
import { createApi, subscribe } from '../src/renderer/src/api'
import { sections } from '../src/renderer/src/patch'

const connection = { port: 2345, token: 'test' }
test('인증 헤더와 오류 형식을 처리한다', async () => {
  const send = vi
    .fn()
    .mockResolvedValue(
      Response.json(
        { error: { code: 'conflict', message: '이미 실행 중입니다.' } },
        { status: 409 },
      ),
    )
  vi.stubGlobal('fetch', send)
  await expect(createApi(connection).action('abc', 'reject', '검토')).rejects.toThrow(
    '이미 실행 중입니다. (409)',
  )
  expect(send).toHaveBeenCalledWith(
    'http://127.0.0.1:2345/api/runs/abc/reject',
    expect.objectContaining({
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: '{"reason":"검토"}',
    }),
  )
})
test('인증 후 마지막 이벤트부터 구독하며 중복을 무시한다', () => {
  vi.useFakeTimers()
  class Socket {
    static all: Socket[] = []
    send = vi.fn()
    close = vi.fn()
    onopen!: () => void
    onclose!: () => void
    onmessage!: (event: { data: string }) => void
    constructor() {
      Socket.all.push(this)
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  const changed = vi.fn()
  const stop = subscribe(connection, 'abc', 5, changed, vi.fn())
  try {
    const first = Socket.all[0]
    first.onopen()
    expect(first.send.mock.calls.map(([s]) => JSON.parse(s))).toEqual([
      { type: 'auth', token: 'test' },
      { type: 'subscribe', run_id: 'abc', after_seq: 5 },
    ])
    for (const seq of [6, 6])
      first.onmessage({ data: JSON.stringify({ type: 'event', run_id: 'abc', event: { seq } }) })
    expect(changed).toHaveBeenCalledTimes(1)
    first.onclose()
    vi.advanceTimersByTime(1600)
    const next = Socket.all[1]
    next.onopen()
    expect(JSON.parse(next.send.mock.calls[1][0])).toEqual({
      type: 'subscribe',
      run_id: 'abc',
      after_seq: 6,
    })
  } finally {
    stop()
    vi.useRealTimers()
  }
})
test('통합 diff를 파일별 수정 전후로 나눈다', () => {
  const files = sections(
    'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/b b/b\n--- /dev/null\n+++ b/b\n@@ -0,0 +1 @@\n+added',
  )
  expect(files.map((f) => f.name)).toEqual(['a', 'b'])
  expect(files[0].left).toContain('old')
  expect(files[0].right).toContain('new')
  expect(files[1].left).not.toContain('added')
})
