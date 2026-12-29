import { messageLinks } from '../../webAddress'
import { notifyReply } from './notifications'
import { descriptions, roles, useNames } from './names'
import { DiscardButton, ResumeButton, ReviewerLabel, StopButton } from './RunInfo'
import { hasMergeConflict, Revision, useRevision } from './Revision'
import { revisionSeq, runDetailQuery } from './runDetailQuery'
import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useIsFetching, useIsMutating, useMutationState, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { createPortal } from 'react-dom'
import { ArrowUp, ChevronDown, Folder, LoaderCircle, Plus } from 'lucide-react'
import { ProjectTestButton } from './ProjectTestButton'
import { AgentDialog, useAgentStatus } from './AgentDialog'
import { inlineSvgLimit } from '../../shared'
import type { AgentChoice, Api, ChatFile, ChatMessage, Detail, Run } from './api'
import { defaultAgent, activeConversation, newConversation, updateConversation, type Turn, updateCard, useChat, useStorageWarning, type Card } from './chatStore'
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
          <span className="capitalize">{value.kind}</span> {value.model ?? '기본 모델'}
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

function AgentSettings({ api, login, disabled }: { api: Api; login: boolean; disabled: boolean }) {
  const names = useNames()
  const chat = useChat(activeConversation)
  const ending = names.worker.charCodeAt(names.worker.length - 1) - 0xac00
  const particle = ending >= 0 && ending <= 11171 && !(ending % 28) ? '와' : '과'
  const trigger = useRef<HTMLButtonElement>(null)
  const modal = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    modal.current?.showModal()
    modal.current?.querySelector('button')?.focus()
  }, [open])
  function close() {
    modal.current?.close?.()
    setOpen(false)
    trigger.current?.focus()
  }
  return (
    <>
      <Button ref={trigger} size="sm" variant="outline" disabled={disabled} aria-haspopup="dialog"
        className="max-w-full w-40 h-auto min-h-7 flex-wrap" onClick={() => setOpen(true)}>
        AI 설정{login && <span className="text-waiting">구독 로그인 필요</span>}
      </Button>
      {open && (
        <dialog ref={modal} aria-label="AI 설정"
          className="m-auto w-96 max-w-[95vw] max-h-[90vh] overflow-auto rounded-xl border bg-panel text-ink"
          onCancel={event => {
            if (event.target !== event.currentTarget) return
            event.preventDefault()
            close()
          }}
          onClick={event => { if (event.target === event.currentTarget) close() }}>
          <div className="space-y-4 p-5">
            <h2>AI 설정</h2>
            {roles.map(role => (
              <div key={role} className="space-y-1">
                <strong className="break-all">{names[role]}</strong>
                <p className="text-xs text-muted">{descriptions[role]}</p>
                <Choice api={api} label={names[role] + ' AI'} value={chat[role]} disabled={disabled}
                  change={choice => updateConversation(chat.id, { [role]: choice })} />
              </div>
            ))}
            <div className="space-y-1">
              <strong>검토</strong>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={!!chat.reviewer} disabled={disabled}
                  onChange={event => updateConversation(chat.id, {
                    reviewer: event.target.checked
                      ? chat.worker.kind === 'claude' ? { kind: 'codex' } : defaultAgent
                      : null,
                  })} />
                다른 AI에게 결과 검토 맡기기
              </label>
              <p className="text-xs text-muted">승인하기 전에 다른 AI가 바뀐 내용을 한 번 더 확인해요. 그만큼 사용량이 늘어요.</p>
              {chat.reviewer && <Choice api={api} label="검토 AI" value={chat.reviewer} disabled={disabled}
                change={reviewer => updateConversation(chat.id, { reviewer })} />}
              {chat.reviewer?.kind === chat.worker.kind && <p className="text-xs text-waiting break-all">
                {names.worker}{particle} 다른 AI를 고르면 놓친 문제를 찾기 더 좋아요.
              </p>}
            </div>
            <Button variant="outline" onClick={close}>닫기</Button>
          </div>
        </dialog>
      )}
    </>
  )
}

