import { useEffect, useState } from 'react'
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query'
import { RotateCw } from 'lucide-react'
import { Button } from './components/ui/button'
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
export function ResumeButton({ api, id }: { api: Api; id: string }) {
  const cache = useQueryClient()
  const mutationKey = ['resume', id]
  const pending = useIsMutating({ mutationKey }) > 0
  const resume = useMutation({
    mutationKey,
    mutationFn: () => api.action(id, 'resume'),
    onSettled: () => Promise.all([
      cache.invalidateQueries({ queryKey: ['detail', id] }),
      cache.invalidateQueries({ queryKey: ['runs'] }),
    ]),
  })
  return <>
    <Button variant="outline" disabled={pending} onClick={() => {
      if (!cache.isMutating({ mutationKey })) resume.mutate()
    }}>
      <RotateCw />
      이어서 하기
    </Button>
    {resume.error && <span className="w-full break-all text-failure text-xs" role="alert">
      {resume.error.message}
    </span>}
  </>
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
