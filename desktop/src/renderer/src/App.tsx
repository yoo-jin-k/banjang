import { ConversationMenu } from './ConversationMenu'
import { BookOpen } from 'lucide-react'
import { LibraryScreen, type LibraryActions } from './LibraryScreen'
import { Dashboard } from './Dashboard'
import { stages, stageIndex, stagePhase } from './stages'
import { WebPanel } from './WebPanel'
import { createNotifier, taskName } from './notifications'
import { useNames } from './names'
import { Revision, useRevision } from './Revision'
import { approvalDiffQuery, runDetailQuery } from './runDetailQuery'
import { UsageButton } from './UsageButton'
import { useCallback, useRef, useEffect, useEffectEvent, useState, lazy, Suspense } from 'react'
import { useQueries, useQuery, useMutation, useIsMutating, useQueryClient } from '@tanstack/react-query'
import {
  LayoutGrid, Settings2 as Gear,
  PanelLeft,
  GitBranch,
  Plus,
  MessageSquare,
  PanelRight,
  ArrowRight,
  FolderOpen,
  Check,
  GitMerge,
  RotateCw,
  X,
  Terminal,
  AlertCircle,
  Clock3,
  Inbox,
} from 'lucide-react'
import { Button } from './components/ui/button'
import {
  createApi,
  dependencies,
  subscribe,
  type AgentChoice,
  type Action,
  type Api,
  type Detail,
  type Run,
  type State,
} from './api'
import { useUI, selectRun, connect } from './store'

import { AgentDialog, warnings, useAgentStatus } from './AgentDialog'
import { activeConversation, useChat, openConversation, closeTab, newConversation } from './chatStore'
import { Chat, type DraftInput, MergeAlert, NextTaskNotice, Reports } from './Chat'

import { Badge, runBadgeProps, DiscardButton, ResumeButton, StopButton, labels, date, useNow, workflowAgent } from './RunInfo'
import { Settings, type Tab } from './Settings'
import { Projects, useWorkers } from './Projects'
import { useBrowser } from './WorkspaceFiles'
import { TaskPanel, PanelTabs } from './TaskPanel'

const Changes = lazy(() => import('./Changes'))
const eventLabels: Record<string, string> = {
  billing_check: '인증 확인',
  run_started: '실행 시작',
  workflow_loaded: '순서표 불러옴',
  dependencies_set: '선행 작업 지정',
  worktree_created: '작업 트리 생성',
  step_started: '단계 시작',
  step_finished: '단계 종료',
  state_changed: '상태 변경',
  worktree_removed: '작업 트리 정리',
  run_finished: '실행 종료',
  run_interrupted: '실행 중단',
  run_resumed: '실행 재개',
}
function Loading() {
  return (
    <div role="status" className="p-4 space-y-2 motion-safe:animate-pulse">
      <span className="sr-only">불러오는 중…</span>
      {[1, 2, 3].map((n) => (
        <div key={n} className="h-8 bg-raised rounded-lg last:w-2/3" />
      ))}
    </div>
  )
}
function Failure({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <div className="center flex-col">
      <AlertCircle className="text-failure" />
      <p className="truncate max-w-full" title={error.message} role="alert">
        {error.message}
      </p>
      <Button variant="outline" onClick={retry}>
        <RotateCw />
        다시 시도하기
      </Button>
    </div>
  )
}
function Flow({ detail }: { detail: Detail }) {
  const state = detail.state
  const index = stageIndex(detail.run, detail)
  return (
    <ol aria-label="실행 단계" className="flex items-start w-full">
      {stages.map(([key, title, Icon], i) => (
        <li
          aria-current={!detail.run.stopped && state === key ? 'step' : undefined}
          key={key}
          className="stage"
          data-phase={stagePhase(index, i, !!(detail.run.finished_at || detail.run.stopped))}
        >
          <span>{i < index ? <Check /> : <Icon />}</span>
          {title}
        </li>
      ))}
    </ol>
  )
}

