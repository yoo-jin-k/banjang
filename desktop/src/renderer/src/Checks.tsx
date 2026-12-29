import { runDetailQuery } from './runDetailQuery'
import { useQuery } from '@tanstack/react-query'
import type { Api, Detail } from './api'
import { ProjectTestButton } from './ProjectTestButton'

const names = ['테스트', '검토', '승인', '병합 전 테스트', '병합'] as const
type Name = typeof names[number]
type Outcome = '못 마침' | '통과' | '실패' | '생략' | '진행 중' | '아직 안 함' | '기록 부족'
type Result = { status: Outcome; count: number; reason?: string }

export function checkResults(detail: Detail) {
  const results = new Map<Name, Result>()
  const workflow = detail.events.find(event => event.payload.workflow)?.payload.workflow as
    { tests?: { command?: string[] } | null } | undefined
  const command = workflow?.tests?.command
  let skip = workflow?.tests === null || (command?.length === 1 && command[0] === '/usr/bin/true')
  function record(name: Name, status: Outcome, reason?: string) {
    const last = results.get(name)
    const count = (last?.count ?? 0) + (last?.status === '진행 중' || status === '아직 안 함' ? 0 : 1)
    results.set(name, { status, count, reason })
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
    const reason = String(payload.reason || '실패 사유가 기록되지 않았습니다.')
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

export function Checks({ api, repo, ids }: { api: Api; repo?: string; ids: string[] }) {
  return <>
    <h2 className="text-sm mb-2">검사</h2>
    {repo && <ProjectTestButton key={repo} api={api} repo={repo} />}
    {!ids.length && <p className="text-muted mt-3">아직 맡긴 작업이 없습니다.</p>}
    {ids.map(id => <RunChecks key={id} api={api} id={id} />)}
  </>
}

function RunChecks({ api, id }: { api: Api; id: string }) {
  const query = useQuery({
    ...runDetailQuery(api, id),
    staleTime: Infinity,
  })
  if (query.error) return <button className="border bg-panel px-3 py-1 text-failure hover:bg-raised" onClick={() => void query.refetch()}>{id} 검사 조회 실패, 다시 시도</button>
  if (!query.data) return <p role="status">검사 조회 중…</p>
  const results = checkResults(query.data)
  return (
    <section className="card mt-3 p-3">
      <h3 className="font-semibold truncate mb-3">{query.data.run.task}</h3>
      {names.map(name => {
        const result = results.get(name)
        return <div key={name} className="mb-2">
          <div className="flex items-center justify-between">
            <span>{name}</span>
            <span className={'rounded-full bg-raised px-2 ' +
              (result?.status === '실패' ? 'text-failure' : result?.status === '통과' ? 'text-success' : 'text-muted')}>
              {result?.status ?? '아직 안 함'}{result && result.count > 1 && ' (' + result.count + '회)'}
            </span>
          </div>
          {(result?.status === '실패' || result?.status === '못 마침') && <details className="text-xs text-muted">
            <summary>{name} {result.status} 이유</summary>
            <p className="whitespace-pre-wrap break-all">{result.reason}</p>
          </details>}
        </div>
      })}
    </section>
  )
}
