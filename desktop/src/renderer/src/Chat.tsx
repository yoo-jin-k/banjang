import { runDetailQuery } from './runDetailQuery'
import { useEffect, useRef, useState } from 'react'
import { useIsFetching, useIsMutating, useMutationState, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { createPortal } from 'react-dom'
import { ArrowUp, ChevronDown, FileText, Folder, LoaderCircle, Plus } from 'lucide-react'
import { ProjectTestButton } from './ProjectTestButton'
import { AgentDialog, useAgentStatus } from './AgentDialog'
import { inlineSvgLimit } from '../../shared'
import type { AgentChoice, Api, ChatFile, ChatMessage, Detail, Run } from './api'
import { activeConversation, newConversation, updateConversation, type Turn, updateCard, useChat, useStorageWarning, type Card } from './chatStore'
import { Button } from './components/ui/button'

function Choice({
  api,
  label,
  value,
  change,
  disabled,
}: {
  api: Api
  label: string
  value: AgentChoice
  change: (choice: AgentChoice) => void
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const repo = useChat(activeConversation).repo
  return (
    <>
      <Button
        aria-label={label + ' / ' + value.kind + ' ' + (value.model ?? '기본 모델')}
        ref={trigger}
        disabled={disabled}
        variant="ghost"
        size="sm"
        className="max-w-full shrink border text-xs text-primary"
        onClick={() => setOpen(true)}
      >
        <span className="truncate">
          {label === '작업자' ? '작업자 ' : label === '총괄 AI' ? '총괄 ' : ''}<span className="capitalize">{value.kind}</span> {value.model ?? '기본 모델'}
        </span>
        <ChevronDown className="shrink-0" />
      </Button>
      {open && (
        <AgentDialog
          api={api}
          path={repo}
          label={label}
          initial={value}
          onClose={(choice) => {
            setOpen(false)
            if (choice) change(choice)
            trigger.current?.focus()
          }}
        />
      )}
    </>
  )
}

function patchTurn(chatId: string, index: number, patch: Partial<Turn>) {
  updateConversation(chatId, ({ messages }) => ({
    messages: messages.map((turn, i) => i === index ? { ...turn, ...patch } : turn),
  }))
}

function conversation(id: string) {
  return useChat.getState().conversations.find((item) => item.id === id)
}

function requestHistory(current: ReturnType<typeof activeConversation>, turns: Turn[], compact = false) {
  const { id, repo, lead, summary, contextStart } = current
  const prefix: ChatMessage[] = summary ? [{ role: 'user', text: '지난 대화 요약: ' + summary }] : []
  const tail: ChatMessage[] = compact ? [{ role: 'user', text: '여기까지 요약해 주세요.' }] : []
  const recent = turns.slice(contextStart).slice(-(40 - prefix.length - tail.length))
  const messages = [...prefix, ...recent, ...tail].map(({ role, text }) => ({
    role, text: Array.from(text).slice(0, 8000).join(''),
  }))
  return { chat_id: id, ...(repo ? { repo } : {}), lead, messages }
}

function ContextMenu({ api, busy }: { api: Api; busy: boolean }) {
  const current = useChat(activeConversation)
  const { id, messages, contextStart, summary, context } = current
  const [open, setOpen] = useState(false)
  const used = context?.used
  const capacity = context?.window
  const estimated = context?.source === 'estimated'
  const percent = capacity && used != null ? used * 100 / capacity : null
  const warning = percent != null && percent >= 80
  const count = used == null ? '' : used >= 1000 ? Math.round(used / 100) / 10 + 'k' : String(used)
  const label = percent != null ? Math.round(percent) + '%' : count ? count + ' 토큰' : ''
  const chipLabel = '컨텍스트' + (label && ' ' + (estimated ? '약 ' : '') + label)
  const basis = used == null ? '사용량 정보 없음' : [
    used.toLocaleString('ko-KR') + ' 토큰',
    capacity ? '한도 ' + capacity.toLocaleString('ko-KR') : '한도 미보고',
    estimated ? '추정치 (프롬프트 두 글자당 한 토큰)' : '총괄이 보고한 입력량',
    warning ? '압축을 권장합니다' : '',
  ].filter(Boolean).join(' / ')
  const compact = useMutation({
    mutationKey: ['chat', id, 'send', 'compact'],
    mutationFn: () => api.compact(requestHistory(current, messages, true)),
    onError: () => setOpen(true),
    onSuccess: ({ summary, context }) => {
      if (conversation(id)?.messages.length !== messages.length) return
      updateConversation(id, { contextStart: messages.length, summary, context }, true)
      setOpen(false)
    },
  })
  const reportRuns = new Set(messages
    .filter((turn) => turn.dispatch === 'started' && !turn.reported && turn.cards.every((card) => card.runId))
    .flatMap((turn) => turn.cards.map((card) => card.runId)))
  const collectingReport = useIsFetching({
    queryKey: ['detail'],
    predicate: ({ queryKey }) => typeof queryKey[1] === 'string' && reportRuns.has(queryKey[1]),
  })
  const disabled = busy || compact.isPending || collectingReport > 0
  const fresh = messages.length === contextStart
  return (
    <div onKeyDown={(event) => {
      if (event.key === 'Escape') setOpen(false)
    }} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }}>
      <button type="button" aria-label={chipLabel} aria-expanded={open} title={basis} onClick={() => setOpen(!open)}
        className={'flex items-center gap-2 rounded-full border bg-panel hover:bg-raised px-3 py-1 text-xs ' +
          (warning ? 'text-waiting border-muted' : 'text-muted')}>
        {chipLabel}
        {percent != null && <progress className="w-10 h-1 accent-primary" max={100} value={Math.min(100, percent)} />}
      </button>
      {open && (
        <div className="absolute bottom-full right-0 mb-2 z-20 w-60 max-w-full rounded-xl border border-muted bg-panel p-3 space-y-2 text-xs">
          <p className="text-muted">{basis}</p>
          <button className="block px-2 enabled:hover:bg-raised disabled:text-muted" disabled={disabled || fresh}
            onClick={() => compact.mutate()}>압축하기</button>
          <p className="text-muted">최근 대화를 요약해 다음 요청에 보냅니다. 요약과 요청을 합쳐 최대 40개입니다.</p>
          <button className="block px-2 enabled:hover:bg-raised disabled:text-muted" disabled={disabled || (fresh && !summary)}
            onClick={() => {
              updateConversation(id, { contextStart: messages.length, summary: undefined, context: undefined }, true)
              compact.reset()
              setOpen(false)
            }}>초기화</button>
          <p className="text-muted">화면 기록을 유지하고 이전 대화와 요약을 전송에서 제외합니다.</p>
          {compact.error && <p role="alert" className="text-failure">{compact.error.message}</p>}
        </div>
      )}
    </div>
  )
}