function RunDetail({ api, id }: { api: Api; id: string }) {
  const query = useQuery(runDetailQuery(api, id))
  const cache = useQueryClient()
  const connection = useUI((s) => s.connection)
  const data = query.data
  useEffect(() => {
    if (!connection || !query.isSuccess || data?.run.finished_at) return
    const seq = cache.getQueryData<Detail>(['detail', id])?.events.at(-1)?.seq ?? 0
    return subscribe(
      connection,
      id,
      seq,
      () => {
        void cache.invalidateQueries({ queryKey: ['detail', id] })
      },
      (online) => {
        if (online) void cache.invalidateQueries({ queryKey: ['detail', id] })
      },
    )
  }, [connection, id, cache, query.isSuccess, data?.run.finished_at])
  const [tab, setTab] = useState('진행')
  const waiting = data?.state === 'awaiting_approval'
  const diff = useQuery(approvalDiffQuery(api, id, data))
  const parents = dependencies(data)
  const results = useQueries({
    queries: parents.map(({ run_id }) => runDetailQuery(api, run_id, data?.state === 'created')),
  })
  const blocked = !data?.run.stopped && data?.state === 'created' && results.some((r) => r.data?.state !== 'succeeded')
  if (query.error) return <Failure error={query.error} retry={query.refetch} />
  if (!data) return <Loading />
  const branch = String(
    data.events.findLast((e) => e.payload.branch)?.payload.branch ?? '브랜치 미확인',
  )
  return (
    <>
      <header className="flex gap-3 items-center p-4 bg-panel border-b">
        <div className="min-w-0 flex-1">
          <div className="flex gap-2 items-center">
            <h1 title={data.run.task} className="truncate">
              {data.run.task}
            </h1>
            <Badge stopped={data.run.stopped} state={data.state} ordered={blocked} />
          </div>
          {parents.length > 0 && (
            <p className="text-xs text-muted break-all">
              먼저 끝나야 하는 작업: {parents.map((parent) => parent.id).join(', ')}
              {blocked && ' 선행 작업이 병합될 때까지 기다려 주세요.'}
            </p>
          )}
          <div className="flex items-center gap-2 text-muted text-xs font-mono mt-1">
            <GitBranch size={14} />
            <span className="truncate" title={branch}>
              {branch}
            </span>
          </div>
        </div>
        {!data.run.finished_at && (
          <Decisions
            api={api}
            id={id}
            detail={data}
            ready={diff.isSuccess && !diff.isFetching}
          />
        )}
      </header>
      <nav role="tablist" aria-label="실행 상세" className="flex gap-1 border-b px-4 py-1">
        {['진행', '기록', '변경'].map((name) => (
          <button
            key={name}
            role="tab"
            id={'tab-' + name}
            aria-selected={tab === name}
            aria-controls="content"
            className="tab"
            onKeyDown={(e) => {
              if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return
              const item = e.currentTarget
              const next =
                e.key === 'ArrowRight'
                  ? (item.nextElementSibling ?? item.parentElement?.firstElementChild)
                  : (item.previousElementSibling ?? item.parentElement?.lastElementChild)
              if (next instanceof HTMLButtonElement) {
                next.focus()
                next.click()
              }
            }}
            onClick={() => setTab(name)}
          >
            {name}
          </button>
        ))}
      </nav>
      <section
        key={tab}
        role="tabpanel"
        tabIndex={0}
        id="content"
        aria-labelledby={'tab-' + tab}
        className="@container flex-1 overflow-auto"
      >
        {tab === '진행' ? (
          <Progress detail={data} />
        ) : tab === '기록' ? (
          <Events events={data.events} />
        ) : (
          <div className="p-4">
            {!waiting ? (
              <p className="text-muted">승인 대기 중에 변경 내용을 확인할 수 있습니다.</p>
            ) : diff.error ? (
              <Failure error={diff.error} retry={diff.refetch} />
            ) : diff.isPending ? (
              <Loading />
            ) : (
              <Suspense fallback={<Loading />}>
                <Changes diff={diff.data.diff} />
              </Suspense>
            )}
          </div>
        )}
      </section>
    </>
  )
}