const projectExamples = [
  ['기능 추가하기', '이런 기능을 추가해 줘: '],
  ['문서 다듬기', 'README를 처음 보는 사람도 이해하기 쉽게 다듬어 줘'],
  ['오류 고치기', '이런 문제가 있어. 원인을 찾아 고쳐 줘: '],
  ['프로젝트 알아보기', '이 프로젝트가 무엇을 하는지 쉽게 설명해 줘'],
]
const chatExamples = [
  ['아이디어 정리하기', '이 아이디어를 함께 정리해 줘: '],
  ['글 다듬기', '이 글을 읽기 쉽게 다듬어 줘: '],
]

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
  const leadName = useNames(state => state.lead)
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
    estimated ? '추정치 (프롬프트 두 글자당 한 토큰)' : leadName + ' 보고 입력량',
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
        <div data-floating="" className="absolute bottom-full right-0 mb-2 z-20 w-60 max-w-full rounded-xl border border-muted bg-panel p-3 space-y-2 text-xs">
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
    mutationFn: ({ cards, reviewer }: { index: number; cards: Card[]; reviewer: AgentChoice | null }) => {
      const current = conversation(chatId)
      if (!current?.repo) throw new Error('대화 폴더를 확인하세요.')
      return api.startPlan({
        repo: current.repo,
        tasks: cards.map(({ id, task, title, branch, agent, depends_on }) => ({ id, task, title, branch, agent, depends_on, reviewer: reviewer ?? undefined })),
      })
    },
    onError: (error, { index }) => {
      patchTurn(chatId, index, { dispatch: 'failed', dispatchError: error.message })
    },
    onSuccess: ({ runs }, { index, reviewer }) => {
      const ids = new Map(runs.map(({ id, run_id }) => [id, run_id]))
      updateConversation(chatId, ({ messages }) => ({
        messages: messages.map((turn, i) =>
          i === index
            ? {
                ...turn,
                dispatch: 'started' as const,
                cards: turn.cards.map((card) =>
                  ids.has(card.id) ? { ...card, reviewer, runId: ids.get(card.id), dispatchError: undefined } : card,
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
    plan.mutate({ index, cards, reviewer: conversation(chatId)?.reviewer ?? null })
  }
  const send = useMutation({
    mutationKey: ['chat', chatId, 'send'],
    mutationFn: (turns: Turn[]) => {
      const current = conversation(chatId)
      if (!current) throw new Error('대화가 삭제되었습니다.')
      return api.chat(requestHistory(current, turns))
    },
    onError: (error, turns) => {
      const current = conversation(chatId)
      if (!current) return
      patchTurn(chatId, turns.length - 1, { replyError: error.message })
      if (turns.at(-1)?.kind !== 'report') void notifyReply(current, 'failure')
    },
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
      // 보고에 대한 추가 제안을 자동 실행하면 답변 요청이 무한히 반복될 수 있습니다.
      if (turns.at(-1)?.kind === 'report') return
      const autoStart = cards.length > 0 && !!current.repo && current.auto
      void notifyReply(current, cards.length && !autoStart ? 'proposal' : 'reply')
      if (autoStart) dispatch(index, cards)
    },
  })
  return { send, dispatch }
}

const outcomes: Partial<Record<Detail['state'], string>> = {
  awaiting_approval: '승인 대기', succeeded: '완료', rejected: '거절됨',
  failed: '실패', usage_limited: '사용량 제한',
}

function reviewNotice(detail: Detail, change?: Record<string, unknown>) {
  if (change?.from !== 'reviewing' || change.to !== 'awaiting_approval' || change.revision_failed) return
  const workflow = detail.events.find(event => event.payload.workflow)?.payload.workflow as
    { agent?: AgentChoice; review?: { agent?: AgentChoice | null } } | undefined
  const reviewer = workflow?.review?.agent
  const different = reviewer && (reviewer.kind !== workflow?.agent?.kind ||
    (reviewer.model ?? null) !== (workflow?.agent?.model ?? null))
  const reason = String(change.reason ?? '')
  switch (change.review) {
    case 'passed':
      return { title: different ? '다른 AI의 검토를 통과했어요.' : '검토를 통과했어요.',
        reason: reason === '검토 통과' ? '' : reason, passed: true }
    case 'changes_requested':
      return { title: '검토에서 고칠 점이 남았어요. 의견을 보고 승인할지 정해 주세요.', reason }
    case 'unfinished':
      return { title: '검토를 마치지 못했어요. 바뀐 내용을 직접 확인해 주세요.', reason }
  }
}

export function describeRun(card: Card, detail: Detail) {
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
  const last = events.findLast(event =>
    event.type === 'state_changed' && event.payload.to === 'awaiting_approval',
  )?.payload
  const failure = last?.revision_failed ? '의견대로 고치지 못했습니다. ' + String(last.reason) : undefined
  const review = reviewNotice(detail, last)
  const note = review && [review.title, Array.from(review.reason).slice(0, 300).join('')].join(' ').trim()
  const notes = [...new Set([note, failure, summary, reason].filter((value) => typeof value === 'string' && value))]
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
  const cache = useQueryClient()
  const revising = useIsMutating({ mutationKey: ['revise'] })
  useEffect(() => {
    if (busy) return
    // 동시에 끝난 보고도 대화에 하나씩 추가하며, 다시 열면 마지막으로 보고한 의견부터 비교합니다.
    const messages = conversation(chatId)?.messages
    const source = messages?.[index]
    if (!messages || !source || messages.at(-1)?.role !== 'assistant') return
    const ready = source.cards.flatMap((card, i) => {
      const result = results[i]
      const detail = result?.data
      if (!detail || result.isFetching || result.isError || !outcomes[detail.state] ||
        cache.getQueryData(['detail', card.runId]) !== detail ||
        (revising && cache.isMutating({ mutationKey: ['revise', card.runId] }))) return []
      const seq = revisionSeq(detail)
      if (source.reported && seq <= (card.reportedSeq ?? 0)) return []
      return [{ card, detail, seq }]
    })
    if (!ready.length || (!source.reported && ready.length !== source.cards.length)) return
    const selected = source.reported ? ready.slice(0, 1) : ready
    const text = [
      '작업 보고',
      '아래 결과를 요약해 주세요. 추가 작업은 제안하지 마세요.',
      ...selected.map(({ card, detail }) => describeRun(card, detail)),
    ].join('\n\n')
    const updated = source.cards.map(card => {
      const entry = selected.find(item => item.card === card)
      return entry ? { ...card, reportedSeq: entry.seq } : card
    })
    const turns: Turn[] = [
      ...messages.map((turn, i) => i === index ? { ...turn, reported: true, cards: updated } : turn),
      { role: 'user', kind: 'report', source: index, text, cards: [],
        reportRun: source.reported ? selected[0].card.runId : undefined },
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
    turn.dispatch === 'started' && turn.cards.length > 0 &&
    turn.cards.every((card) => card.runId && ids.has(card.runId)) ? (
      <ReportWatcher key={id + ':' + index} api={api} chatId={id} index={index} cards={turn.cards} />
    ) : null,
  ))
}

export function MergeAlert({ detail, showPath = false }: { detail: Detail; showPath?: boolean }) {
  const worker = useNames(state => state.worker)
  const ending = worker.charCodeAt(worker.length - 1) - 0xac00
  const subject = ending >= 0 && ending <= 11171 && ending % 28 ? '이' : '가'
  const last = detail.events.findLast((event) => event.type === 'state_changed')?.payload
  const review = reviewNotice(detail, last)
  if (detail.state === 'awaiting_approval' && review) {
    return <div role="status" className="w-full min-w-0 max-h-40 overflow-auto whitespace-pre-wrap break-all text-sm">
      <p className={review.passed ? 'text-success' : 'text-waiting'}>{review.title}</p>
      {review.reason && <p>{review.reason}</p>}
    </div>
  }
  if (detail.state === 'awaiting_approval' && last?.revision_failed) {
    return <div role="alert" className="min-w-0 whitespace-pre-wrap break-all text-failure">
      <p>의견대로 고치지 못했습니다. 지금까지 바뀐 내용은 남아 있습니다.</p>
      <p>{String(last.reason ?? '')}</p>
    </div>
  }
  if (detail.state !== 'awaiting_approval' || last?.from !== 'merging' || last.to !== 'awaiting_approval')
    return null
  const path = showPath && detail.events.findLast((event) => event.type === 'worktree_created')?.payload.path
  return (
    <div role="alert" className="text-failure break-all">
      <p>병합하지 못했습니다. 작업 결과는 보존했습니다.</p>
      <p>{String(last.reason ?? '')}</p>
      {hasMergeConflict(detail) && <p>원본의 같은 부분이 그 사이에 바뀌었어요. 고칠 점 말하기를 누르면 {worker}{subject} 양쪽 내용을 합쳐요.</p>}
      {typeof path === 'string' && <p>작업 트리 <code>{path}</code></p>}
    </div>
  )
}

export function NextTaskNotice({ api, id, discard = false }: { api: Api; id: string; discard?: boolean }) {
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
    (discard || card.depends_on.every((name) => name === parent.id || merged.has(name))))
  if (discard) return next ? <p className="mt-2 text-sm">이 작업을 기다리던 다음 작업도 시작하지 않아요.</p> : null
  return next ? <span>병합하면 다음 작업이 시작됩니다.</span> : null
}

function Decision({ api, id, view, inline = false, reported }: {
  api: Api; id: string; view: (id: string) => void; inline?: boolean; reported?: boolean
}) {
  const cache = useQueryClient()
  const revision = useRevision(id)
  const detail = useQuery(runDetailQuery(api, id))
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
  const progress = state === 'implementing' ? '작업 중…' : state === 'testing' ? '테스트 중…'
    : state === 'reviewing' ? '검토 중…' : null
  const stopped = detail.data?.run.stopped
  if (stopped && !inline) return null
  if (reported && !stopped && !progress) return null
  if (inline && (stopped || (state !== 'awaiting_approval' && !merging)))
    return <div className="flex w-full flex-wrap items-center gap-2">
      <Button variant="outline" onClick={() => view(id)}>보기</Button>
      {stopped ? <>
        <ResumeButton api={api} id={id} />
        {state !== 'merging' && <DiscardButton key={id} api={api} id={id}>
          <NextTaskNotice api={api} id={id} discard />
        </DiscardButton>}
        <p role="status" className="w-full text-sm text-stopped break-words">
          작업이 멈췄어요. 이어서 하면 멈춘 단계부터 다시 시작해요.
        </p>
      </> : <>
        {detail.data && <StopButton api={api} id={id} detail={detail.data} />}
        {progress && !reported && <span role="status">{progress}</span>}
      </>}
    </div>
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-xs">
      {!inline && <><code className="break-all">{id}</code><span>{!merging && state && outcomes[state]}</span></>}
      {progress && <span role="status">{progress}</span>}
      {merging && <span role="status">병합 전 테스트 및 병합 중…</span>}
      <Button size="sm" variant="outline" onClick={() => view(id)}>변경 보기</Button>
      {state === 'awaiting_approval' && (
        <>
          <NextTaskNotice api={api} id={id} />
          <Button size="sm" disabled={action.isPending || revision.blocked} onClick={() => action.mutate('approve')}>승인</Button>
          <Revision detail={detail.data} api={api} id={id} disabled={action.isPending} control={revision} />
          <Button size="sm" variant="outline" disabled={action.isPending || revision.blocked} onClick={() => action.mutate('reject')}>거절</Button>
          {!action.isPending && detail.data && <MergeAlert detail={detail.data} />}
        </>
      )}
      {(action.error || detail.error) && <span role="alert">{(action.error ?? detail.error)?.message}</span>}
    </div>
  )
}

export type DraftInput = { focus: () => void; append: (message: string) => boolean }

function messageBody(text: string, open: (url: string) => void) {
  const parts: React.ReactNode[] = []
  let start = 0
  for (const { index, href, label } of messageLinks(text)) {
    parts.push(text.slice(start, index), <a key={index} href={href} title={href}
      className="text-running underline underline-offset-2"
      onClick={event => {
        event.preventDefault()
        open(href)
      }}>{label}</a>)
    start = index + label.length
  }
  parts.push(text.slice(start))
  return parts
}

export function Chat({
  openWeb,
  addProject,
  ref,
  api,
  view,
  actions,
  show,
  visible,
  fileOpen,
  renderStatus,
}: {
  api: Api
  addProject: (trigger: HTMLButtonElement) => void
  actions: HTMLDivElement | null
  show: () => void
  view: (id: string) => void
  ref?: React.Ref<DraftInput>
  renderStatus: (id: string, ordered: boolean) => React.ReactNode
  openWeb: (url: string) => void
  fileOpen: boolean
  visible: boolean
}) {
  const { id: chatId, repo, lead, worker, reviewer, auto, messages, contextStart, summary } = useChat(activeConversation)
  const names = useNames()
  const noProjects = useChat(state => !state.projects.length)
  const welcome = noProjects && !repo && !messages.length
  const folderTrigger = useRef<HTMLButtonElement>(null)
  const storageWarning = useStorageWarning()
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)
  const focusDraft = useRef(false)
  useImperativeHandle(ref, () => ({
    focus: () => input.current?.focus(),
    append(message: string) {
      const next = draft ? draft + '\n\n' + message : message
      if (next.length > 8000) return false
      setDraft(next)
      focusDraft.current = true
      return true
    },
  }), [draft])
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
  const { send, dispatch } = useDispatch(api, chatId)
  const start = useMutation({
    mutationKey: ['chat', chatId, 'run'],
    mutationFn: ({ card }: { card: Card; index: number }) =>
      api.start('', card.agent, card.task, repo, card.title, card.branch, card.reviewer ?? undefined),
    onError: (error, { card, index }) => {
      updateCard(chatId, index, card.id, { dispatchError: error.message })
    },
    onSuccess: ({ id }, { card, index }) => {
      updateCard(chatId, index, card.id, { runId: id, reviewer: card.reviewer, dispatchError: undefined })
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
  const reviewerUnavailable = !!reviewer && !available(reviewer)
  const cannotStart = starting || picking || !repo || reviewerUnavailable
  function sendBlockReason() {
    if (choosingFolder) return '폴더를 선택하고 있습니다.'
    if (sending) return names.lead + ' 답변을 기다리고 있습니다.'
    if (status.isPending || status.isFetching) return names.lead + ' 로그인을 확인하고 있습니다.'
    if (!available(lead)) return '구독으로 로그인한 ' + names.lead + ' AI를 선택하세요.'
    if (unanswered) return '이전 메시지를 다시 시도하거나 새 대화를 시작하세요.'
    return ''
  }
  const reason = sendBlockReason()
  const blocked = !!reason
  const askHelp = names.worker + '에게 맡기기 전에 확인해요'
  const autoHelp = '확인 없이 바로 맡겨요'
  const folderButton = (
    <Button
      variant={repo ? 'ghost' : 'default'}
      size="sm"
      className="min-w-0 max-w-48"
      title={repo || undefined}
      disabled={picking || (!!repo && !!messages.length)}
      ref={folderTrigger}
      onClick={event => messages.length ? folder.mutate() : addProject(event.currentTarget)}
    >
      <Folder />
      <span className="truncate">
        {repo ? (repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo) : '폴더 고르기 (선택)'}
      </span>
    </Button>
  )
  const settings = (error?: string) =>
    repo && error?.includes('테스트 명령을 먼저 정해 주세요.') ? (
      <ProjectTestButton key={repo} api={api} repo={repo} inline />
    ) : null
  useEffect(() => {
    if (visible && log.current) {
      log.current.scrollTop = !wasVisible.current && savedScroll.current !== null
        ? savedScroll.current : messages.length ? log.current.scrollHeight : 0
      savedScroll.current = log.current.scrollTop
    }
    wasVisible.current = visible
  }, [visible, messages.length, sending, contextStart, summary])
  useEffect(() => {
    if (!visible || fileOpen || blocked || document.querySelector('dialog[open]')) return
    if (!document.activeElement?.matches('[aria-label="대화 이름"]')) input.current?.focus()
  }, [visible, blocked, fileOpen])
  useEffect(() => {
    if (folder.isError || (folder.isSuccess && !folder.data)) folderTrigger.current?.focus()
  }, [folder.isError, folder.isSuccess, folder.data, folder.submittedAt])
  useEffect(() => {
    if (visible && focusDraft.current) {
      input.current?.focus()
      input.current?.setSelectionRange(draft.length, draft.length)
      focusDraft.current = false
    }
  }, [visible, draft])
  function submit() {
    if (blocked || !draft.trim() || conversation(chatId)?.messages !== messages) return
    const turns = [...messages, { role: 'user' as const, text: draft, cards: [] }]
    updateConversation(chatId, { messages: turns }, true)
    setDraft('')
    send.mutate(turns)
  }
  return (
    <section aria-label={names.lead + ' 대화'} className="flex flex-col h-full min-h-0">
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
            <div className="space-y-4 py-4 text-center">
              <h1>{welcome ? '무엇을 도와드릴까요?' : '어떤 작업을 맡기시겠어요?'}</h1>
              {welcome ? (
                <>
                  <div className="flex flex-wrap justify-center gap-3">
                    {roles.map(role => (
                      <div key={role} className="card p-3">
                        <strong className="break-all">{names[role]}</strong>
                        <p className="text-muted">{descriptions[role]}</p>
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button onClick={event => addProject(event.currentTarget)}>프로젝트 폴더 고르기</Button>
                    <Button variant="outline" onClick={() => input.current?.focus()}>그냥 대화하기</Button>
                  </div>
                </>
              ) : (
                <p className="text-muted">
                  {repo ? <><strong>{names.lead}</strong> — 폴더를 읽고 작업을 제안해요.</> : '폴더 없이도 질문할 수 있습니다.'}
                </p>
              )}
              {!draft && (
                <div className="flex flex-wrap justify-center gap-2">
                  {(repo ? projectExamples : chatExamples).map(([label, text]) => (
                    <Button key={label} size="sm" variant="outline" onClick={() => {
                      focusDraft.current = true
                      setDraft(text)
                    }}>{label}</Button>
                  ))}
                </div>
              )}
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
                  <p className="sr-only">{role === 'user' ? '사용자' : names.lead}</p>
                  <p className="whitespace-pre-wrap break-words">{messageBody(text, openWeb)}</p>
                  {kind === 'report' && source !== undefined && messages[source]?.cards.map(({ runId }) =>
                    runId && (!messages[index].reportRun || messages[index].reportRun === runId) &&
                    !messages.slice(index + 1).some(turn => turn.reportRun === runId) &&
                    <Decision key={runId} api={api} id={runId} view={view} />,
                  )}
                </div>
                {role === 'assistant' && (
                  <Attachments chatId={chatId} text={text} files={files} />
                )}
                {!auto && stage !== 'starting' && cards.some((card) => !card.runId) && (
                  <p className="text-sm">내용을 확인하고 시작해 주세요.</p>
                )}
                {(dispatchError || (stage === 'starting' && !starting)) && (
                  <div role="alert" className="flex flex-wrap items-center gap-2 text-failure">
                    {dispatchError ?? '접수 결과를 확인할 수 없습니다. 실행 목록을 먼저 확인하세요.'}
                    {settings(dispatchError)}
                    <Button size="sm" disabled={cannotStart || cards.some((c) => !c.runId && (!c.task.trim() || !available(c.agent)))}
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
                    모두 시작 (한 번에 2개씩)
                  </Button>
                )}
                {!!cards.length && (
                  <div className="divide-y rounded-xl border bg-panel">
                    {cards.map((card) => {
                      const selectedReviewer = card.runId ? card.reviewer : reviewer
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
                              label={names.worker + ' AI'}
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
                                start.mutate({ index, card: { ...card, reviewer } })
                              }}
                            >
                              {card.runId ? '시작됨' : locked ? '시작 중…' : '시작'}
                            </Button>}
                            {card.runId && (
                              <>
                                {renderStatus(card.runId, !!card.depends_on?.length)}
                                <code className="text-xs text-muted break-all">{card.runId}</code>
                                <Decision api={api} id={card.runId} view={view} inline reported={reported} />
                              </>
                            )}
                          </div>
                          <ReviewerLabel reviewer={selectedReviewer} />
                          {!locked && card.dispatchError && !dispatchError && (
                            <div role="alert" className="text-failure">
                              {card.dispatchError}
                              {settings(card.dispatchError)}
                              {card.dispatchError.includes('테스트 명령을 먼저 정해 주세요.') && (
                                <Button size="sm" disabled={cannotStart || !card.task.trim() || !available(card.agent)}
                                  onClick={() => start.mutate({ index, card: { ...card, reviewer } })}>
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
                {names.lead} 생각 중…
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
              <div role="group" aria-label="시작 방식" className="flex flex-wrap justify-end gap-1">
                {[false, true].map(value => (
                  <Button key={String(value)} size="sm" variant={auto === value ? 'default' : 'outline'}
                    aria-pressed={auto === value} disabled={sending}
                    title={value ? autoHelp : askHelp}
                    onClick={() => updateConversation(chatId, { auto: value })}>
                    {value ? '바로 시작' : '물어보고 시작'}
                  </Button>
                ))}
              </div>
              <AgentSettings api={api} disabled={sending}
                login={!status.isPending && (!available(lead) || !available(worker) || reviewerUnavailable)} />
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
            {/* 상태 문구가 사라질 때 버튼이 움직이지 않도록 도움말과 같은 줄에 표시합니다. */}
            <p className="w-full break-words">
              {reason ? <span role="status">{reason}</span> : auto ? autoHelp : askHelp}
            </p>
            {folderButton}
            {repo && <ProjectTestButton key={repo} api={api} repo={repo} />}
            {!repo && <span>폴더 없이 일반 대화 중, 작업을 맡기려면 폴더를 고르세요</span>}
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