function useDispatch(api: Api, chatId: string) {
  const cache = useQueryClient()
  const plan = useMutation({
    mutationKey: ['chat', chatId, 'run'],
    mutationFn: ({ cards }: { index: number; cards: Card[] }) => {
      const current = conversation(chatId)
      if (!current?.repo) throw new Error('대화 폴더를 확인하세요.')
      return api.startPlan({
        ...(current.path ? { workflow_path: current.path } : {}),
        repo: current.repo,
        tasks: cards.map(({ id, task, title, branch, agent, depends_on }) => ({ id, task, title, branch, agent, depends_on })),
      })
    },
    onError: (error, { index }) => {
      patchTurn(chatId, index, { dispatch: 'failed', dispatchError: error.message })
    },
    onSuccess: ({ runs }, { index }) => {
      const ids = new Map(runs.map(({ id, run_id }) => [id, run_id]))
      updateConversation(chatId, ({ messages }) => ({
        messages: messages.map((turn, i) =>
          i === index
            ? {
                ...turn,
                dispatch: 'started' as const,
                cards: turn.cards.map((card) =>
                  ids.has(card.id) ? { ...card, runId: ids.get(card.id), dispatchError: undefined } : card,
                ),
              }
            : turn,
        ),
      }), true)
      void cache.invalidateQueries({ queryKey: ['runs'] })
    },
  })
  function dispatch(index: number, cards: Card[]) {
    const turn = conversation(chatId)?.messages[index]
    if (!turn || !cards.length || turn.cards.some((card) =>
      card.runId && cards.some((selected) => selected.id === card.id),
    )) return
    if (cache.isMutating({
      mutationKey: ['chat', chatId, 'run'],
      predicate: (mutation) => (mutation.state.variables as { index: number }).index === index,
    })) return
    patchTurn(chatId, index, { dispatch: 'starting', dispatchError: undefined })
    plan.mutate({ index, cards })
  }
  const send = useMutation({
    mutationKey: ['chat', chatId, 'send'],
    mutationFn: (turns: Turn[]) => {
      const current = conversation(chatId)
      if (!current) throw new Error('대화가 삭제되었습니다.')
      return api.chat(requestHistory(current, turns))
    },
    onError: (error, turns) => patchTurn(chatId, turns.length - 1, { replyError: error.message }),
    onSuccess: ({ reply, tasks, files, context }, turns) => {
      const current = conversation(chatId)
      if (!current || current.messages.length !== turns.length) return
      if (files?.length) void cache.invalidateQueries({ queryKey: ['svg', chatId] })
      const cards = tasks.map(({ id, task, title, branch, depends_on }) => ({ id, task, title, branch, depends_on, agent: current.worker }))
      const index = current.messages.length
      updateConversation(chatId, {
        context,
        messages: [...current.messages, {
          role: 'assistant', files, cards, text: reply.trim() ? reply : '응답 내용이 없습니다.',
        }],
      }, true)
      // 보고에 대한 추가 제안을 자동 실행하면 총괄 호출이 무한히 반복될 수 있습니다.
      if (cards.length && current.repo && current.auto && turns.at(-1)?.kind !== 'report') {
        dispatch(index, cards)
      }
    },
  })
  return { send, dispatch }
}

