import { useRef, useEffect, useState, lazy, Suspense } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  PanelLeft,
  GitBranch,
  FilePlus2,
  History,
  ArrowRight,
  FolderOpen,
  RefreshCw,
  Check,
  GitMerge,
  RotateCw,
  X,
  FileCode2,
  ListChecks,
  ScanSearch,
  UserCheck,
  Terminal,
  AlertCircle,
  Clock3,
  Inbox,
} from 'lucide-react'
import { Button } from './components/ui/button'
import {
  createApi,
  subscribe,
  type AuthMethod,
  type Action,
  type Api,
  type Detail,
  type Run,
  type State,
} from './api'
import { useUI, selectRun, connect } from './store'

const Changes = lazy(() => import('./Changes'))
const labels = {
  created: '준비 중',
  implementing: '구현 중',
  testing: '테스트 중',
  reviewing: '검토 중',
  awaiting_approval: '승인 대기',
  merging: '병합 중',
  succeeded: '완료',
  failed: '실패',
  usage_limited: '사용량 제한',
  rejected: '거절됨',
  running: '진행 중',
}
const stages = [
  ['implementing', '구현', FileCode2],
  ['testing', '테스트', ListChecks],
  ['reviewing', '검토', ScanSearch],
  ['awaiting_approval', '승인 대기', UserCheck],
  ['merging', '병합', GitMerge],
] as const
const eventLabels: Record<string, string> = {
  billing_check: '인증 확인',
  run_started: '실행 시작',
  workflow_loaded: '순서표 불러옴',
  worktree_created: '작업 트리 생성',
  step_started: '단계 시작',
  step_finished: '단계 종료',
  state_changed: '상태 변경',
  worktree_removed: '작업 트리 정리',
  run_finished: '실행 종료',
  run_interrupted: '실행 중단',
}
const date = (value: string) =>
  new Date(value).toLocaleString('ko-KR', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
function Badge({ state }: { state: Run['status'] }) {
  const tone =
    state === 'succeeded'
      ? 'text-success'
      : state === 'awaiting_approval'
        ? 'text-waiting'
        : state === 'failed'
          ? 'text-failure'
          : state === 'rejected' || state === 'usage_limited'
            ? 'text-stopped'
            : 'text-running'
  return <span className={'badge ' + tone}>{labels[state] ?? state}</span>
}
function Loading() {
  return (
    <div role="status" className="p-4 space-y-2 motion-safe:animate-pulse">
      <span className="sr-only">불러오는 중…</span>
      {[1, 2, 3].map((n) => (
        <div key={n} className="h-8 bg-raised rounded last:w-2/3" />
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
  const last = detail.events.findLast((e) => e.type === 'state_changed')?.payload.from
  const index =
    state === 'succeeded'
      ? 5
      : stages.findIndex(([key]) => key === (detail.run.finished_at ? last : state))
  return (
    <ol aria-label="실행 단계" className="flex items-start w-full">
      {stages.map(([key, title, Icon], i) => (
        <li
          aria-current={state === key ? 'step' : undefined}
          key={key}
          className="stage"
          data-phase={
            i < index
              ? 'done'
              : i === index
                ? detail.run.finished_at
                  ? 'stopped'
                  : 'active'
                : 'next'
          }
        >
          <span>{i < index ? <Check /> : <Icon />}</span>
          {title}
        </li>
      ))}
    </ol>
  )
}

function RunDetail({ api, id }: { api: Api; id: string }) {
  const query = useQuery({ queryKey: ['detail', id], queryFn: () => api.detail(id) })
  const cache = useQueryClient()
  const connection = useUI((s) => s.connection)
  const data = query.data
  useEffect(() => {
    if (!connection || !query.isSuccess) return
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
  }, [connection, id, cache, query.isSuccess])
  const [tab, setTab] = useState('진행')
  const waiting = data?.state === 'awaiting_approval'
  const diff = useQuery({ queryKey: ['diff', id], queryFn: () => api.diff(id), enabled: waiting })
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
            <Badge state={data.state} />
          </div>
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
            waiting={waiting}
            ready={diff.isSuccess && !diff.isFetching}
          />
        )}
      </header>
      <nav role="tablist" aria-label="실행 상세" className="flex gap-4 border-b px-4">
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
        className="flex-1 overflow-auto"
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
  waiting,
  ready,
}: {
  api: Api
  id: string
  waiting: boolean
  ready: boolean
}) {
  const cache = useQueryClient()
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
  const command = useMutation({
    mutationFn: (action: Action) => api.action(id, action, reason.trim()),
    onSettled: async () => {
      await Promise.all([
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
    <div className="max-w-1/2 min-w-0">
      <div className="flex gap-2 justify-end">
        {waiting ? (
          <>
            <Button
              ref={trigger}
              variant="destructive"
              disabled={command.isPending}
              onClick={() => setOpen(true)}
            >
              <X />
              거절
            </Button>
            <Button
              aria-label="승인하고 병합하기"
              title="승인하면 현재 브랜치에 병합됩니다"
              disabled={!ready || command.isPending}
              onClick={() => command.mutate('approve')}
            >
              <GitMerge />
              승인
            </Button>
            {open && (
              <dialog
                aria-label="실행 거절"
                className="m-auto w-80 rounded-lg border bg-raised text-ink p-4"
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
                    className="w-full h-8 rounded border bg-baseplate px-2 mt-2 mb-4"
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
        ) : (
          <Button
            variant="outline"
            disabled={command.isPending}
            onClick={() => command.mutate('resume')}
          >
            <RotateCw />
            이어서 실행하기
          </Button>
        )}
      </div>
      {command.isPending && (
        <p role="status" className="text-muted text-right">
          요청 처리 중…
        </p>
      )}
      {command.error && (
        <div role="alert" className="flex items-center gap-2 text-failure">
          <span className="truncate" title={command.error.message}>
            {command.error.message}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={command.variables === 'approve' && !ready}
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

function useNow(ms: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}
function Progress({ detail }: { detail: Detail }) {
  const { run, attempt, events } = detail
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
            className="grid grid-cols-[4ch_8ch_7rem_1fr] gap-2 px-3 py-1 min-h-7 leading-5 hover:bg-raised"
          >
            <span className="text-muted">{e.seq}</span>
            <time className="text-muted">
              {new Date(e.created_at).toLocaleTimeString('ko-KR', { hour12: false })}
            </time>
            <span className="text-primary">{eventLabels[e.type] ?? e.type}</span>
            <span className="whitespace-pre-wrap">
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
export function Workspace({ api }: { api: Api }) {
  const cache = useQueryClient()
  const [collapsed, setCollapsed] = useState(false)
  const selected = useUI((s) => s.selected)
  const list = useQuery({ queryKey: ['runs'], queryFn: api.list })
  const current = selected ?? list.data?.[0]?.id
  const start = useMutation({
    mutationFn: async () => {
      const path = await window.banjang.chooseWorkflow()
      return path ? api.start(path) : null
    },
    onSuccess: async (result) => {
      if (result) {
        selectRun(result.id)
        await cache.invalidateQueries({ queryKey: ['runs'] })
      }
    },
  })

  return (
    <>
      <div className="flex min-h-0 flex-1">
        <aside
          className={
            'flex flex-col border-r bg-panel shrink-0 ' +
            (collapsed ? 'w-12' : 'w-[224px] lg:w-[260px]')
          }
        >
          <div
            className={'flex items-center gap-2 border-b py-3 ' + (collapsed ? 'flex-col' : 'px-3')}
          >
            <Button
              size="icon"
              variant="ghost"
              aria-label={collapsed ? '펼치기 실행 목록' : '접기 실행 목록'}
              aria-expanded={!collapsed}
              onClick={() => setCollapsed(!collapsed)}
            >
              <PanelLeft />
            </Button>
            {!collapsed && <strong className="text-base mr-auto">반장</strong>}
            <Button
              size={collapsed ? 'icon' : 'default'}
              aria-label="시작하기 새 실행"
              onClick={() => start.mutate()}
              disabled={start.isPending}
            >
              <FilePlus2 />
              {!collapsed && (start.isPending ? '시작 중…' : '새 실행')}
            </Button>
          </div>
          {!collapsed && (
            <>
              <div className="flex items-center gap-2 text-muted text-xs px-3 h-12 shrink-0">
                <History size={16} />
                <h2>실행 목록</h2>
                {list.data?.length}
                <Button
                  className="ml-auto"
                  aria-label="새로고침하기"
                  size="icon"
                  variant="ghost"
                  onClick={() => {
                    void list.refetch()
                    void cache.invalidateQueries({ queryKey: ['status'] })
                  }}
                >
                  <RefreshCw />
                </Button>
              </div>
              <div className="overflow-y-auto px-2 pb-2">
                {list.data?.map((run) => (
                  <RunItem api={api} key={run.id} run={run} active={current === run.id} />
                ))}
              </div>
            </>
          )}
        </aside>
        <main className="flex flex-col min-w-0 flex-1">
          {start.error && (
            <div role="alert" className="flex items-center gap-2 text-failure p-2 border-b">
              <span className="truncate" title={start.error.message}>
                {start.error.message}
              </span>
              <Button size="sm" variant="outline" onClick={() => start.mutate()}>
                다시 시도
              </Button>
            </div>
          )}
          {list.isPending ? (
            <Loading />
          ) : list.error ? (
            <Failure error={list.error} retry={list.refetch} />
          ) : !list.data.length ? (
            <div className="center flex-col">
              <Inbox size={32} />
              <h1 className="text-ink">첫 작업을 시작해 보세요</h1>
              <p>신뢰하는 YAML 순서표를 선택하면 바로 실행됩니다.</p>
              <Button
                aria-label="선택하기 (순서표)"
                onClick={() => start.mutate()}
                disabled={start.isPending}
              >
                순서표 선택
                <ArrowRight />
              </Button>
            </div>
          ) : (
            current && <RunDetail key={current} api={api} id={current} />
          )}
        </main>
      </div>
      <StatusBar api={api} />
    </>
  )
}
function RunItem({ api, run, active }: { api: Api; run: Run; active: boolean }) {
  const state = useQuery<Detail>({
    queryKey: ['detail', run.id],
    queryFn: () => api.detail(run.id),
    enabled: !active && !run.finished_at,
  }).data?.state
  return (
    <button
      aria-label={'열기 ' + run.task}
      aria-pressed={active}
      onClick={() => selectRun(run.id)}
      title={run.task}
      className="run"
    >
      <span className="flex items-center gap-2">
        <Badge state={run.finished_at ? run.status : (state ?? run.status)} />
        <span className="truncate">{run.task}</span>
      </span>
      <span className="flex gap-2 justify-between text-xs font-mono text-muted">
        <span className="truncate">{run.id}</span>
        <RelativeTime value={run.created_at} />
      </span>
    </button>
  )
}
function RelativeTime({ value }: { value: string }) {
  const minutes = Math.floor((useNow(30000) - Date.parse(value)) / 60000)
  return (
    <time className="shrink-0" title={date(value)}>
      {minutes < 1
        ? '방금'
        : minutes < 60
          ? minutes + '분 전'
          : minutes < 1440
            ? Math.floor(minutes / 60) + '시간 전'
            : Math.floor(minutes / 1440) + '일 전'}
    </time>
  )
}
const warnings: Record<Exclude<AuthMethod, 'subscription'>, string> = {
  unknown: '인증 방식 확인 필요',
  api_key: 'API 키 사용 중, 별도 과금 가능',
  not_logged_in: '로그인 필요, 실행 불가',
  not_installed: 'CLI 미설치, 실행 불가',
}
function StatusBar({ api }: { api?: Api }) {
  const { connection, online } = useUI()
  const status = useQuery({
    queryKey: ['status', connection?.port],
    queryFn: api?.status,
    enabled: !!api,
  })
  const agents = status.data?.agents ?? []
  const problems = agents.filter((a) => a.method !== 'subscription')
  return (
    <footer
      role="status"
      className="flex items-center shrink-0 h-6 border-t bg-panel px-3 gap-4 text-xs text-muted"
    >
      <span
        className={'badge ' + (!api ? 'text-failure' : online ? 'text-success' : 'text-waiting')}
      >
        {!api ? '엔진 끊김' : online ? '엔진 연결됨' : '엔진 재연결 중'}
      </span>
      {api &&
        (status.error ? (
          <button className="text-waiting" onClick={() => status.refetch()}>
            다시 시도 (인증 조회 실패)
          </button>
        ) : status.isPending ? (
          '인증 확인 중…'
        ) : !agents.length ? (
          <span className="text-waiting">인증 방식 확인 필요</span>
        ) : !problems.length ? (
          <span title="기본 인증 방식이며 순서표에 따라 별도 요금이 발생할 수 있습니다">
            구독 사용량
          </span>
        ) : (
          problems.map(
            ({ agent, method }) =>
              method !== 'subscription' && (
                <span
                  key={agent}
                  className={method === 'unknown' ? 'text-waiting' : 'text-failure'}
                >
                  {agent} {warnings[method]}
                </span>
              ),
          )
        ))}
      <span className="ml-auto font-mono">포트 {connection?.port ?? '—'}</span>
    </footer>
  )
}
export default function App() {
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
      void cache.invalidateQueries({ queryKey: ['runs'] })
      if (id) {
        const selected = useUI.getState().selected ?? cache.getQueryData<Run[]>(['runs'])?.[0]?.id
        if (id !== selected) void cache.invalidateQueries({ queryKey: ['detail', id] })
      } else {
        void cache.invalidateQueries({ queryKey: ['detail'] })
      }
    }
    return subscribe(connection, null, 0, refresh, (online) => {
      useUI.setState({ online })
      if (online) {
        refresh()
        void cache.invalidateQueries({ queryKey: ['status'] })
      }
    })
  }, [connection, cache])
  if (error)
    return (
      <>
        <Failure error={new Error(error)} retry={connect} />
        <StatusBar />
      </>
    )
  return connection ? <Workspace api={createApi(connection)} /> : <Loading />
}
