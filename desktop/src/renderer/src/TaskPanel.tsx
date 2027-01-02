import { ConversationText } from './ConversationText'
import { useNames } from './names'
import { BrowserPanel, useChanges, type BrowserState } from './WorkspaceFiles'
import { runDetailQuery } from './runDetailQuery'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Maximize2, Minimize2, PanelRight } from 'lucide-react'
import { Button } from './components/ui/button'
import { useChat, type Card } from './chatStore'
import { dependencies, type Api, type Detail, type Run } from './api'
import { labels, runBadgeProps, StopButton, useNow, workflowAgent, date } from './RunInfo'
import { Checks } from './Checks'
import type { WorkerRows as Rows } from './Projects'

type Props = {
  api: Api
  browser: BrowserState
  runs: Run[]
  current?: string
  rows?: Rows
  view: (id: string) => void
  pending: boolean
  error: boolean
  visible: boolean
  chatRepo: string
  insert: (message: string) => boolean
  children: ReactNode
}

function move(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]'))
  const i = buttons.findIndex(button => button === event.target)
  if (i < 0) return
  event.preventDefault()
  const next = buttons[(i + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length]
  next.focus()
  next.click()
}

function useTabs() {
  return [useNames(state => state.worker), '파일', '변경', '검사', '웹']
}

export function PanelTabs({ browser, count, large, toggle, close }: {
  browser: BrowserState; count: number; large: boolean; toggle: () => void; close: () => void
}) {
  const tabs = useTabs()
  const size = large ? '작게 보기' : '크게 보기'
  const Resize = large ? Minimize2 : Maximize2
  const counts = [count, 0, browser.id && browser.changes.data?.changes?.length]
  return <div className="panel-bar flex items-center h-full border-l shrink-0 px-2">
    <div role="tablist" aria-label="작업 패널" onKeyDown={move} className="flex min-w-0 h-full">
      {tabs.map((name, index) => <button key={index} role="tab" aria-label={name} title={name}
        aria-selected={browser.tab === index} tabIndex={browser.tab === index ? 0 : -1}
        className="truncate rounded-none px-2 text-muted border-b-2 border-transparent aria-selected:text-ink aria-selected:border-ink"
        onClick={() => browser.setTab(index)}>{name}{counts[index] ? ' ' + counts[index] : ''}</button>)}
    </div>
    <Button size="icon" variant="ghost" className="ml-auto" title={size} aria-label={size} onClick={toggle}><Resize /></Button>
    <Button size="icon" variant="ghost" title="작업 패널 닫기" aria-label="작업 패널 닫기" onClick={close}><PanelRight /></Button>
  </div>
}

export function TaskPanel(props: Props) {
  const { current, rows, runs, api, browser, visible } = props
  const [search, setSearch] = useState('')
  const tabs = useTabs()
  const conversations = useChat(state => state.conversations)
  const cards = new Map<string, Card>()
  for (const item of conversations) for (const turn of item.messages)
    for (const card of turn.cards) if (card.runId) cards.set(card.runId, card)
  const byId = new Map(runs.map(run => [run.id, run]))
  const query = search.trim().toLowerCase()
  const matches = rows || !visible || browser.tab !== 0 ? [] : runs.filter(run =>
    [run.task, cards.get(run.id)?.title].some(value => value?.toLowerCase().includes(query)))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  const tab = visible ? browser.tab : -1
  return <aside hidden={!visible} aria-label="작업" className="task-panel flex flex-col shrink-0 border-l bg-panel">
    <div role="tabpanel" aria-label={tabs[browser.tab]} className="flex flex-col min-h-0 flex-1 overflow-auto">
      {tab === 0 && <div className="p-3">
        {!rows && <>
          <input type="search" aria-label="실행 검색" placeholder="실행 검색" value={search}
            className="w-full bg-raised rounded-lg h-9 px-3 placeholder:text-muted"
            onChange={event => setSearch(event.target.value)} />
          <p className="my-2 text-xs text-muted">작업 {matches.length}개</p>
        </>}
        {props.error && <p role="alert">실행 목록을 불러오지 못했습니다.</p>}
        {props.pending ? <p>실행 조회 중…</p> : !(rows ?? matches).length && !props.error &&
          <p className="text-muted py-8 text-center">{rows ? '아직 맡긴 작업이 없습니다.'
            : query ? '실행 검색 결과가 없습니다.' : '아직 실행한 작업이 없습니다.'}</p>}
        {rows ? [...rows].sort((a,b) => rank(a) - rank(b) ||
          Date.parse(a.created ?? '') - Date.parse(b.created ?? '')).map(row => {
            const run = byId.get(row.id)
            return run ? <Worker key={row.id} {...props} run={run} cards={cards} group={rank(row)} />
              : !props.pending && <p key={row.id} className="border-b py-3 text-muted">{row.title} 실행 정보 없음</p>
          }) : <RunList key={query} {...props} runs={matches} cards={cards} />}
      </div>}
      {(browser.tab === 1 || browser.tab === 2) && <BrowserPanel browser={browser} cards={cards} chatRepo={props.chatRepo} insert={props.insert} />}
      {tab === 3 && <Checks api={api} cards={cards} ids={rows?.map(row => row.id) ?? (current ? [current] : [])} />}
      {tab === 4 && !props.children && <p className="center">대화 속 링크를 누르면 여기에서 열립니다.</p>}
      {props.children}
    </div>
  </aside>
}

function rank(row: Rows[number]) {
  return row.finished ? 4 : row.waiting ? 0 : row.status === '멈춤' ? 2 : row.status === '대기' ? 3 : 1
}

