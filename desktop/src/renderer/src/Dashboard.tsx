import { useEffect, useRef, useState, type ComponentType, type MouseEventHandler, type ReactNode } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Plus, RotateCw, X, History } from 'lucide-react'
import { AppliedInstructions } from './AppliedInstructions'
import { dependencies, type Api, type Detail, type Run } from './api'
import { useChat, type Conversation } from './chatStore'
import { dashboardModel, filters, groupsFor, type Filter, type Row } from './dashboardModel'
import { approvalDiffQuery, revisionSeq, runDetailQuery } from './runDetailQuery'
import { useNames } from './names'
import { Badge, RelativeTime, useNow, workflowAgent } from './RunInfo'
import { stages, stageIndex, stagePhase } from './stages'
import { elapsed } from './TaskPanel'
import { Button } from './components/ui/button'
import { checkResults } from './Checks'
import { ChangeList, PreviewBoundary, reasons, useChanges, changeInterval } from './WorkspaceFiles'
import { InlinePatch } from './InlinePatch'
import helmet from './helmet-mark.svg'

type Props = {
  api: Api
  narrow: boolean
  runs: Run[]
  notice: ReactNode
  start: MouseEventHandler<HTMLButtonElement>
  starting: boolean
  refresh: () => void
  history: () => void
  view: (id: string) => void
  chat: (id: string) => void
  Decisions: ComponentType<{ api: Api; detail: Detail; id: string; ready: boolean; compact: boolean }>
}
const empty = '아직 맡긴 작업이 없습니다'
export function Dashboard({ api, narrow, runs, notice, start, starting, refresh, history, view, chat, Decisions }: Props) {
  const chats = useChat(state => state.conversations)
  const { lead, worker } = useNames()
  const [filter, setFilter] = useState<Filter>('전체')
  const [grouped, setGrouped] = useState(true)
  const [selected, select] = useState<string>()
  const list = useRef<HTMLDivElement>(null)
  const active = [...new Set(runs.filter(run => !run.finished_at).map(run => run.id))]
  // 대화에 배정된 실행은 왼쪽 목록의 useWorkers가 이미 갱신합니다.
  const watched = new Set(chats.flatMap(chat => chat.messages.flatMap(turn => turn.cards.map(card => card.runId))))
  const details = useQueries({ queries: active.map(id => runDetailQuery(api, id, !watched.has(id))) })
  const model = dashboardModel(runs, chats, new Map(active.map((id,i) => [id, details[i].data])))
  const groups = groupsFor(model, filter, grouped)
  const current = model.rows.find(row => row.run.id === selected)
  function close() {
    select(undefined)
    const row = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('[data-run]') ?? [])
      .find(el => el.dataset.run === selected)
    const target = row ?? list.current?.querySelector<HTMLElement>('[aria-selected=true]')
    queueMicrotask(() => target?.focus())
  }
  useEffect(() => {
    if (!selected) return
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) close()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  })
  return <div className="relative flex flex-1 min-h-0" data-dashboard="">
    <div ref={list} inert={narrow && !!current} className="flex flex-col min-w-0 flex-1">
      <header className="flex flex-wrap items-center px-5 pt-4 pb-2 gap-2">
        <h1 className="mr-auto">전체 작업</h1>
        <span className="text-muted text-xs break-all">{lead} {model.leads.length}명, {worker} {model.rows.length}명</span>
        <Button size="icon" variant="ghost" title="실행 목록" aria-label="실행 목록" onClick={history}><History /></Button>
        <Button onClick={start} disabled={starting} title="순서표 선택"><Plus />새 실행</Button>
        <Button size="icon" variant="ghost" aria-label="새로고침" title="새로고침" onClick={refresh}><RotateCw /></Button>
      </header>
      <div className="flex flex-wrap gap-2 items-center justify-between px-4 pb-2 border-b">
        <div className="flex flex-wrap" role="tablist" aria-label="작업 상태">
          {filters.map((name,i) => <button key={name} role="tab" aria-selected={filter === name}
            tabIndex={filter === name ? 0 : -1} onClick={() => setFilter(name)}
            className="tab flex gap-1 items-center" onKeyDown={event => {
              const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
              if (!delta) return
              event.preventDefault()
              const next = (i + delta + filters.length) % filters.length
              setFilter(filters[next])
              event.currentTarget.parentElement?.querySelectorAll('button')[next].focus()
            }}>{name} <span className="text-xs tabular-nums">{model.counts[name]}</span></button>)}
        </div>
        <Button variant="outline" size="sm" aria-pressed={grouped} onClick={() => setGrouped(!grouped)}>
          <span className={'rounded-full size-2 ' + (grouped ? 'bg-running' : 'bg-muted')} />{lead}별로 묶기
        </Button>
      </div>
      {notice ?? <div className="overflow-auto flex-1 px-5 pb-5">
        {!groups.length && <p className="center text-muted">{filter === '전체' ? empty : '해당 상태의 작업이 없습니다'}</p>}
        {groups.map(group => <Group key={filter + (group.chat?.id ?? String(grouped) + (group.items[0]?.chat?.kind ?? ''))}
          {...group} grouped={grouped} fold={filter === '전체'} open={chat} worker={worker}
          api={api} select={select} selected={selected} />)}
      </div>}
    </div>
    {current && <Inspector key={current.run.id} api={api} row={current} rows={model.rows}
      view={view} close={close} Decisions={Decisions} />}
  </div>
}