function Decisions({
  api,
  id,
  detail,
  ready,
  compact,
}: {
  api: Api
  id: string
  detail: Detail
  compact?: boolean
  ready: boolean
}) {
  const waiting = detail.state === 'awaiting_approval'
  const cache = useQueryClient()
  const revision = useRevision(id)
  const [reason, setReason] = useState('')
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const modal = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (open) {
      modal.current?.showModal()
      modal.current?.querySelector('input')?.focus()
    }
  }, [open])
  const mutationKey = ['decision', id]
  const pending = useIsMutating({ mutationKey }) > 0
  const command = useMutation({
    mutationKey,
    mutationFn: (action: Action) => api.action(id, action, reason.trim()),
    onSettled: async (result) => {
      await Promise.all([
        cache.invalidateQueries({
          queryKey: ['diff', id],
          refetchType: result?.state === 'awaiting_approval' ? 'active' : 'none',
        }),
        cache.invalidateQueries({ queryKey: ['detail', id] }),
        cache.invalidateQueries({ queryKey: ['runs'] }),
      ])
    },
  })
  function close() {
    modal.current?.close?.()
    setOpen(false)
    trigger.current?.focus()
  }
  return (
    <div className={compact ? "min-w-0" : "max-w-1/2 min-w-0"}>
      {waiting && <NextTaskNotice api={api} id={id} />}
      <div className={"flex flex-wrap gap-2 justify-end " + (compact && waiting ? "flex-row-reverse [&>button]:h-9 [&>button]:grow [&>button]:px-2" : "")}>
        {waiting ? (
          <>
            <Button
              aria-label="승인하고 병합하기"
              title="승인하면 현재 브랜치에 병합됩니다"
              disabled={!ready || pending || revision.blocked}
              onClick={() => command.mutate('approve')}
            >
              <GitMerge />
              승인
            </Button>
            <Revision detail={detail} api={api} id={id} disabled={pending || open} control={revision} />
            <Button
              ref={trigger}
              variant="destructive"
              disabled={pending || revision.blocked}
              onClick={() => setOpen(true)}
            >
              <X />
              거절
            </Button>
            {open && (
              <dialog
                aria-label="실행 거절"
                className="m-auto w-80 rounded-xl border bg-panel text-ink p-4"
                ref={modal}
                onCancel={close}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    close()
                  }
                  if (e.key !== 'Tab') return
                  const controls =
                    e.currentTarget.querySelectorAll<HTMLElement>('input,button:enabled')
                  const first = controls[0],
                    last = controls[controls.length - 1]
                  if (e.shiftKey && e.target === first) {
                    e.preventDefault()
                    last.focus()
                  }
                  if (!e.shiftKey && e.target === last) {
                    e.preventDefault()
                    first.focus()
                  }
                }}
              >
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (reason.trim() && !command.isPending) {
                      close()
                      command.mutate('reject')
                    }
                  }}
                >
                  <label htmlFor="reason">거절 사유</label>
                  <input
                    id="reason"
                    className="w-full h-8 rounded-lg border bg-panel px-2 mt-2 mb-4"
                    required
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={close}>
                      취소
                    </Button>
                    <Button type="submit" variant="destructive" disabled={!reason.trim()}>
                      거절하기
                    </Button>
                  </div>
                </form>
              </dialog>
            )}
          </>
        ) : detail.run.stopped ? <>
            <ResumeButton api={api} id={id} />
            {detail.state !== 'merging' && <DiscardButton key={id} api={api} id={id}>
              <NextTaskNotice api={api} id={id} discard />
            </DiscardButton>}
          </>
          : <StopButton api={api} id={id} detail={detail} />}
      </div>
      {!command.isPending && <MergeAlert detail={detail} showPath />}
      {command.isPending && (
        <p role="status" className="text-muted text-right">
          {command.variables === 'approve' ? '병합 전 테스트 및 병합 중…' : '요청 처리 중…'}
        </p>
      )}
      {command.error && !revision.blocked && (
        <div role="alert" className="flex items-center gap-2 text-failure">
          <span className="truncate" title={command.error.message}>
            {command.error.message}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={pending || (command.variables === 'approve' && !ready)}
            onClick={() => {
              if (command.variables === 'reject') {
                command.reset()
                setOpen(true)
              } else if (command.variables) command.mutate(command.variables)
            }}
          >
            {command.variables === 'approve' ? '다시 승인하고 병합하기' : '다시 시도'}
          </Button>
        </div>
      )}
    </div>
  )
}