const outcomes: Partial<Record<Detail['state'], string>> = {
  awaiting_approval: '승인 대기', succeeded: '완료', rejected: '거절됨',
  failed: '실패', usage_limited: '사용량 제한',
}

function describeRun(card: Card, detail: Detail) {
  const { state, events } = detail
  const workflow = events.find((event) =>
    event.type === 'workflow_loaded' || event.type === 'worktree_created',
  )?.payload.workflow as { tests?: { command?: string[] } | null } | undefined
  const command = workflow?.tests?.command
  const skipped = workflow?.tests === null ||
    (command?.length === 1 && command[0] === '/usr/bin/true')
  const gate = skipped ? ' / 테스트 관문 없음' : ''
  const summary = events.findLast((event) =>
    event.type === 'step_finished' && event.payload.step === 'implementing',
  )?.payload.summary
  const reason = events.findLast((event) =>
    event.type === 'state_changed' && ['failed', 'rejected', 'usage_limited'].includes(String(event.payload.to)),
  )?.payload.reason
  const notes = [...new Set([summary, reason].filter((value) => typeof value === 'string' && value))]
  const agent = [card.agent.kind, card.agent.model].filter(Boolean).join(' ')
  return `${card.id} (${card.runId}) / ${agent} / ${outcomes[state]}${gate}\n` +
    Array.from(notes.join('\n') || '요약 없음').slice(0, 1000).join('')
}

function ReportWatcher({ api, chatId, index, cards }: {
  api: Api; chatId: string; index: number; cards: Card[]
}) {
  const { send } = useDispatch(api, chatId)
  const busy = useIsMutating({ mutationKey: ['chat', chatId, 'send'] })
  const results = useQueries({
    queries: cards.map(({ runId }) => runDetailQuery(api, runId!)),
  })
  useEffect(() => {
    if (busy || results.some((r) => r.isFetching || r.isError || !r.data || !outcomes[r.data.state])) return
    // 여러 묶음이 동시에 끝나거나 효과가 다시 실행돼도 최신 기록에서 차례를 확인합니다.
    const messages = conversation(chatId)?.messages
    if (!messages || messages[index]?.reported || messages.at(-1)?.role !== 'assistant') return
    const text = [
      '작업 보고',
      '아래 결과를 요약해 주세요. 추가 작업은 제안하지 마세요.',
      ...cards.map((card, i) => describeRun(card, results[i].data!)),
    ].join('\n\n')
    const turns: Turn[] = [
      ...messages.map((turn, i) => i === index ? { ...turn, reported: true } : turn),
      { role: 'user', kind: 'report', source: index, text, cards: [] },
    ]
    updateConversation(chatId, { messages: turns }, true)
    send.mutate(turns)
  })
  return null
}

