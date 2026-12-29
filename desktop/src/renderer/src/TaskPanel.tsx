import { useNames } from './names'
import { BrowserPanel, type BrowserState } from './WorkspaceFiles'
import { runDetailQuery } from './runDetailQuery'
import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Bot, Files, GitCompare, ListChecks, PanelRight, RefreshCw } from 'lucide-react'
import { Button } from './components/ui/button'
import { activeConversation, useChat, type Card } from './chatStore'
import { dependencies, type Api, type Run } from './api'
import { Badge, RelativeTime, ReviewerLabel, workflowAgent } from './RunInfo'
import { Checks } from './Checks'

const scopes = ['이 대화', '프로젝트', '전체'] as const
export type Scope = typeof scopes[number]
const tabs = [['에이전트', Bot], ['파일', Files], ['변경', GitCompare], ['검사', ListChecks]] as const

type Props = {
  api: Api
  browser: BrowserState
  runs: Run[]
  current?: string
  scope: Scope
  select: (scope: Scope) => void
  view: (id: string) => void
  close: () => void
  refresh: () => void
  newRun: ReactNode
  pending: boolean
  error: boolean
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

export function TaskPanel(props: Props) {
  const { tab, setTab } = props.browser
  const [search, setSearch] = useState('')
  const state = useChat()
  const chat = activeConversation(state)
  const tasks = chat.messages.flatMap(turn => turn.cards.flatMap(card => card.runId ? [card.runId] : []))
  const { current, scope, runs, api } = props
  const cards = new Map<string, Card>()
  for (const item of state.conversations) {
    for (const turn of item.messages) {
      for (const card of turn.cards) if (card.runId) cards.set(card.runId, card)
    }
  }
  const ids = new Set(tasks)
  const filtered = runs.filter(run => scope === '전체' ||
    (scope === '프로젝트' ? !!chat.repo && run.repo === chat.repo : ids.has(run.id)))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  const query = search.trim().toLowerCase()
  const matches = filtered.filter(run =>
    [run.task, cards.get(run.id)?.title].some(value => value?.toLowerCase().includes(query)))
  const repo = current ? runs.find(run => run.id === current)?.repo : chat.repo
  return (
    <aside aria-label="작업"
      className="flex flex-col w-[320px] shrink-0 border-l bg-baseplate max-[1200px]:absolute max-[1200px]:right-0 max-[1200px]:top-10 max-[1200px]:bottom-0 max-[1200px]:z-10 max-[1200px]:border-t max-[1200px]:border-muted">
      <div className="flex items-center justify-between h-10 shrink-0 border-b px-3">
        <div role="tablist" aria-label="작업 패널" onKeyDown={move} className="flex gap-1">
          {tabs.map(([name, Icon], index) => (
            <button key={name} role="tab" aria-label={name} title={name} aria-selected={tab === index}
              tabIndex={tab === index ? 0 : -1} className="tab" onClick={() => setTab(index)}>
              <Icon size={17} />
            </button>
          ))}
        </div>
        <Button size="icon" variant="ghost" title="작업 패널 닫기" aria-label="작업 패널 닫기"
          onClick={props.close}><PanelRight /></Button>
      </div>
      <div role="tabpanel" aria-label={tabs[tab][0]} className="overflow-y-auto p-3">
        {tab === 0 ? <>
          <div className="flex items-center gap-1">
            <h2 className="mr-auto text-sm">에이전트</h2>
            <Button aria-label="새로고침하기" size="icon" variant="ghost" onClick={props.refresh}><RefreshCw /></Button>
            {props.newRun}
          </div>
          <div role="tablist" aria-label="작업 범위" onKeyDown={move} className="flex rounded-full bg-raised p-1 my-3">
            {scopes.map(label => (
              <button key={label} role="tab" aria-selected={scope === label} tabIndex={scope === label ? 0 : -1}
                className="flex-1 rounded-full border border-transparent py-[3px] text-muted hover:text-ink hover:bg-baseplate aria-selected:border-primary aria-selected:font-semibold aria-selected:bg-panel aria-selected:text-ink"
                onClick={() => props.select(label)}>{label}</button>
            ))}
          </div>
          <input type="search" aria-label="실행 검색" placeholder="실행 검색" value={search}
            className="w-full bg-panel border rounded-full h-9 px-3 placeholder:text-muted"
            onChange={event => setSearch(event.target.value)} />
          <p className="my-2 text-xs text-muted">작업 {matches.length}개</p>
          {props.error && <p role="alert">실행 목록을 불러오지 못했습니다.</p>}
          {props.pending ? <p>실행 조회 중…</p> : !matches.length && !props.error &&
            <p className="text-muted py-8 text-center">{query ? '실행 검색 결과가 없습니다.'
              : scope === '이 대화' ? '아직 맡긴 작업이 없습니다.'
              : scope === '프로젝트' && !chat.repo ? '대화 폴더를 선택하세요.' : '아직 실행한 작업이 없습니다.'}</p>}
          <AgentList key={JSON.stringify([chat.id, chat.repo, scope, query])}
            {...props} runs={matches} cards={cards} />
        </> : tab !== 3 ? <BrowserPanel browser={props.browser} cards={cards} /> : <Checks api={api} repo={repo} ids={current ? [current] : [...ids]} />}
      </div>
    </aside>
  )
}

function AgentList({ api, current, runs, cards, view }: Props & { cards: Map<string, Card> }) {
  const [limit, setLimit] = useState(20)
  return <>
    {runs.slice(0, limit).map(run =>
      <AgentCard key={run.id} run={run} card={cards.get(run.id)} api={api}
        active={run.id === current} open={() => view(run.id)} />)}
    {runs.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + 20)}>더 보기</Button>}
  </>
}

function AgentCard({ api, run, card, active, open }: {
  api: Api; run: Run; card?: Card; active: boolean; open: () => void
}) {
  const { data, error } = useQuery({
    ...runDetailQuery(api, run.id),
    staleTime: run.finished_at ? 0 : Infinity,
    gcTime: run.finished_at ? Infinity : undefined,
  })
  const events = data?.events ?? []
  const worker = useNames(state => state.worker)
  const agent = card?.agent ?? workflowAgent(events)
  const title = card?.title?.trim() || run.task.trim().split(/\r?\n/)[0]
  const result = events.findLast(event =>
    (event.type === 'step_finished' && event.payload.summary) ||
    (event.type === 'state_changed' && event.payload.reason))?.payload
  return (
    <button aria-label={title + ' 실행 보기'} aria-pressed={active} onClick={open} title={title}
      className="block w-full text-left rounded-xl border bg-panel p-3 mb-2 hover:bg-raised aria-pressed:border-primary">
      <strong className="block truncate">{title}</strong>
      <Badge stopped={!run.finished_at && (data?.run.stopped ?? run.stopped)}
        ordered={!!dependencies(data).length} state={run.finished_at ? run.status : data?.state ?? run.status} />
      <span className="line-clamp-2 my-2 whitespace-pre-wrap">
        {error ? '결과 조회 실패' : String(result?.summary ?? result?.reason ?? (data ? '결과 대기 중' : '조회 중…'))}
      </span>
      <span className="flex items-center gap-2 text-xs text-muted">
        <span>{agent?.kind ?? worker + ' 미상'}</span>
        <RelativeTime value={run.created_at} />
        <span className="truncate">{agent ? agent.model ?? '기본 모델' : ''}</span>
      </span>
      <ReviewerLabel reviewer={card?.reviewer} />
    </button>
  )
}
