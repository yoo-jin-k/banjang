import { useState } from 'react'
import type { Card } from './chatStore'
import { labels, workflowAgent } from './RunInfo'
import { runDetailQuery } from './runDetailQuery'
import { useQuery } from '@tanstack/react-query'
import type { Api, Detail } from './api'

const names = ['테스트', '검토', '승인', '병합 전 테스트', '병합'] as const
type Name = typeof names[number]
type Outcome = '못 마침' | '통과' | '실패' | '생략' | '진행 중' | '아직 안 함' | '기록 부족'
type Result = { status: Outcome; count: number; reason?: string; failures?: string[] }

export function checkResults(detail: Detail) {
  const results = new Map<Name, Result>()
  const workflow = detail.events.find(event => event.payload.workflow)?.payload.workflow as
    { tests?: { command?: string[] } | null } | undefined
  const command = workflow?.tests?.command
  let skip = workflow?.tests === null || (command?.length === 1 && command[0] === '/usr/bin/true')
  function record(name: Name, status: Outcome, reason?: string) {
    const last = results.get(name)
    const count = (last?.count ?? 0) + (last?.status === '진행 중' || status === '아직 안 함' ? 0 : 1)
    const failures = last?.status === '실패'
      ? [...(last.failures ?? []), last.count + '회 실패' + (last.reason ? ', ' + last.reason : '')] : last?.failures
    results.set(name, { status, count, reason, ...(failures && { failures }) })
  }
  function begin(state: unknown) {
    if (state === 'testing') record('테스트', '진행 중')
    if (state === 'reviewing') record('검토', '진행 중')
    if (state === 'awaiting_approval') record('승인', '진행 중')
    if (state === 'merging') {
      record('병합 전 테스트', skip ? '생략' : '진행 중')
      record('병합', '진행 중')
    }
  }
  for (const { type, payload } of detail.events) {
    if (type === 'step_started') {
      if (payload.step !== 'merging' || results.get('병합')?.status !== '진행 중') begin(payload.step)
    }
    if (type === 'step_finished' && payload.step === 'testing' && payload.summary === '테스트 생략')
      skip = true
    if (type !== 'state_changed') continue
    const { from, to } = payload
    const reason = String(payload.reason || '')
    if (from === 'testing') {
      skip ||= reason === '테스트 생략'
      record('테스트', to !== 'reviewing' ? '실패' : skip ? '생략' : '통과', reason)
    }
    if (from === 'reviewing') {
      const status = payload.review === 'passed' ? '통과'
        : payload.review === 'changes_requested' ? '실패'
        : payload.review === 'unfinished' ? '못 마침'
        : payload.review === 'skipped' || reason === '검토 생략' ? '생략'
        : to === 'awaiting_approval' ? '통과' : '실패'
      record('검토', status, reason)
    }
    if (from === 'awaiting_approval') record('승인', to === 'merging' ? '통과' : '실패', reason)
    if (from === 'merging') {
      // 병합과 직전 테스트가 하나의 전이로 기록되므로 성공 근거가 없으면 통과로 추정하지 않습니다.
      const failed = reason.startsWith('병합 전 테스트 실패')
      if (!skip || results.get('병합 전 테스트')?.status !== '생략')
        record('병합 전 테스트', failed ? '실패'
          : skip || reason.includes('테스트 관문 없이') || reason.includes('이미 원본에') ? '생략'
          : reason.includes('병합 전 테스트 통과') ? '통과' : '기록 부족', reason)
      record('병합', failed ? '아직 안 함' : to === 'succeeded' ? '통과' : '실패', reason)
    }
    begin(to)
  }
  if (!detail.events.some(event => event.type === 'state_changed' || event.type === 'step_started'))
    begin(detail.state)
  return results
}

export function Checks({ api, ids, cards }: { api: Api; ids: string[]; cards: Map<string, Card> }) {
  return <>
    {!ids.length && <p className="text-muted mt-3">아직 맡긴 작업이 없습니다.</p>}
    {ids.map(id => <RunChecks card={cards.get(id)} key={id} api={api} id={id} />)}
  </>
}

function RunChecks({ api, id, card }: { api: Api; id: string; card?: Card }) {
  const query = useQuery({
    ...runDetailQuery(api, id),
    staleTime: Infinity,
  })
  if (query.error) return <button className="border bg-panel px-3 py-1 text-failure hover:bg-raised" onClick={() => void query.refetch()}>{id} 검사 조회 실패, 다시 시도</button>
  if (!query.data) return <p role="status">검사 조회 중…</p>
  const results = checkResults(query.data)
  const { run, state, events } = query.data
  const agent = card?.agent ?? workflowAgent(events)
  return <section className="border-b p-4">
    <div className="flex gap-2 mb-3 items-center">
      <h3 className="font-semibold truncate">{card?.title || run.task}</h3>
      <span className="text-muted text-xs">{agent && (agent.kind === 'claude' ? 'Claude' : 'Codex')}</span>
      <span className="ml-auto shrink-0">{run.stopped ? '멈춤' : labels[state]}</span>
    </div>
    {!results.size && state === 'implementing' ? <p>구현이 끝나면 검사합니다</p> :
      state === 'created' ? <p>아직 시작하지 않았습니다</p> : names.map(name => {
        const result = results.get(name)
        return <div key={name} className="grid grid-cols-[6rem_4rem_minmax(0,1fr)_auto] gap-2 mb-2 text-xs">
          <span>{name}</span>
          <span className={result?.status === '실패' ? 'text-failure' : result?.status === '통과' ? 'text-success'
            : result?.status === '진행 중' ? 'text-running' : 'text-muted'}>{result?.status ?? '아직 안 함'}</span>
          <div className="text-muted">
            {result?.reason && <Reason text={result.reason} />}
            {result?.failures?.map(text => <div key={text} className="text-failure"><Reason text={text} /></div>)}
          </div>
          <span>{result?.count ? result.count + '회' : ''}</span>
        </div>
      })}
  </section>
}

function Reason({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return <button className={'block text-left w-full ' + (open ? 'whitespace-pre-wrap break-all' : 'truncate')}
    aria-expanded={open} onClick={() => setOpen(!open)}>{open ? text : text.split(/\r?\n/)[0]}</button>
}
