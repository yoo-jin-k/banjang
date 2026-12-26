import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plug } from 'lucide-react'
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

function UsagePanel({ api, port }: { api: Api; port?: number }) {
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
  return (
    <>
      <div className="flex items-center justify-between">
        <h2>구독 사용량</h2>
        <button
          className="rounded-full border bg-panel px-2 py-1 enabled:hover:bg-raised disabled:text-muted"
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
      {query.data?.agents.map(({ agent, ok, detail, windows, checked_at }) => (
        <section key={agent} className="mt-3 space-y-2 border-t pt-3">
          <div className="flex justify-between">
            <strong>{agent === 'claude' ? 'Claude' : 'Codex'}</strong>
            <span className="text-muted">마지막 확인 {localTime(checked_at)}</span>
          </div>
          {!ok || !windows.length ? <p>{detail || '확인 불가'}</p> :
            windows.map(({ label, used_percent: used, resets_at }, index) => (
              <div key={label + index}>
                <div className="flex justify-between">
                  <span>{label}</span>
                  <span className={used >= 80 ? 'text-waiting' : 'text-ink'}>
                    {used}% 사용
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label={agent + ' ' + label}
                  aria-valuenow={used}
                  className="my-1 h-1.5 overflow-hidden rounded-full bg-line"
                >
                  <div className="h-full rounded-full bg-primary"
                    style={{ width: used + '%' }} />
                </div>
                <span className="text-muted">초기화: {localTime(resets_at)}</span>
              </div>
            ))}
        </section>
      ))}
    </>
  )
}

export function UsageButton({ api, online, port }: { api?: Api; online: boolean; port?: number }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const label = !api ? '엔진 끊김' : online ? '엔진 연결됨' : '엔진 재연결 중'
  useEffect(() => {
    if (!open) return
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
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
        aria-label={label + ', 구독 사용량'}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={'badge hover:bg-raised ' + (!api ? 'text-failure' : online ? 'text-success' : 'text-waiting')}
        onClick={() => setOpen(!open)}
      >
        <Plug size={13} />
        {label}
      </button>
      {open && (
        <div role="dialog" aria-label="구독 사용량"
          className="absolute bottom-full left-0 z-50 mb-2 max-h-[80vh] w-80 max-w-[92vw] overflow-auto rounded-xl border border-muted bg-panel p-4 text-ink">
          {online && api ? <UsagePanel api={api} port={port} /> :
            <p>엔진에 연결되면 사용량을 확인할 수 있습니다.</p>}
        </div>
      )}
    </div>
  )
}