type Selection = { api: Api; select: (id: string) => void; selected?: string }
function Group({ items, chat, open, grouped, fold, worker, ...selection }: Selection & {
  items: Row[]; chat?: Conversation; open: Props['chat']; grouped: boolean; fold: boolean; worker: string
}) {
  const lead = useNames(state => state.lead)
  const [expanded, expand] = useState(false)
  const [limit, more] = useState(20)
  const done = fold ? items.filter(row => row.filter === '끝남').length : 0
  const rows = expanded ? items : items.slice(0, items.length - done)
  return <section className="mt-4">
    {grouped && <h2 className="flex gap-2 items-center px-2 py-2">
      {chat && <img src={helmet} alt="" className="size-5" />}
      {chat ? <><button className="truncate font-semibold hover:underline" onClick={() => open(chat.id)}>{chat.title}</button>
        <span className="truncate text-xs text-muted">{chat.repo.split('/').at(-1)}</span></> : items[0]?.chat?.kind === 'worker' ? lead + ' 없이 맡긴 작업' : '대화에 없는 작업'}
      <span className="shrink-0 text-xs text-muted ml-auto">{worker} {items.length}명</span>
    </h2>}
    {!items.length && <p className="p-3 text-muted">{empty}</p>}
    {rows.slice(0,limit).map(row => <Worker key={row.run.id} row={row} {...selection} />)}
    {rows.length > limit && <Button variant="ghost" onClick={() => more(limit + 20)}>더 보기</Button>}
    {!!done && <Button variant="ghost" aria-expanded={expanded} onClick={() => expand(!expanded)}>
      끝난 {worker} {done}명 {expanded ? '접기' : '보기'}</Button>}
  </section>
}

function agentName(row: Row, detail?: Detail) {
  const agent = row.card?.agent ?? workflowAgent(detail?.events ?? [])
  return agent ? agent.kind === 'claude' ? 'Claude' : 'Codex' : '—'
}
function Timer({ start }: { start: string }) {
  return <>{elapsed(start, useNow(1000))}</>
}
function Worker({ row, api, selected, select }: Selection & { row: Row }) {
  const { run, badge } = row
  const ref = useRef<HTMLButtonElement>(null)
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!run.finished_at || !ref.current || visible) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true)
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [visible, run.finished_at])
  const { data } = useQuery({ ...runDetailQuery(api, run.id, !!run.finished_at && visible), gcTime: run.finished_at ? Infinity : undefined })
  const index = stageIndex(run, data)
  const step = Math.min(index, stages.length - 1)
  const start = data?.events.findLast(e => e.type === 'state_changed' || e.type === 'step_started')?.created_at ?? run.created_at
  return <button ref={ref} data-run={run.id} aria-pressed={selected === run.id} onClick={() => select(run.id)}
    className="grid grid-cols-[minmax(0,1fr)_18%_8rem_4rem_5rem] gap-2 items-center w-full rounded-lg hover:bg-raised aria-pressed:bg-raised px-3 py-3 text-left">
    <span className="truncate" title={row.title}>{row.title}</span>
    <span role="img" aria-label={step < 0 ? '단계 정보 없음' : '5단계 중 ' + (step+1) + '단계 ' + stages[step][1]}
      className="flex gap-1">
      {stages.map(([key],i) => {
        const phase = stagePhase(index, i, !!badge.stopped || row.filter === '끝남')
        const tone = phase === 'done' ? 'bg-success' : phase === 'next' ? 'bg-line'
          : phase === 'stopped' ? badge.stopped ? 'bg-stopped' : 'bg-failure'
          : row.filter === '승인 대기' ? 'bg-waiting' : 'bg-running'
        return <span key={key} className={'h-1.5 rounded-full flex-1 ' + tone} />
      })}
    </span>
    <span className="truncate"><Badge {...badge} /></span>
    <span className="text-muted text-xs">{agentName(row,data)}</span>
    <span className="truncate text-right text-xs text-muted">{row.filter === '진행 중'
      ? <Timer start={start} /> : <RelativeTime value={run.finished_at ?? data?.events.at(-1)?.created_at ?? run.created_at} />}</span>
  </button>
}

