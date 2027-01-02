import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RelativeTime } from './RunInfo'
import { AgentIcon } from './AgentIcon'
import type { Api } from './api'

function localTime(value: string | null) {
  if (!value) return '확인 불가'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '확인 불가'
  const day = date.toDateString() === new Date().toDateString()
    ? '오늘'
    : date.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' })
  return day + ' ' + date.toLocaleTimeString('ko-KR', {
    hour: 'numeric', minute: '2-digit', hour12: true,
  })
}

export function remaining(used: number) {
  return Math.min(100, Math.max(0, 100 - used))
}
type Props = {
  api?: Api; online: boolean; port?: number; agent: 'claude' | 'codex'
  label: string; title: string; warning?: string; settings?: () => void
}
function UsagePanel({ api, port, agent, warning, label }: Props & { api: Api }) {
  const manual = useRef(false)
  const query = useQuery({
    queryKey: ['usage', port],
    queryFn: () => {
      const refresh = manual.current
      manual.current = false
      return api.usage(refresh)
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  const item = query.data?.agents?.find(row => row.agent === agent)
  return (
    <>
      <div className="flex items-center justify-between">
        <h2>{agent === 'claude' ? 'Claude' : 'Codex'}</h2>
        <span className="text-muted">{warning ?? (label.endsWith(' 구독') ? '구독 연결됨' : '연결 확인 중')}</span>
        <button
          className="rounded-lg border bg-panel px-2 py-1 enabled:hover:bg-raised disabled:text-muted"
          disabled={query.isFetching}
          onClick={() => {
            manual.current = true
            void query.refetch()
          }}
        >
          {query.isFetching ? '조회 중…' : '새로고침'}
        </button>
      </div>
      {query.error && <p role="alert" className="text-failure">{query.error.message}</p>}
      {query.data && <section className="mt-3 space-y-3 border-t pt-3">
        {!item?.ok || !item.windows.length ? <p>{item?.detail || '사용량 정보가 없습니다.'}</p> :
          item.windows.map(({ label, used_percent, resets_at }, index) => {
            const percent = remaining(used_percent)
            return <div key={label + index}>
              <div className="flex justify-between">
                <span>{label}</span>
                <span className={percent <= 20 ? 'text-waiting' : 'text-ink'}>{percent}% 남음</span>
              </div>
              <div role="progressbar" aria-label={agent + ' ' + label} aria-valuenow={percent}
                className="my-1 h-1.5 overflow-hidden rounded-full bg-line">
                <div className={'h-full rounded-full ' + (percent <= 20 ? 'bg-waiting' : 'bg-primary')}
                  style={{ width: percent + '%' }} />
              </div>
              <span className="text-muted">{resets_at ? localTime(resets_at) + '에 초기화' : '초기화 시각 확인 불가'}</span>
            </div>
          })}
        {item && <p className="text-muted">마지막 확인 <RelativeTime value={item.checked_at} /></p>}
      </section>}
    </>
  )
}

export function UsageButton(props: Props) {
  const { api, online, agent, label, warning } = props
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) {
        setOpen(false)
        trigger.current?.focus()
      }
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false)
        trigger.current?.focus()
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  return (
    <div ref={root} className="relative">
      <button
        ref={trigger}
        aria-label={label} title={props.title}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={'flex items-center gap-1 min-w-6 hover:underline ' + (!warning ? 'text-muted' : warning === '인증 방식 확인 필요' ? 'text-waiting' : 'text-failure')}
        onClick={() => setOpen(!open)}
      >
        <AgentIcon agent={agent} />{warning && <span>{warning}</span>}
      </button>
      {open && (
        <div role="dialog" aria-label="구독 사용량"
          className="absolute bottom-full left-0 z-50 mb-2 max-h-[80vh] w-[300px] max-w-[92vw] overflow-auto rounded-xl border border-muted bg-raised p-4 text-ink">
          {online && api ? <UsagePanel {...props} api={api} /> :
            <p>엔진에 연결되면 사용량을 확인할 수 있습니다.</p>}
          <button className="mt-3" onClick={() => { setOpen(false); props.settings?.() }}>AI 연결 설정</button>
        </div>
      )}
    </div>
  )
}