function Progress({ detail }: { detail: Detail }) {
  const { run, attempt, events } = detail
  const worker = useNames(state => state.worker)
  const agent = workflowAgent(events)
  const now = useNow(1000)
  const seconds = Math.max(
    0,
    Math.floor(
      ((run.finished_at ? Date.parse(run.finished_at) : now) - Date.parse(run.created_at)) / 1000,
    ),
  )
  const elapsed = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
  return (
    <div className="p-4 lg:p-6 space-y-4">
      <section className="card">
        <div className="flex items-center gap-3 border-b px-4 h-11 text-muted">
          <h2 className="text-ink mr-auto">실행 단계</h2>
          <span>{attempt}회 시도</span>
          <Clock3 size={16} />
          <span className="font-mono">경과 {elapsed}</span>
        </div>
        <div className="py-8">
          <Flow detail={detail} />
        </div>
      </section>
      <dl className="card grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 p-4 text-muted [&_dd]:font-mono [&_dd]:text-ink">
        <dt>실행 ID</dt>
        <dd>{run.id}</dd>
        <dt>
          <FolderOpen className="inline mr-1" size={16} />
          저장소
        </dt>
        <dd>{run.repo}</dd>
        {agent && (
          <>
            <dt>{worker}</dt>
            <dd className="break-all">
              {agent.kind}, {agent.model ?? (agent.kind === 'claude' ? 'sonnet' : '기본 모델')}
            </dd>
          </>
        )}
        <dt>시작 시각</dt>
        <dd>{date(run.created_at)}</dd>
      </dl>
      <section className="card">
        <h2 className="flex items-center gap-2 h-10 px-4 border-b">
          <Terminal size={16} />
          최근 기록
        </h2>
        <Events events={events.slice(-5)} />
      </section>
    </div>
  )
}
function Events({ events }: { events: Detail['events'] }) {
  const log = useRef<HTMLOListElement>(null)
  useEffect(() => {
    const parent = log.current?.closest('[role="tabpanel"]')
    if (parent && log.current?.parentElement === parent) parent.scrollTop = parent.scrollHeight
  }, [events.at(-1)?.seq])
  if (!events.length) return <p className="p-4 text-muted">아직 기록이 없습니다.</p>
  return (
    <ol ref={log} role="log" aria-label="실행 기록" className="font-mono text-xs py-2">
      {events.map((e) => {
        const p = e.payload
        const phase = labels[(p.to ?? p.step ?? p.status) as State]
        return (
          <li
            key={e.seq}
            className="grid grid-cols-[4ch_8ch_minmax(0,1fr)] @lg:grid-cols-[4ch_8ch_7rem_minmax(0,1fr)] gap-2 px-3 py-1 min-h-7 leading-5 hover:bg-raised"
          >
            <span className="text-muted">{e.seq}</span>
            <time className="text-muted">
              {new Date(e.created_at).toLocaleTimeString('ko-KR', { hour12: false })}
            </time>
            <span className="text-primary">
              {e.type === 'state_changed' && p.from === 'awaiting_approval' && p.to === 'implementing'
                ? '사용자 의견' : eventLabels[e.type] ?? e.type}
            </span>
            <span className="col-span-full min-w-0 whitespace-pre-wrap break-all @lg:col-auto">
              {phase} {String(p.summary ?? p.reason ?? p.branch ?? p.task ?? '')}
              {typeof p.cost_usd === 'number' && (
                <span className="text-muted"> 환산값 ${p.cost_usd} (실제 청구액 아님)</span>
              )}
            </span>
          </li>
        )
      })}
    </ol>
  )
}
type Activity = ReturnType<typeof useWorkers>

function ChatTabs({ activity, visible, show }: { activity: Activity; visible: boolean; show: () => void }) {
  const worker = useNames(state => state.worker)
  const { openIds, activeId } = useChat()
  const strip = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const list = strip.current
    const selected = list?.querySelector<HTMLElement>('[data-active="true"]')
    if (!list || !selected) return
    const reveal = () => selected.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
    reveal()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    observer.observe(selected)
    return () => observer.disconnect()
  }, [activeId, openIds, visible])
  function select(id: string) {
    openConversation(id)
    show()
  }
  function focusActive() {
    queueMicrotask(() => document.getElementById('tab-' + useChat.getState().activeId)?.focus())
  }
  function close(id: string) {
    if (openIds.length < 2) return
    closeTab(id)
    focusActive()
  }
  return <>
    <div ref={strip} role="tablist" aria-label="열린 대화" className="ml-2 flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none]">
      {openIds.map((id, index) => {
        const { chat, waiting, busy } = activity.get(id)!
        const selected = visible && activeId === id
        const label = chat.kind === 'worker' ? worker + ' ' + chat.title : chat.title
        const status = (waiting ? ' 승인 대기' : '') + (busy ? ' 진행 중' : '')
        return <div key={id} data-active={activeId === id}
          className={'group flex shrink-0 items-center rounded-lg hover:bg-raised ' + (selected ? 'bg-raised' : '')}>
          <button role="tab" id={'tab-' + id} aria-selected={selected} tabIndex={activeId === id ? 0 : -1}
            className="flex h-7 items-center gap-1 px-2" title={label} aria-label={label + status}
            onClick={() => select(id)} onKeyDown={event => {
              if (event.key === 'Delete') close(id)
              else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                select(openIds[(index + (event.key === 'ArrowLeft' ? -1 : 1) + openIds.length) % openIds.length])
                focusActive()
              } else return
              event.preventDefault()
            }}>
            {status && <span className={'size-2 rounded-full ' + (waiting ? 'bg-waiting' : 'bg-running')} />}
            <span className="max-w-36 truncate">{chat.title}</span>
          </button>
          {openIds.length > 1 && <button aria-label={chat.title + ' 탭 닫기'} onClick={() => close(id)}
            className={'grid size-6 place-items-center ' + (selected ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')}>
            <X size={16} />
          </button>}
        </div>
      })}
    </div>
    <ConversationMenu label="새 대화 탭" choose={kind => { newConversation(undefined, undefined, false, kind); show() }} />
  </>
}