export function Reports({ api, runs }: { api: Api; runs: Run[] }) {
  const conversations = useChat((state) => state.conversations)
  const ids = new Set(runs.map((run) => run.id))
  return conversations.flatMap(({ id, messages }) => messages.map((turn, index) =>
    turn.dispatch === 'started' && !turn.reported && turn.cards.length > 0 &&
    turn.cards.every((card) => card.runId && ids.has(card.runId)) ? (
      <ReportWatcher key={id + ':' + index} api={api} chatId={id} index={index} cards={turn.cards} />
    ) : null,
  ))
}

export function MergeAlert({ detail, showPath = false }: { detail: Detail; showPath?: boolean }) {
  const last = detail.events.findLast((event) => event.type === 'state_changed')?.payload
  if (detail.state !== 'awaiting_approval' || last?.from !== 'merging' || last.to !== 'awaiting_approval')
    return null
  const path = showPath && detail.events.findLast((event) => event.type === 'worktree_created')?.payload.path
  return (
    <div role="alert" className="text-failure break-all">
      <p>병합하지 못했습니다. 작업 결과는 보존했습니다.</p>
      <p>{String(last.reason ?? '')}</p>
      {typeof path === 'string' && <p>작업 트리 <code>{path}</code></p>}
    </div>
  )
}

export function NextTaskNotice({ api, id }: { api: Api; id: string }) {
  const cards = useChat((state) => state.conversations
    .flatMap((chat) => chat.messages)
    .find((turn) => turn.cards.some((card) => card.runId === id))?.cards)
  const runs = useQuery({ queryKey: ['runs'], queryFn: api.list, enabled: false }).data
  const parent = cards?.find((card) => card.runId === id)
  if (!cards || !parent) return null
  const byId = new Map(runs?.map((run) => [run.id, run]))
  const merged = new Set(cards.filter((card) =>
    card.runId && byId.get(card.runId)?.status === 'succeeded').map((card) => card.id))
  const next = cards.some((card) =>
    card.runId && !byId.get(card.runId)?.finished_at &&
    card.depends_on?.includes(parent.id) &&
    card.depends_on.every((name) => name === parent.id || merged.has(name)))
  return next ? <span>병합하면 다음 작업이 시작됩니다.</span> : null
}

function Decision({ api, id, view, inline = false }: {
  api: Api; id: string; view: (id: string) => void; inline?: boolean
}) {
  const cache = useQueryClient()
  const detail = useQuery(runDetailQuery(api, id, !inline))
  const action = useMutation({
    mutationFn: (choice: 'approve' | 'reject') =>
      api.action(id, choice, choice === 'reject' ? '대화에서 거절' : undefined),
    onSettled: () => Promise.all([
      cache.invalidateQueries({ queryKey: ['detail'] }),
      cache.invalidateQueries({ queryKey: ['diff', id] }),
      cache.invalidateQueries({ queryKey: ['runs'] }),
    ]),
  })
  const state = detail.data?.state ?? action.data?.state
  const merging = state === 'merging' || (action.isPending && action.variables === 'approve')
  if (inline && state !== 'awaiting_approval' && !merging)
    return <Button variant="outline" onClick={() => view(id)}>보기</Button>
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {!inline && <><code className="break-all">{id}</code><span>{!merging && state && outcomes[state]}</span></>}
      {merging && <span role="status">병합 전 테스트 및 병합 중…</span>}
      <Button size="sm" variant="outline" onClick={() => view(id)}>변경 보기</Button>
      {state === 'awaiting_approval' && (
        <>
          <NextTaskNotice api={api} id={id} />
          {!action.isPending && detail.data && <MergeAlert detail={detail.data} />}
          <Button size="sm" disabled={action.isPending} onClick={() => action.mutate('approve')}>승인</Button>
          <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate('reject')}>거절</Button>
        </>
      )}
      {(action.error || detail.error) && <span role="alert">{(action.error ?? detail.error)?.message}</span>}
    </div>
  )
}