const removed = '작업 폴더가 정리되어 변경 내용을 볼 수 없습니다.'
function Inspector({ api, row, rows, view, close, Decisions }: Pick<Props, 'api' | 'view' | 'Decisions'> & {
  row: Row; rows: Row[]; close: () => void
}) {
  const { id, repo } = row.run
  const lead = useNames(state => state.lead)
  const query = useQuery({ ...runDetailQuery(api, id), staleTime: row.run.finished_at ? 0 : Infinity, refetchInterval: false })
  const detail = query.data
  const revision = revisionSeq(detail)
  const waiting = detail?.state === 'awaiting_approval'
  const diff = useQuery({ ...approvalDiffQuery(api, id, detail), retry: false })
  const tree = detail?.events.findLast(e => ['worktree_created','worktree_removed'].includes(e.type))
  const gone = tree?.type === 'worktree_removed' || (!!detail?.run.finished_at && !tree)
  const changes = useChanges(api, repo, id, !!detail && !gone && (!!tree || waiting))
  const files = changes.data?.changes ?? []
  const [chosen, choose] = useState<string>()
  const path = files.find(file => file.path === chosen)?.path ?? files[0]?.path
  const patch = useQuery({
    queryKey: ['workspace', repo, id, revision, detail?.state, 'diff', path],
    enabled: !!path && !gone && changes.isSuccess,
    queryFn: () => api.workspace('diff', repo, id, path),
    retry: false, gcTime: 0,
    refetchInterval: q => q.state.error?.message.endsWith('(409)') ? false :
      changeInterval(files.length, !!changes.data?.truncated),
  })
  const unavailable = gone || [diff, changes, patch].some(q => q.error?.message.endsWith('(409)'))
  const summary = detail?.events.findLast(e => typeof e.payload.summary === 'string' && e.payload.summary)?.payload.summary
  const checks = detail && checkResults(detail)
  const parents = dependencies(detail)
  const before = parents.length ? parents.map(p => rows.find(r => r.run.id === p.run_id)?.title ?? p.id)
    : row.card?.depends_on?.map(key => rows.find(r => r.chat === row.chat && r.card?.id === key)?.title ?? key)
  const label = (name: '테스트' | '검토') => checks?.get(name)?.status ?? '아직 안 함'
  return <aside aria-label="작업 상세"
    className="w-[370px] max-[1020px]:absolute max-[1020px]:inset-0 max-[1020px]:w-full z-10 flex flex-col border-l shrink-0 bg-panel">
    <header className="flex items-center gap-2 border-b px-4 py-3">
      <h2 className="font-semibold truncate mr-auto" title={row.title}>{row.title}</h2>
      <Button autoFocus aria-label="상세 닫기" variant="ghost" size="icon" onClick={close}><X /></Button>
    </header>
    <div className="flex-1 overflow-auto p-4 space-y-4 break-words">
      <Badge {...row.badge} />
      {query.error ? <Button onClick={() => void query.refetch()}>상세 조회 실패, 다시 시도</Button>
        : !detail ? <p role="status">불러오는 중…</p> : <>
          <AppliedInstructions detail={detail} />
          {typeof summary === 'string' && <p className="whitespace-pre-wrap">{summary}</p>}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 [&_dt]:text-muted">
            <dt>{row.chat?.kind === 'worker' ? '대화' : lead}</dt><dd>{row.chat?.title ?? '대화에 없는 작업'}</dd>
            <dt>담당 AI</dt><dd>{agentName(row,detail)}</dd>
            <dt>테스트</dt><dd>{label('테스트')}</dd>
            <dt>검토</dt><dd>{label('검토')}</dd>
            {!!before?.length && <><dt>선행 작업</dt><dd>{before.join(', ')}</dd></>}
          </dl>
          <PreviewBoundary key={path}>
            {unavailable ? <p className="text-muted">{removed}</p> : <>
              {waiting && diff.error && <Button onClick={() => void diff.refetch()}>변경 확인 실패, 다시 시도</Button>}
              {changes.error ? <Button onClick={() => void changes.refetch()}>변경 조회 실패, 다시 시도</Button>
                : changes.data ? <>
                  <ChangeList changes={files} open={choose} selected={path} />
                  {changes.data.truncated && <p>변경 파일 일부만 표시합니다.</p>}
                  {path && (patch.error ? <Button onClick={() => void patch.refetch()}>코드 조회 실패, 다시 시도</Button>
                    : !patch.data ? <p>불러오는 중…</p> : patch.data.reason ? <p>{reasons[patch.data.reason]}</p>
                    : <InlinePatch diff={patch.data.content ?? ''} />)}
                </> : <p>{changes.isFetching ? '불러오는 중…' : '변경된 파일이 없습니다.'}</p>}
            </>}
          </PreviewBoundary>
        </>}
    </div>
    <div className="border-t p-3 space-y-2 overflow-auto max-h-[45%]">
      <Button className="w-full" variant="outline" onClick={() => view(id)}>진행과 기록 보기</Button>
      {detail && !detail.run.finished_at && !row.run.finished_at && <Decisions compact api={api} id={id}
        detail={detail} ready={!query.isError && !unavailable && diff.isSuccess && !diff.isFetching} />}
    </div>
  </aside>
}
