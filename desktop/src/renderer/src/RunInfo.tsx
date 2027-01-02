import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useIsMutating, useMutation, useMutationState, useQueryClient } from '@tanstack/react-query'
import { Pause, RotateCw } from 'lucide-react'
import { Button } from './components/ui/button'
import { dependencies } from './api'
import type { AgentChoice, Api, Detail, Run } from './api'

export const labels = {
  created: '대기',
  implementing: '구현 중',
  testing: '테스트 중',
  reviewing: '검토 중',
  awaiting_approval: '승인 대기',
  merging: '병합 전 테스트 및 병합 중',
  succeeded: '완료',
  failed: '실패',
  usage_limited: '사용량 제한',
  rejected: '거절됨',
  running: '진행 중',
}
export const date = (value: string) =>
  new Date(value).toLocaleString('ko-KR', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
export function StopButton({ api, id, detail }: { api: Api; id: string; detail: Detail }) {
  const cache = useQueryClient()
  const resumed = detail.events.findLast(event =>
    event.type === 'run_resumed' || (event.type === 'state_changed' && event.payload.from === 'awaiting_approval'),
  )
  const mutationKey = ['stop', id, resumed?.seq ?? 0]
  const latest = useMutationState({
    filters: { mutationKey },
    select: mutation => mutation.state,
  }).at(-1)
  const pending = useIsMutating({ mutationKey: ['stop', id] }) > 0
  const stop = useMutation({
    mutationKey,
    mutationFn: () => api.action(id, 'stop'),
    onSettled: () => Promise.all([
      cache.invalidateQueries({ queryKey: ['detail', id] }),
      cache.invalidateQueries({ queryKey: ['runs'] }),
    ]),
  })
  if (detail.run.stopped || !['implementing', 'testing', 'reviewing'].includes(detail.state)) return null
  return <>
    <Button size="sm" variant="ghost" disabled={pending} aria-busy={pending} onClick={() => {
      if (!cache.isMutating({ mutationKey: ['stop', id] })) stop.mutate()
    }}>
      <Pause />
      {pending ? '멈추는 중…' : '작업 멈추기'}
    </Button>
    {!pending && latest?.error && <span className="w-full break-all text-failure text-xs" role="alert">
      {latest.error.message}
    </span>}
  </>
}

export function DiscardButton({ api, id, children }: { api: Api; id: string; children: ReactNode }) {
  const cache = useQueryClient()
  const trigger = useRef<HTMLButtonElement>(null)
  const modal = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const mutationKey = ['discard', id]
  const pending = useIsMutating({ mutationKey }) > 0
  const resuming = useIsMutating({ mutationKey: ['resume', id] }) > 0
  const discard = useMutation({
    mutationKey,
    mutationFn: () => api.action(id, 'discard'),
    onSettled: () => Promise.all([
      cache.invalidateQueries({ queryKey: ['detail'] }),
      cache.invalidateQueries({ queryKey: ['runs'] }),
      cache.invalidateQueries({ queryKey: ['diff', id] }),
    ]),
  })
  useEffect(() => {
    if (open) {
      modal.current?.showModal()
      modal.current?.querySelector('button')?.focus()
    }
  }, [open])
  function close() {
    modal.current?.close?.()
    setOpen(false)
    trigger.current?.focus()
  }
  return <>
    <Button ref={trigger} variant="outline" aria-haspopup="dialog" aria-busy={pending}
      disabled={pending || resuming} onClick={() => setOpen(true)}>
      {pending ? '버리는 중…' : '버리기'}
    </Button>
    {open && <dialog ref={modal} aria-label="작업 버리기"
      className="m-auto w-80 rounded-xl border bg-panel text-ink p-4"
      onCancel={close} onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault()
          close()
        }
      }}>
      <h2 className="font-semibold">작업 버리기</h2>
      <p className="mt-2 text-sm">지금까지 바꾼 내용이 모두 지워지고 되돌릴 수 없어요. 원본 폴더는 그대로예요.</p>
      {children}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" onClick={close}>취소</Button>
        <Button variant="destructive" disabled={pending || resuming} onClick={() => {
          close()
          if (!cache.isMutating({ mutationKey }) && !cache.isMutating({ mutationKey: ['resume', id] })) discard.mutate()
        }}>버리기</Button>
      </div>
    </dialog>}
    {discard.error && <span className="w-full break-all text-failure text-xs" role="alert">
      {discard.error.message}
    </span>}
  </>
}

export function ResumeButton({ api, id }: { api: Api; id: string }) {
  const cache = useQueryClient()
  const mutationKey = ['resume', id]
  const pending = useIsMutating({ mutationKey }) > 0
  const discarding = useIsMutating({ mutationKey: ['discard', id] }) > 0
  const resume = useMutation({
    mutationKey,
    mutationFn: () => api.action(id, 'resume'),
    onSettled: () => Promise.all([
      cache.invalidateQueries({ queryKey: ['detail', id] }),
      cache.invalidateQueries({ queryKey: ['runs'] }),
    ]),
  })
  return <>
    <Button variant="outline" disabled={pending || discarding} onClick={() => {
      if (!cache.isMutating({ mutationKey }) && !cache.isMutating({ mutationKey: ['discard', id] })) resume.mutate()
    }}>
      <RotateCw />
      이어서 하기
    </Button>
    {resume.error && <span className="w-full break-all text-failure text-xs" role="alert">
      {resume.error.message}
    </span>}
  </>
}

export function runBadgeProps(run: Run, detail?: Detail, ordered = false) {
  return {
    stopped: !run.finished_at && (detail?.run.stopped ?? run.stopped),
    ordered: ordered || !!dependencies(detail).length,
    state: run.finished_at ? run.status : detail?.state ?? run.status,
  }
}

export function Badge({ state, ordered, stopped }: {
  state: Run['status']; ordered?: boolean; stopped?: boolean
}) {
  if (stopped) return <span className="badge text-stopped">멈춤</span>
  if (state === 'created' && ordered) return <span className="badge text-waiting">선행 작업 대기</span>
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
export function useNow(ms: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}
export function ReviewerLabel({ reviewer }: { reviewer?: AgentChoice | null }) {
  if (!reviewer) return null
  return <span className="block text-xs text-muted break-all">
    검토: {reviewer.kind === 'codex' ? 'Codex' : 'Claude'} {reviewer.model ?? '기본 모델'}
  </span>
}

export function workflowAgent(events: Detail['events']) {
  const workflow = events.find((event) =>
    ['workflow_loaded', 'worktree_created'].includes(event.type),
  )?.payload.workflow as { agent?: AgentChoice } | undefined
  return workflow?.agent
}
export function RelativeTime({ value }: { value: string }) {
  const minutes = Math.floor((useNow(30000) - Date.parse(value)) / 60000)
  return (
    <time className="shrink-0 text-xs text-muted" title={date(value)}>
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