export function Chat({
  api,
  view,
  actions,
  show,
  visible,
  renderStatus,
}: {
  api: Api
  actions: HTMLDivElement | null
  show: () => void
  view: (id: string) => void
  renderStatus: (id: string, ordered: boolean) => React.ReactNode
  visible: boolean
}) {
  const { id: chatId, repo, path, lead, worker, auto, messages, contextStart, summary } = useChat(activeConversation)
  const storageWarning = useStorageWarning()
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const savedScroll = useRef<number | null>(null)
  const wasVisible = useRef(visible)
  const cache = useQueryClient()
  const status = useAgentStatus(api)
  const available = (choice: AgentChoice) =>
    !status.isError &&
    status.data?.agents.some((a) => a.agent === choice.kind && a.method === 'subscription')
  const folder = useMutation({
    mutationKey: ['chat', chatId, 'pick', 'folder'],
    mutationFn: () => window.banjang.chooseFolder(),
    onSuccess: (selected) => {
      if (selected && selected !== repo) updateConversation(chatId, { repo: selected, path: '' })
    },
  })
  const choose = useMutation({
    mutationKey: ['chat', chatId, 'pick'],
    mutationFn: () => window.banjang.chooseWorkflow(),
    onSuccess: (path) => {
      if (path) updateConversation(chatId, { path })
    },
  })
  const { send, dispatch } = useDispatch(api, chatId)
  const start = useMutation({
    mutationKey: ['chat', chatId, 'run'],
    mutationFn: ({ card }: { card: Card; index: number }) =>
      api.start(path, card.agent, card.task, repo, card.title, card.branch),
    onError: (error, { card, index }) => {
      updateCard(chatId, index, card.id, { dispatchError: error.message })
    },
    onSuccess: ({ id }, { card, index }) => {
      updateCard(chatId, index, card.id, { runId: id, dispatchError: undefined })
      patchTurn(chatId, index, { dispatch: 'started', dispatchError: undefined })
      void cache.invalidateQueries({ queryKey: ['runs'] })
    },
  })
  // 대화를 다시 열면 이전 컴포넌트가 시작한 요청도 중복 실행을 막아야 합니다.
  const sending = useIsMutating({ mutationKey: ['chat', chatId, 'send'] }) > 0
  const pendingRuns = useMutationState({
    filters: { mutationKey: ['chat', chatId, 'run'], status: 'pending' },
    select: (mutation) => mutation.state.variables as { index: number; card?: Card },
  })
  const starting = pendingRuns.length > 0
  const unanswered = messages.at(-1)?.role === 'user'
  const picking = useIsMutating({ mutationKey: ['chat', chatId, 'pick'] }) > 0
  const choosingFolder = useIsMutating({ mutationKey: ['chat', chatId, 'pick', 'folder'] }) > 0
  const cannotStart = starting || picking || !repo
  function sendBlockReason() {
    if (choosingFolder) return '폴더를 선택하고 있습니다.'
    if (picking) return '순서표를 선택하고 있습니다.'
    if (sending) return '총괄의 답변을 기다리고 있습니다.'
    if (status.isPending || status.isFetching) return '총괄의 로그인을 확인하고 있습니다.'
    if (!available(lead)) return '구독으로 로그인한 총괄 AI를 선택하세요.'
    if (unanswered) return '이전 메시지를 다시 시도하거나 새 대화를 시작하세요.'
    return ''
  }
  const reason = sendBlockReason()
  const blocked = !!reason
  const folderButton = (
    <Button
      variant={repo ? 'ghost' : 'default'}
      size="sm"
      className="min-w-0 max-w-48"
      title={repo || undefined}
      disabled={picking || (!!repo && !!messages.length)}
      onClick={() => folder.mutate()}
    >
      <Folder />
      <span className="truncate">
        {repo ? (repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo) : '폴더 고르기 (선택)'}
      </span>
    </Button>
  )
  const settings = (error?: string) =>
    repo && !path && error?.includes('테스트 명령을 먼저 정해 주세요.') ? (
      <ProjectTestButton key={repo} api={api} repo={repo} inline />
    ) : null
  const workflowButton = (
    <Button
      variant="outline"
      size="sm"
      title={path || undefined}
      disabled={starting || picking || sending}
      onClick={() => choose.mutate()}
    >
      <FileText />
      <span>{path ? '순서표 바꾸기' : '순서표 고르기'}</span>
      {path && <span className="max-w-40 truncate">{path.split(/[\\/]/).pop()}</span>}
    </Button>
  )
  const hasPendingCards = messages.some((turn) => turn.cards.some((card) => !card.runId))
  useEffect(() => {
    if (visible && log.current) {
      log.current.scrollTop = !wasVisible.current && savedScroll.current !== null
        ? savedScroll.current : log.current.scrollHeight
      savedScroll.current = log.current.scrollTop
    }
    wasVisible.current = visible
  }, [visible, messages.length, sending, contextStart, summary])
  useEffect(() => {
    if (visible && !blocked) input.current?.focus()
  }, [visible, blocked])
  function submit() {
    if (blocked || !draft.trim() || conversation(chatId)?.messages !== messages) return
    const turns = [...messages, { role: 'user' as const, text: draft, cards: [] }]
    updateConversation(chatId, { messages: turns }, true)
    setDraft('')
    send.mutate(turns)
  }
  return (
    <section aria-label="총괄 대화" className="flex flex-col h-full min-h-0">
      {actions &&
        createPortal(
          <Button
            size="icon"
            title="새 대화"
            aria-label="새 대화"
            variant="ghost"
            onClick={() => {
              show()
              newConversation()
              input.current?.focus()
            }}
          >
            <Plus />
          </Button>,
          actions,
        )}

      {storageWarning && (
        <p role="alert" className="p-2 text-waiting">
          대화를 저장하지 못했습니다. 다시 열면 실행 ID가 누락될 수 있으니 실행 목록을 확인하세요.
        </p>
      )}
      <div ref={log} onScroll={event => {
        if (visible) savedScroll.current = event.currentTarget.scrollTop
      }} className="flex-1 min-h-0 overflow-y-auto px-6 py-8">
        <div className="mx-auto max-w-[760px] space-y-5">
          {!messages.length && (
            <div className="py-12 text-center space-y-2">
              <h1>어떤 작업을 맡기시겠어요?</h1>
              <p className="text-muted">
                {repo ? '총괄은 폴더를 읽고 작업을 제안합니다.' : '폴더 없이도 질문할 수 있습니다.'}
              </p>
              {!repo && folderButton}
            </div>
          )}
          <div role="log" aria-live="polite" className="space-y-7 leading-6">
            {messages.map(({ role, text, cards, files, kind, source, reported, dispatchError, dispatch: stage }, index) => (
              <div key={index} className="space-y-3">
                <div
                  className={
                    kind === 'report'
                      ? 'mx-auto max-w-[640px] space-y-3 rounded-xl border bg-panel p-4'
                      : role === 'user'
                      ? 'ml-auto w-fit max-w-[80%] rounded-xl px-4 py-3 bg-raised'
                      : ''
                  }
                >
                  <p className="sr-only">{role === 'user' ? '사용자' : '총괄'}</p>
                  <p className="whitespace-pre-wrap break-words">{text}</p>
                  {kind === 'report' && source !== undefined && messages[source]?.cards.map(({ runId }) =>
                    runId && <Decision key={runId} api={api} id={runId} view={view} />,
                  )}
                </div>
                {role === 'assistant' && (
                  <Attachments chatId={chatId} text={text} files={files} />
                )}
                {cards.some((card) => !card.runId) && (
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    {workflowButton}
                  </div>
                )}
                {(dispatchError || (stage === 'starting' && !starting)) && (
                  <div role="alert" className="flex flex-wrap items-center gap-2 text-failure">
                    {dispatchError ?? '접수 결과를 확인할 수 없습니다. 실행 목록을 먼저 확인하세요.'}
                    {settings(dispatchError)}
                    <Button size="sm" disabled={cannotStart || cards.some((c) => !c.runId && !c.task.trim())}
                      onClick={() => dispatch(index, cards.filter((card) => !card.runId))}>
                      다시 맡기기
                    </Button>
                  </div>
                )}
                {cards.length >= 2 && cards.some((card) => !card.runId) && (
                  <Button
                    className="flex w-fit ml-auto"
                    size="sm"
                    disabled={
                      cannotStart ||
                      cards.some((c) => !c.runId && (!c.task.trim() || !available(c.agent)))
                    }
                    onClick={() => {
                      start.reset()
                      dispatch(index, cards.filter((card) => !card.runId))
                    }}
                  >
                    모두 실행 (동시 2개)
                  </Button>
                )}
                {!!cards.length && (
                  <div className="divide-y rounded-xl border bg-panel">
                    {cards.map((card) => {
                      const locked =
                        !!card.runId ||
                        pendingRuns.some((run) =>
                          run.index === index && (!run.card || run.card.id === card.id),
                        )
                      return (
                        <article
                          key={card.id}
                          aria-label={card.title || card.id}
                          className="grid grid-cols-[minmax(0,1fr)] gap-2 p-3"
                        >
                          <h2 className="break-all font-mono text-xs text-primary w-fit max-w-full bg-raised rounded-full px-2 py-1">
                            {card.title || card.id}
                          </h2>
                          {!!card.depends_on?.length && (
                            <p className="text-xs text-muted break-all">먼저 끝나야 하는 작업: {card.depends_on.join(', ')}</p>
                          )}
                          <textarea
                            aria-label={card.id + ' 지시문'}
                            rows={3}
                            maxLength={4000}
                            disabled={locked}
                            className="w-full rounded-xl border p-3 bg-panel"
                            value={card.task}
                            onChange={(e) => updateCard(chatId, index, card.id, { task: e.target.value })}
                          />
                          <div className="flex flex-wrap items-center gap-2">
                            <Choice
                              label="작업자 AI"
                              api={api}
                              value={card.agent}
                              disabled={locked}
                              change={(agent) => updateCard(chatId, index, card.id, { agent })}
                            />
                            {!cards.some((item) => item.depends_on?.length) && <Button
                              className="ml-auto"
                              disabled={
                                locked || cannotStart || !card.task.trim() || !available(card.agent)
                              }
                              onClick={() => {
                                start.mutate({ index, card })
                              }}
                            >
                              {card.runId ? '실행됨' : locked ? '시작 중…' : '실행'}
                            </Button>}
                            {card.runId && (
                              <>
                                {renderStatus(card.runId, !!card.depends_on?.length)}
                                <code className="text-xs text-muted break-all">{card.runId}</code>
                                {!reported && (
                                  <Decision api={api} id={card.runId} view={view} inline />
                                )}
                              </>
                            )}
                          </div>
                          {!locked && card.dispatchError && !dispatchError && (
                            <div role="alert" className="text-failure">
                              {card.dispatchError}
                              {settings(card.dispatchError)}
                              {card.dispatchError.includes('테스트 명령을 먼저 정해 주세요.') && (
                                <Button size="sm" disabled={cannotStart || !card.task.trim() || !available(card.agent)}
                                  onClick={() => start.mutate({ index, card })}>
                                  다시 맡기기
                                </Button>
                              )}
                            </div>
                          )}
                        </article>
                      )
                    })}
                  </div>
                )}
                {index + 1 === contextStart && (
                  <div className="border-t pt-2 text-xs text-muted text-center">
                    {summary ? (
                      <details>
                        <summary className="cursor-pointer">여기까지 압축됨</summary>
                        <p className="whitespace-pre-wrap break-words text-left p-3">{summary}</p>
                      </details>
                    ) : '여기부터 새 컨텍스트'}
                  </div>
                )}
              </div>
            ))}
            {sending && (
              <p className="flex items-center gap-2 text-muted">
                <LoaderCircle size={14} className="motion-safe:animate-spin" />
                총괄이 생각하는 중…
              </p>
            )}
          </div>
          {unanswered && !sending && (
            <div role="alert" className="flex gap-3 items-center text-failure">
              {messages.at(-1)?.replyError ?? '응답이 중단되었습니다.'}
              <Button
                variant="outline"
                disabled={choosingFolder || status.isFetching || !available(lead)}
                onClick={() => send.mutate(messages)}
              >
                다시 시도
              </Button>
            </div>
          )}
        </div>
      </div>
      <div className="px-6 pb-3 pt-2">
        <div className="mx-auto max-w-[760px]">
          <div className="rounded-xl border bg-panel p-3 focus-within:border-primary">
            <textarea
              id="chat-message"
              aria-label="메시지"
              ref={input}
              rows={2}
              maxLength={8000}
              value={draft}
              className="block w-full resize-none px-1 placeholder:text-muted focus:outline-none"
              placeholder="메시지 입력 (Shift+Enter로 줄바꿈)"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault()
                  submit()
                }
              }}
            />
            <div className="relative flex flex-wrap items-center justify-end gap-2 mt-2">
              <ContextMenu api={api} busy={sending || starting || picking || unanswered} />
              <Choice
                label="총괄 AI"
                api={api}
                value={lead}
                change={(lead) => updateConversation(chatId, { lead })}
                disabled={sending}
              />
              <Button
                size="sm"
                variant="outline"
                aria-label="자동 맡기기"
                aria-pressed={auto}
                disabled={sending}
                onClick={() => updateConversation(chatId, { auto: !auto })}
              >
                자동 맡기기 {auto ? '켜짐' : '꺼짐'}
              </Button>
              <Choice label="작업자" api={api} value={worker} disabled={sending}
                change={(worker) => updateConversation(chatId, { worker })} />
              <Button
                aria-label="전송"
                title="전송"
                size="icon"
                className="rounded-full"
                disabled={blocked || !draft.trim()}
                onClick={submit}
              >
                <ArrowUp />
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-2 text-muted text-xs">
            {folderButton}
            {repo && !path && <ProjectTestButton key={repo} api={api} repo={repo} />}
            {!repo && <span>폴더 없이 일반 대화 중, 작업을 맡기려면 폴더를 고르세요</span>}
            {repo && !hasPendingCards && workflowButton}
            {reason && <span role="status">{reason}</span>}
            {choose.error && <span role="alert">순서표를 열 수 없습니다. 다시 선택하세요.</span>}
            {folder.error && <span role="alert">폴더를 열 수 없습니다. 다시 선택하세요.</span>}
          </div>
        </div>
      </div>
    </section>
  )
}