function ApprovalNotice({ activity, show }: { activity: Activity; show: () => void }) {
  const names = useNames()
  const active = useChat(state => state.activeId)
  const waiting = [...activity.values()].flatMap(({ chat, rows }) =>
    chat.id === active ? [] : rows.filter(row => row.waiting).map(row => ({ chat, time: row.time })))
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
  if (!waiting.length) return null
  const { chat } = waiting[0]
  const lead = names[chat.kind ?? 'lead']
  const last = lead.charCodeAt(lead.length - 1)
  const particle = last >= 0xac00 && last <= 0xd7a3 && (last - 0xac00) % 28 ? '이' : '가'
  return <div role="status" className="flex items-center gap-1 text-xs text-muted mb-2">
    <span className="size-2 shrink-0 rounded-full bg-waiting" />
    <span className="min-w-0 truncate" title={chat.title}>{chat.title}</span>
    <span className="max-w-[70%] truncate">{lead}{particle} 승인을 기다리고 있습니다</span>
    {waiting.length > 1 && <span className="shrink-0">외 {waiting.length - 1}개</span>}
    <Button size="sm" variant="ghost" className="ml-auto" onClick={() => { openConversation(chat.id); show() }}>보기</Button>
  </div>
}

export function Workspace({ api }: { api: Api }) {
  const cache = useQueryClient()
  const [screen, changeScreen] = useState<'대화' | '실행' | '전체 작업' | '지침함' | Tab>('대화')
  const inChat = screen === '대화'
  const dashboard = screen === '전체 작업'
  const library = screen === '지침함'
  const libraryActions = useRef<LibraryActions>(null)
  const settings = !library && !dashboard && screen !== '대화' && screen !== '실행'
  const [collapsed, setCollapsed] = useState(false)
  const collapseTrigger = useRef<HTMLButtonElement>(null)
  const [search, setSearch] = useState('')
  const worker = useNames(state => state.worker)
  const addProject = useRef<(trigger: HTMLButtonElement) => void>(null)
  const draftInput = useRef<DraftInput>(null)
  const [chatActions, setChatActions] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(window.innerWidth)
  const [large, setLarge] = useState(false)
  const [panel, setPanel] = useState(() => window.innerWidth >= 1200)
  useEffect(() => {
    function resize() {
      setWidth(window.innerWidth)
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const { id: chatId, repo } = useChat(activeConversation)
  const [web, setWeb] = useState<{ chatId: string; url: string }>()
  if (web && web.chatId !== chatId) setWeb(undefined)
  const selected = useUI((s) => s.selected)
  const list = useQuery({ queryKey: ['runs'], queryFn: api.list })
  const current = selected ?? list.data?.[0]?.id
  const [workflow, setWorkflow] = useState<string | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const start = useMutation({
    mutationFn: async (request: { path: string; agent: AgentChoice } | null) => {
      if (request) return api.start(request.path, request.agent)
      const path = await window.banjang.chooseWorkflow()
      if (path) setWorkflow(path)
      return null
    },
    onSuccess: async (result) => {
      if (result) {
        selectRun(result.id)
        await cache.invalidateQueries({ queryKey: ['runs'] })
      }
    },
  })

  function refreshRuns() {
    void list.refetch()
    void cache.invalidateQueries({ queryKey: ['status'] })
  }

  function chooseWorkflow(event: React.MouseEvent<HTMLButtonElement>) {
    setScreen('실행')
    trigger.current = event.currentTarget
    start.mutate(null)
  }

  function view(id: string) {
    selectRun(id)
    if (overlay && (!dashboard || width < 1020)) setPanel(false)
    setScreen('실행')
  }
  const openChat = useEffectEvent((id: string) => {
    if (!useChat.getState().conversations.some(chat => chat.id === id)) return
    openConversation(id)
    showChat()
  })
  const openRun = useEffectEvent((id: string) => view(id))
  const latestList = useEffectEvent(() => api.list())
  useEffect(() => {
    type Target = { kind: 'run' | 'chat'; id: string }
    let pending: Target | undefined
    let request = 0
    const observer = new MutationObserver(checkDialog)
    function checkDialog() {
      if (!pending || document.querySelector('dialog[open]')) return
      observer.disconnect()
      const target = pending
      pending = undefined
      if (target.kind === 'chat') return openChat(target.id)
      const { id } = target
      const version = ++request
      void latestList().then(rows => {
        if (version !== request || !rows.some(row => row.id === id)) return
        if (document.querySelector('dialog[open]')) defer(target)
        else openRun(id)
      }).catch(() => {
        // 목록을 확인할 수 없을 때는 현재 화면을 보존합니다.
      })
    }
    function defer(target: Target) {
      request++
      pending = target
      // 확인 창이 닫히거나 화면에서 제거될 때까지 입력 내용을 보존합니다.
      observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['open'] })
      checkDialog()
    }
    const unsubscribe = window.banjang?.onOpenRun?.(id => defer({ kind: 'run', id }))
    const unsubscribeChat = window.banjang?.onOpenChat?.(id => defer({ kind: 'chat', id }))
    return () => {
      request++
      observer.disconnect()
      unsubscribe?.()
      unsubscribeChat?.()
    }
  }, [])
  const runs = list.data ?? []
  const byId = new Map(runs.map((run) => [run.id, run]))
  const activity = useWorkers(api, byId)
  const available = width - 56 - (collapsed ? 0 : 232)
  const overlay = available < 800
  const shown = panel && !settings && !dashboard && !library
  const panelWidth = Math.min(width - 360, available - 400, Math.round(540 + (width - 1280) * .35))
  const normal = overlay ? Math.min(available, width - 360, 480) : panelWidth
  const chatVisible = inChat && !(shown && large)
  const browser = useBrowser(api, runs, chatId, repo, screen === '실행' ? current : undefined, shown)
  const { setTab } = browser
  const openWeb = useCallback((url: string) => {
    setTab(4)
    setWeb({ chatId, url })
    setPanel(true)
  }, [chatId, setTab])
  const rows = inChat ? activity.get(chatId)?.rows : undefined
  function setScreen(next: typeof screen) {
    if (next !== '전체 작업' && !(dashboard && next === '대화')) setLarge(false)
    changeScreen(next)
  }
  function showChat() {
    if (overlay && !dashboard) setPanel(false)
    setSearch('')
    setScreen('대화')
  }
  function closePanel() {
    setLarge(false)
    setPanel(false)
    if (inChat) queueMicrotask(() => draftInput.current?.focus())
  }
  const title = settings ? '설정' : (current && byId.get(current)?.task) ?? '실행'
  const dimensions = { '--panel-width': normal + 'px', '--available': available + 'px' } as React.CSSProperties
  const collapseButton = (
    <Button
      size="icon"
      variant="ghost"
      ref={collapseTrigger}
      aria-label={collapsed ? '펼치기 프로젝트 목록' : '접기 프로젝트 목록'}
      aria-expanded={!collapsed}
      onClick={() => {
        setCollapsed(!collapsed)
        queueMicrotask(() => collapseTrigger.current?.focus())
      }}
    >
      <PanelLeft />
    </Button>
  )
  const newRun = (
    <Button
      size="icon"
      variant="ghost"
      aria-label="시작하기 새 실행"
      title={start.isPending ? '시작 중…' : '새 실행'}
      onClick={chooseWorkflow}
      disabled={start.isPending}
    >
      <Plus />
    </Button>
  )
  return (
    <>
      <Reports api={api} runs={runs} />
      <div style={dimensions} className="window-bar flex items-center border-b bg-panel">
        <div className="flex h-full w-[288px] shrink-0 items-center justify-between bg-baseplate pl-20 pr-2">
          <strong>반장</strong>{!library && !dashboard && collapseButton}
        </div>
        <ChatTabs activity={activity} visible={inChat} show={showChat} />
        <div className="flex-1" />
        {shown && <PanelTabs browser={browser} count={rows?.length ?? runs.length}
          large={large} toggle={() => setLarge(!large)} close={closePanel} />}
        {!library && !dashboard && !settings && !panel && <Button size="icon" variant="ghost" aria-expanded={false}
          aria-label="작업 패널 열기" onClick={() => setPanel(true)}><PanelRight /></Button>}
      </div>
      <div style={dimensions} className="relative flex min-h-0 flex-1" data-overlay={overlay} data-large={large}>
        <nav
          aria-label="화면 선택"
          className="flex flex-col items-center w-14 shrink-0 gap-1 py-2 border-r"
        >
          {(['전체 작업', '대화', '지침함'] as const).map((name, index) => (
            <Button
              key={name}
              title={name}
              aria-label={name}
              size="icon"
              variant="ghost"
              className="w-full h-12 flex-col gap-1 px-0 text-[11px] aria-pressed:bg-raised aria-pressed:text-ink"
              aria-pressed={screen === name || (index === 0 && screen === '실행')}
              onClick={() => setScreen(name)}
            >
              {index === 0 ? <LayoutGrid /> : index === 1 ? <MessageSquare /> : <BookOpen />}<span>{name}</span>
            </Button>
          ))}
          <div ref={setChatActions} />
          <Button size="icon" variant="ghost" className="mt-auto aria-pressed:bg-raised"
            title="설정" aria-label="설정" aria-pressed={settings} onClick={() => setScreen('화면')}>
            <Gear />
          </Button>
        </nav>
        <Projects ref={addProject} api={api} collapsed={library || dashboard || collapsed} search={search}
          view={view} current={screen === '실행' ? current : undefined}
          setSearch={setSearch} visible={inChat} show={showChat} activity={activity} />
        <main inert={shown && large} className="flex flex-col min-w-0 flex-1 bg-panel">
          {!library && !dashboard && !inChat && <div className="flex items-center justify-between gap-3 px-3 h-10 shrink-0 border-b">
            <Button size="sm" variant="ghost" onClick={() => setScreen('대화')}>대화로 돌아가기</Button>
            {screen === '실행' && <Button size="sm" variant="ghost" onClick={() => setScreen('전체 작업')}>전체 작업으로</Button>}
            <span title={title} className="truncate rounded-lg font-heading bg-raised px-3 py-1 font-semibold">
              {title}
            </span>
            {!settings && <div className="flex">{newRun}
              <Button aria-label="새로고침하기" size="icon" variant="ghost" onClick={refreshRuns}><RotateCw /></Button>
            </div>}
          </div>}
          <LibraryScreen ref={libraryActions} visible={library} narrow={width < 1020} />
          {dashboard && <Dashboard narrow={width < 1020} api={api} runs={runs} Decisions={Decisions}
            start={chooseWorkflow} starting={start.isPending} refresh={refreshRuns}
            notice={list.isPending ? <Loading /> : list.error ? <Failure error={list.error} retry={list.refetch} /> : null}
            history={() => setScreen('실행')} view={view}
            chat={id => { openConversation(id); showChat() }} />}
          {!library && !dashboard && browser.showNotice && <p role="status" className="p-2">{browser.notice}</p>}
          <div hidden={!chatVisible} className="min-w-0 min-h-0 flex-1">
              <Chat
                manageLibrary={kind => { setScreen('지침함'); libraryActions.current?.show(kind) }}
                addProject={trigger => addProject.current?.(trigger)}
                ref={draftInput}
                key={chatId}
                api={api}
                visible={chatVisible}
                previewOpen={shown && (browser.tab === 4 || !!browser.opened)}
                openChanges={id => {
                  const run = byId.get(id)
                  if (!run || run.finished_at || run.repo !== repo) return view(id)
                  browser.choose(id)
                  browser.setTab(2)
                  setPanel(true)
                }}
                openWeb={openWeb}
                actions={chatActions}
                show={showChat}
                runs={byId}
                notice={<ApprovalNotice activity={activity} show={showChat} />}
                renderStatus={(id, ordered) => {
                  const run = byId.get(id)
                  return run && chatVisible && <RunBadge api={api} run={run} ordered={ordered} />
                }}
                view={view}
              />
            </div>
          <Settings api={api} tab={settings ? screen : null} select={setScreen} />
          {screen === '실행' && start.error && (
            <div role="alert" className="flex items-center gap-2 text-failure p-2 border-b">
              <span className="truncate" title={start.error.message}>
                {start.error.message}
              </span>
              <Button size="sm" variant="outline" onClick={chooseWorkflow}>
                다시 시도
              </Button>
            </div>
          )}
          {screen === '실행' &&
            (list.isPending ? (
              <Loading />
            ) : list.error ? (
              <Failure error={list.error} retry={list.refetch} />
            ) : !list.data.length ? (
              <div className="center flex-col">
                <Inbox size={32} />
                <h1 className="text-ink">첫 작업을 시작해 보세요</h1>
                <p>신뢰하는 YAML 순서표를 선택한 뒤 담당 AI({worker})를 지정하세요.</p>
                <Button
                  aria-label="선택하기 (순서표)"
                  onClick={chooseWorkflow}
                  disabled={start.isPending}
                >
                  순서표 선택
                  <ArrowRight />
                </Button>
              </div>
            ) : (
              current && <RunDetail key={current} api={api} id={current} />
            ))}
        </main>
        <TaskPanel visible={shown} browser={browser} api={api} runs={runs} pending={list.isPending} error={list.isError}
          current={inChat ? undefined : current} view={view} rows={rows} chatRepo={repo}
          insert={message => {
            if (!draftInput.current?.append(message)) return false
            showChat()
            return true
          }}>
          {web && <WebPanel request={web} visible={shown && browser.tab === 4}
            close={() => {
              setWeb(undefined)
              showChat()
              queueMicrotask(() => draftInput.current?.focus())
            }} />}
        </TaskPanel>
      </div>
      {workflow && (
        <AgentDialog
          api={api}
          path={workflow}
          onClose={(choice) => {
            setWorkflow(null)
            trigger.current?.focus()
            if (choice) start.mutate({ path: workflow, agent: choice })
          }}
        />
      )}
      <StatusBar api={api} open={() => setScreen('AI 연결')} />
    </>
  )
}
function RunBadge({ api, run, ordered }: {
  api: Api; run: Run; ordered?: boolean
}) {
  const detail = useQuery(runDetailQuery(api, run.id, !run.finished_at)).data
  return <Badge {...runBadgeProps(run, detail, ordered)} />
}

function StatusBar({ api, open }: { api?: Api; open?: () => void }) {
  const { connection, online } = useUI()
  const status = useAgentStatus(api)
  const agents = status.data?.agents ?? []
  return (
    <footer
      role="status"
      className="flex items-center shrink-0 h-[26px] border-t bg-baseplate px-3 gap-4 text-xs text-muted"
    >
      {api &&
        (status.error ? (
          <button className="text-waiting" onClick={() => status.refetch()}>
            다시 시도 (인증 조회 실패)
          </button>
        ) : status.isPending ? (
          '인증 확인 중…'
        ) : !agents.length ? (
          <span className="text-waiting">인증 방식 확인 필요</span>
        ) : (
          null
        ))}
      {(['claude','codex'] as const).map(agent => {
        const item = agents.find(a => a.agent === agent)
        const warning = item && item.method !== 'subscription' ? warnings[item.method] : undefined
        const label = agent + ' ' + (warning ?? (item ? '구독' : '사용량'))
        return <UsageButton key={agent} api={api} port={connection?.port} online={online}
          agent={agent} label={label} warning={warning} settings={open}
          title={[label, item?.detail, item?.path].filter(Boolean).join('\n')} />
      })}
      <span title={'포트 ' + (connection?.port ?? '—')} className={'ml-auto ' +
        (!api ? 'text-failure' : online ? 'text-muted' : 'text-waiting')}>
        {!api ? '엔진 끊김' : online ? '엔진 연결됨' : '엔진 재연결 중'}
      </span>
    </footer>
  )
}
export default function App() {
  const [notify] = useState(createNotifier)
  const { connection, error } = useUI()
  const cache = useQueryClient()
  useEffect(() => {
    void connect()
    const timer = setInterval(() => {
      if (useUI.getState().connection) void connect()
    }, 3000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (!connection) return
    const refresh = (id?: string) => {
      void cache.invalidateQueries({ queryKey: ['workspace'], predicate: query => query.queryKey[3] !== 'changes' || !query.queryKey[2] })
      void cache.invalidateQueries({ queryKey: ['runs'] })
      if (id) {
        void cache.invalidateQueries({ queryKey: ['detail', id] })
      } else {
        void cache.invalidateQueries({ queryKey: ['detail'] })
      }
    }
    const api = createApi(connection)
    async function name(id: string) {
      for (const chat of useChat.getState().conversations) {
        for (const turn of chat.messages) {
          const card = turn.cards.find(item => item.runId === id)
          if (card) return taskName(card.title, card.task)
        }
      }
      const run = cache.getQueryData<Run[]>(['runs'])?.find(item => item.id === id)
      return taskName(null, run?.task ?? (await api.detail(id)).run.task)
    }
    return subscribe(connection, null, 0, (id, event) => {
      refresh(id)
      void notify(id, event, () => name(id), notice => window.banjang.notify(notice))
    }, (online) => {
      useUI.setState({ online })
      if (online) {
        refresh()
        void cache.invalidateQueries({ queryKey: ['status'] })
      }
    })
  }, [connection, cache, notify])
  if (error)
    return (
      <>
        <div className="window-bar" />
        <Failure error={new Error(error)} retry={connect} />
        <StatusBar />
      </>
    )
  return connection ? <Workspace api={createApi(connection)} /> : <><div className="window-bar" /><Loading /></>
}
