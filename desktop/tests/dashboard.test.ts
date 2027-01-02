import { expect, test } from 'vitest'
import { classify, dashboardModel, groupsFor } from '../src/renderer/src/dashboardModel'
import type { Run } from '../src/renderer/src/api'
import type { Conversation } from '../src/renderer/src/chatStore'
import { stageIndex } from '../src/renderer/src/stages'

function run(id: string, status: Run['status'], stopped = false): Run {
  return { id, task: id, repo: '/sample', status, stopped, created_at: '2026-01-01', finished_at: null }
}
const runs = [run('queue','created'), run('done','failed'), run('stop','testing',true),
  run('active','implementing'), run('review','awaiting_approval'), { ...run('new','testing'), created_at: '2026-02-01' }]
function chat(title: string, ids: string[]): Conversation {
  const agent = { kind: 'codex' as const }
  return { id: title, title, repo: '/sample', lead: agent, worker: agent, reviewer: null, path: '',
    createdAt: '2026-01-01', updatedAt: '2026-01-01', contextStart: 0,
    messages: ids.length ? [{ role: 'assistant', text: title,
      cards: ids.map(id => ({ agent, id, task: id, runId: id })) }] : [] }
}

test('종료와 멈춤을 우선하고 상태별 개수의 합이 중복 없는 전체와 같습니다', () => {
  for (const state of ['succeeded','failed','rejected','usage_limited'] as const)
    expect(classify({ state, stopped: true, ordered: false })).toBe('끝남')
  const model = dashboardModel([...runs, runs[1]], [], new Map())
  const { 전체, ...counts } = model.counts
  expect(counts).toEqual({ 대기: 1, 끝남: 1, 멈춤: 1, '진행 중': 2, '승인 대기': 1 })
  expect(Object.values(counts).reduce((a,b) => a+b)).toBe(전체)
  expect(groupsFor(model, '전체', false)[0].items.map(row => row.run.id))
    .toEqual(['review','new','active','stop','queue','done'])
})

test('빈 새 대화는 빼고 중복 카드는 한 번만 배정하며 나머지는 마지막 묶음에 둡니다', () => {
  const model = dashboardModel(runs, [chat('새 대화',[]), chat('빈 반장',[]),
    chat('예약',['review','review']), chat('정리',['review','done'])], new Map())
  expect(model.leads).toHaveLength(3)
  const groups = groupsFor(model, '전체', true)
  expect(groups[0].chat?.title).toBe('예약')
  expect(groups.at(-1)?.chat).toBeUndefined()
  expect(groups.at(-1)?.items).toHaveLength(4)
  expect(groups.flatMap(g => g.items)).toHaveLength(6)
  expect(groupsFor(model, '끝남', true).map(g => g.chat?.title)).toEqual(['정리'])
})

test('실패 단계는 마지막 전이 직전 단계입니다', () => {
  const failed = { ...run('failed','failed'), finished_at: '2026-01-02' }
  expect(stageIndex(failed, { run: failed, state: 'failed', attempt: 1, events: [
    { type: 'state_changed', seq: 1, created_at: failed.created_at, payload: { from: 'reviewing', to: 'failed' } },
  ] })).toBe(2)
})

test('직접 맡긴 일은 반장과 미연결 실행에서 분리하고 빈 일꾼은 세지 않습니다', () => {
  const model = dashboardModel(runs, [
    chat('예약', ['active']), { ...chat('직접', ['review']), kind: 'worker' },
    { ...chat('이름만 있음', []), kind: 'worker' },
  ], new Map())
  expect(model.leads.map(item => item.title)).toEqual(['예약'])
  const groups = groupsFor(model, '전체', true)
  expect(groups.map(g => g.items.length)).toEqual([1, 1, 4])
  expect(groups[1].items[0].chat?.kind).toBe('worker')
  expect(groups[2].items.every(row => !row.chat)).toBe(true)
  const { 전체, ...counts } = model.counts
  expect(전체).toBe(runs.length)
  expect(Object.values(counts).reduce((a,b) => a + b)).toBe(전체)
  expect(groupsFor(model, '승인 대기', true)).toHaveLength(1)
})
