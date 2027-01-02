// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { patchLines } from '../src/renderer/src/patchLines'
import { InlinePatch } from '../src/renderer/src/InlinePatch'
import { remaining } from '../src/renderer/src/UsageButton'
import { elapsed, workerSummary } from '../src/renderer/src/TaskPanel'

afterEach(cleanup)

test('여러 구간과 헤더 기호를 포함한 본문의 줄 번호를 구분합니다', () => {
  const rows = patchLines('--- a/a\n+++ b/a\n@@ -3,2 +3,2 @@\n context\n----a\n++++b\n@@ -9 +12 @@ name\n-x\n+y\n')
  expect(rows?.filter(row => row.sign)).toEqual([
    { number: 3, sign: ' ', text: 'context' },
    { number: 4, sign: '-', text: '---a' },
    { number: 4, sign: '+', text: '+++b' },
    { number: 9, sign: '-', text: 'x' },
    { number: 12, sign: '+', text: 'y' },
  ])
})

test.each([
  ['새 파일', '--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+내용', '+'],
  ['삭제', '--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-내용', '-'],
  ['이름 변경', 'rename from a\nrename to b\n@@ -1 +1 @@\n-a\n+내용', '+'],
])('%s의 줄 번호와 마지막 줄바꿈 없음을 유지합니다', (_, diff, sign) => {
  const last = '\\ No newline at end of file'
  const rows = patchLines(diff + '\n' + last)
  expect(rows?.at(-2)).toEqual({ number: 1, text: '내용', sign })
  expect(rows?.at(-1)?.text).toBe(last)
})

test.each(['diff --cc x\n@@@ -1 -2 +3 @@@\n++x', 'rename from a\nrename to b', '@@ -1 +1 @@\n-x'])(
  '충돌이나 불완전한 구간은 원문을 표시합니다 (%s)', diff => {
    expect(patchLines(diff)).toBeNull()
    const { container } = render(<InlinePatch diff={diff} />)
    expect(container.querySelector('pre')?.textContent).toBe(diff)
  })

test('긴 변경은 처음 2000줄만 그립니다', () => {
  const { container } = render(<InlinePatch diff={'@@ -0,0 +1,2000 @@\n' + '+a\n'.repeat(2000)} />)
  expect(container.querySelectorAll('[data-sign]')).toHaveLength(2000)
  fireEvent.click(screen.getByText('더 보기'))
  expect(container.querySelectorAll('[data-sign]')).toHaveLength(2001)
  expect(screen.queryByText('더 보기')).toBeNull()
})

test('남은 한도는 0에서 100 사이이고 경과 시간은 단계 시작을 기준으로 합니다', () => {
  expect([-1, 0, 42, 80, 101].map(remaining)).toEqual([100, 100, 58, 20, 0])
  expect(elapsed('2026-01-01T00:00:00Z', Date.parse('2026-01-01T00:01:12Z'))).toBe('1분 12초')
})

test.each<[string, string[], string]>([
  ['검토 생략', ['마감일 추가'], '마감일 추가'],
  ['검토 통과', ['마감일 추가'], '마감일 추가'],
  ['의견 반영 뒤', ['마감일 추가', '날짜 형식 수정'], '날짜 형식 수정'],
  ['구현 요약 없음', [''], '검토 생략'],
])('승인 대기 작업 요약을 선택합니다 (%s)', (label, work, expected) => {
  const review = label === '검토 통과' ? label : '검토 생략'
  const finished = (step: string, summary: string) => ({
    type: 'step_finished', seq: 1, created_at: '', payload: { step, summary },
  })
  const events = [
    ...work.map(summary => finished('implementing', summary)),
    finished('testing', '테스트 통과'), finished('reviewing', review),
  ]
  expect(workerSummary(events, true)).toBe(expected)
  expect(workerSummary(events, false)).toBe(review)
})
