import { useNames } from './names'
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Api, AgentChoice, AuthMethod } from './api'
import { useUI } from './store'
import { Button } from './components/ui/button'

export const warnings: Record<Exclude<AuthMethod, 'subscription'>, string> = {
  unknown: '인증 방식 확인 필요',
  api_key: 'API 키 사용 중, 별도 과금 가능',
  not_logged_in: '로그인 필요, 실행 불가',
  not_installed: 'CLI 미설치, 실행 불가',
}
export function useAgentStatus(api?: Api) {
  const connection = useUI((s) => s.connection)
  return useQuery({
    queryKey: ['status', connection?.port],
    queryFn: api?.status,
    enabled: !!api,
  })
}

export function AgentDialog({
  api,
  path,
  initial,
  label,
  onClose,
}: {
  api: Api
  path: string
  initial?: AgentChoice
  label?: string
  onClose: (choice?: AgentChoice) => void
}) {
  const worker = useNames(state => state.worker)
  const modal = useRef<HTMLDialogElement>(null)
  const status = useAgentStatus(api)
  const kinds = ['claude', 'codex'] as const
  const method = (kind: AgentChoice['kind']) =>
    status.data?.agents.find((entry) => entry.agent === kind)?.method
  const [selected, select] = useState<AgentChoice['kind'] | undefined>(initial?.kind)
  const kind = selected ?? kinds.find((value) => method(value) === 'subscription')
  const [preset, setPreset] = useState(
    initial?.kind === 'claude' ? (initial.model ?? 'sonnet') : 'sonnet',
  )
  const [custom, setCustom] = useState(initial?.kind === 'codex' ? (initial.model ?? '') : '')
  const invalid =
    kind === 'codex' && custom !== '' && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(custom)
  const ready =
    kind && method(kind) === 'subscription' && !status.isError && !status.isFetching && !invalid

  useEffect(() => {
    modal.current?.showModal()
    modal.current?.querySelector<HTMLInputElement>('input:checked')?.focus()
  }, [])

  function close(choice?: AgentChoice) {
    modal.current?.close?.()
    onClose(choice)
  }

  return (
    <dialog
      ref={modal}
      aria-labelledby="agent-title"
      className="m-auto w-[26rem] max-w-[95vw] rounded-xl border bg-panel p-5 text-ink"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (!kind || !ready) return
          const model = kind === 'claude' ? preset : custom
          close(model ? { kind, model } : { kind })
        }}
      >
        <header>
          <h2 id="agent-title" className="font-semibold">
            {initial ? (label ?? worker + ' AI') + ' 선택' : '새 실행'}
          </h2>
          {path && (
            <p className="mt-1 truncate text-xs text-muted" title={path}>
              {path.split(/[\\/]/).filter(Boolean).at(-1) ?? path}
            </p>
          )}
        </header>
        <fieldset>
          <legend className="mb-2">{label}</legend>
          <div className="grid grid-cols-2 gap-2">
            {kinds.map((value) => {
              const auth = method(value)
              const name = value === 'claude' ? 'Claude' : 'Codex'
              return (
                <label
                  key={value}
                  className="rounded-xl border p-3 has-checked:border-primary has-checked:bg-raised has-disabled:text-muted"
                >
                  <input
                    type="radio"
                    name="agent"
                    className="mr-2 accent-primary"
                    aria-label={name}
                    aria-describedby={auth === 'subscription' ? undefined : value + '-reason'}
                    disabled={auth !== 'subscription' || status.isError}
                    checked={kind === value}
                    onChange={() => select(value)}
                  />
                  {name}
                  {auth !== 'subscription' && (
                    <span id={value + '-reason'} className="mt-1 block text-xs text-waiting">
                      {auth ? warnings[auth] : status.isPending ? '확인 중…' : '로그인 확인 불가'}
                    </span>
                  )}
                </label>
              )
            })}
          </div>
        </fieldset>
        {status.isError && (
          <Button type="button" variant="outline" onClick={() => status.refetch()}>
            로그인 상태 다시 확인
          </Button>
        )}
        {kind === 'claude' && (
          <label className="block">
            모델
            <select
              className="mt-2 h-8 w-full rounded-full border bg-panel px-2"
              value={preset}
              onChange={(event) => setPreset(event.target.value)}
            >
              <option value="sonnet">sonnet (기본)</option>
              <option value="opus">opus</option>
              <option value="haiku">haiku</option>
            </select>
          </label>
        )}
        {kind === 'codex' && (
          <div>
            <label htmlFor="model">모델 직접 입력 (선택)</label>
            <input
              id="model"
              className="mt-2 h-8 w-full rounded-full border bg-panel px-2"
              placeholder="기본 모델(설정 따름)"
              value={custom}
              aria-invalid={invalid}
              aria-describedby={invalid ? 'model-error' : undefined}
              onChange={(event) => setCustom(event.target.value)}
            />
            {invalid && (
              <p id="model-error" role="alert" className="mt-1 text-xs text-failure">
                영문자나 숫자로 시작하고 영문자, 숫자, 마침표, 밑줄, 콜론, 하이픈만 64자까지
                입력하세요.
              </p>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => close()}>
            취소
          </Button>
          <Button type="submit" disabled={!ready}>
            {initial ? '적용' : '시작하기'}
          </Button>
        </div>
      </form>
    </dialog>
  )
}