type WithCards = Props & { cards: Map<string, Card> }
function RunList(props: WithCards) {
  const [limit, setLimit] = useState(20)
  return <>
    {props.runs.slice(0, limit).map(run => <Worker key={run.id} {...props} run={run} />)}
    {props.runs.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + 20)}>더 보기</Button>}
  </>
}

export function elapsed(start: string, now: number) {
  const seconds = Math.floor((now - Date.parse(start)) / 1000)
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  return (seconds >= 60 ? Math.floor(seconds / 60) + '분 ' : '') + seconds % 60 + '초'
}

function Timer({ start }: { start: string }) {
  return <> {elapsed(start, useNow(1000))}</>
}

function Clock({ start }: { start: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined')
  const [active, setActive] = useState(!document.hidden)
  useEffect(() => {
    const update = () => setActive(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [])
  return <span className="inline-block min-w-px min-h-px ml-1" ref={ref}>{visible && active && <Timer start={start} />}</span>
}

export function workerSummary(events: Detail['events'], awaitingApproval: boolean) {
  const work = awaitingApproval && events.findLast(event =>
    event.type === 'step_finished' && event.payload.step === 'implementing')
  if (work && typeof work.payload.summary === 'string' && work.payload.summary.trim())
    return work.payload.summary
  return events.findLast(event => event.payload.summary)?.payload.summary
}

function Worker({ run, cards, group, api, view, browser, current, runs }: WithCards & { run: Run; group?: number }) {
  const { data, error, refetch } = useQuery({
    ...runDetailQuery(api, run.id), staleTime: Infinity, gcTime: run.finished_at ? Infinity : undefined,
  })
  const card = cards.get(run.id)
  const events = data?.events ?? []
  const agent = card?.agent ?? workflowAgent(events)
  const title = card?.title?.trim() || run.task.trim().split(/\r?\n/)[0]
  const { stopped, state } = runBadgeProps(run, data)
  const summary = workerSummary(events, !stopped && state === 'awaiting_approval')
  const start = events.findLast(event => ['step_started','state_changed'].includes(event.type))?.created_at
  const parents = dependencies(data)
  const predecessor = parents.length ? parents.map(parent =>
    cards.get(parent.run_id)?.title || runs.find(r => r.id === parent.run_id)?.task || parent.id).join(', ') :
    card?.depends_on?.map(id => [...cards.values()].find(item => item.id === id)?.title ?? id).join(', ')
  const reason = events.findLast(event => event.type === 'state_changed' && event.payload.reason)?.payload.reason
  const info = [title, agent && (agent.model ?? '기본 모델'), card?.reviewer && '검토: ' + card.reviewer.kind + ' ' + (card.reviewer.model ?? ''),
    date(run.created_at), summary ?? reason].filter(Boolean).join('\n')
  return <section className="border-b py-3 px-2 aria-[current=true]:bg-raised" aria-current={current === run.id}>
    <div className="flex items-center gap-2">
      <button aria-label={title + ' 실행 보기'} aria-pressed={current === run.id} title={info}
        className="truncate font-semibold text-left hover:underline" onClick={() => view(run.id)}>{title}</button>
      <span className="text-muted text-xs">{agent && (agent.kind === 'claude' ? 'Claude' : 'Codex')}</span>
      <span className={'ml-auto truncate text-xs ' + (stopped ? 'text-stopped' : state === 'awaiting_approval' ? 'text-waiting'
        : state === 'succeeded' ? 'text-success' : state === 'created' ? 'text-muted' : run.finished_at ? 'text-failure' : 'text-running')}>
        {stopped ? '멈춤' : state === 'created' && predecessor ? predecessor + ' 다음에 시작' : labels[state]}
        {group === 1 && start && <Clock start={start} />}
      </span>
    </div>
    {error && <button onClick={() => void refetch()}>결과 조회 실패, 다시 시도</button>}
    {group !== undefined && group < 3 && data && <>
      {typeof summary === 'string' && <ConversationText text={summary} compact />}
      <WorkerFiles api={api} detail={data} browser={browser} running={group === 1} />
    </>}
  </section>
}

function WorkerFiles({ api, detail, browser, running }: Pick<Props,'api'|'browser'> & { detail: Detail; running: boolean }) {
  const { events, run } = detail
  const tree = events.findLast(e => ['worktree_created','worktree_removed'].includes(e.type))
  const available = tree?.type === 'worktree_created' && !run.finished_at
  const { data, error, refetch } = useChanges(api, run.repo, run.id, available)
  const files = data?.changes ?? []
  const gone = error?.message.endsWith('(409)')
  return <>
    {available && !gone && (error ? <button className="text-failure" onClick={() => void refetch()}>변경 조회 실패, 다시 시도</button> :
      files.slice(0,3).map(row => <div key={row.path} className="flex gap-2 font-mono text-xs mt-1">
        <span className="truncate mr-auto" title={row.path}>{row.path}</span>
        {row.additions !== null && <><span className="text-success">+{row.additions}</span>
          <span className="text-failure">-{row.deletions}</span></>}
      </div>))}
    {available && !gone && files.length > 3 && <p>외 {files.length - 3}개</p>}
    <div className="flex items-center mt-2 gap-2 flex-wrap">
      <code className="truncate flex-1 text-xs text-muted">{data?.branch ?? String(tree?.payload.branch ?? '')}</code>
      {available && !gone && <Button variant="ghost" size="sm" onClick={() => {
        browser.choose(run.id)
        browser.setTab(2)
      }}>변경 보기</Button>}
      {running && <StopButton api={api} id={run.id} detail={detail} />}
    </div>
  </>
}