function Preview({ svg, alt }: { svg: string; alt: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return <span>그림을 표시할 수 없습니다.</span>
  return (
    <img
      src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)}
      alt={alt}
      className="rounded-xl bg-preview object-contain"
      style={{ maxWidth: 'min(100%, 240px)', maxHeight: 240 }}
      onError={() => setFailed(true)}
    />
  )
}

function Thumbnail({ chatId, path }: { chatId: string; path: string }) {
  const svg = useQuery({
    queryKey: ['svg', chatId, path],
    queryFn: () => window.banjang.readSvg(chatId, path),
    retry: false,
  })
  if (svg.isPending) return <span>그림을 불러오는 중…</span>
  if (svg.isError) return <span>그림을 불러올 수 없습니다.</span>
  return <Preview key={svg.data} svg={svg.data} alt={path} />
}

function Attachments({ chatId, text, files = [] }: {
  chatId: string
  text: string
  files?: ChatFile[]
}) {
  const action = useMutation({ mutationFn: (run: () => Promise<void>) => run() })
  const blocks = Array.from(text.matchAll(/<svg\b[\s\S]*?<\/svg>/gi), (match) => match[0])
    .filter((svg) => new TextEncoder().encode(svg).length <= inlineSvgLimit)
  if (!files.length && !blocks.length) return null
  return (
    <div className="flex flex-wrap gap-2 text-sm">
      {files.map(({ path, size }) => (
        <div key={path} className="max-w-full space-y-2 rounded-xl border bg-panel p-3">
          {/\.svg$/i.test(path) && size <= 1024 * 1024 && <Thumbnail chatId={chatId} path={path} />}
          <p className="break-all">{path} <span className="text-muted">{size.toLocaleString()} B</span></p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={action.isPending}
              onClick={() => action.mutate(() => window.banjang.openFile(chatId, path))}>
              열기
            </Button>
            <Button size="sm" variant="outline" disabled={action.isPending}
              onClick={() => action.mutate(() => window.banjang.revealFile(chatId, path))}>
              Finder에서 보기
            </Button>
          </div>
        </div>
      ))}
      {blocks.map((svg, index) => (
        <div key={index} className="max-w-full space-y-2">
          <Preview key={svg} svg={svg} alt={`답변 그림 ${index + 1}`} />
          <Button size="sm" variant="outline" disabled={action.isPending}
            onClick={() => action.mutate(() => window.banjang.saveSvg(svg))}>
            SVG로 저장
          </Button>
        </div>
      ))}
      {action.isError && <p role="alert">파일을 처리하지 못했습니다. 경로와 권한을 확인하세요.</p>}
    </div>
  )
}
