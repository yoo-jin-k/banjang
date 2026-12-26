import { useNames } from './names'
import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAgentStatus, warnings } from './AgentDialog'
import type { AgentChoice, Api } from './api'
import type { ProjectAgents } from './chatStore'
import { Button } from './components/ui/button'

type Props = {
  api: Api
  repo: string
  name: string
  onChange: (repo: string) => void
  onClose: () => void
  onAdd: (agents: ProjectAgents) => void
}

const field = 'my-1 h-8 w-full rounded-full border bg-panel px-2'
const hint = 'text-xs text-muted'
const presets = [
  ['sonnet', 'Claude sonnet (기본)'],
  ['opus', 'Claude opus'],
  ['haiku', 'Claude haiku'],
  ['codex', 'Codex 기본 모델'],
]

function agent(value: string): AgentChoice {
  return value === 'codex' ? { kind: 'codex' } : { kind: 'claude', model: value }
}

export function ProjectDialog({ api, repo, name, onChange, onClose, onAdd }: Props) {
  const names = useNames()
  const [expanded, setExpanded] = useState(false)
  const modal = useRef<HTMLDialogElement>(null)
  const submitting = useRef(false)
  const cache = useQueryClient()
  const status = useAgentStatus(api)
  const method = (kind: AgentChoice['kind']) =>
    status.data?.agents.find(entry => entry.agent === kind)?.method
  const initial = method('claude') !== 'subscription' && method('codex') === 'subscription'
    ? 'codex' : 'sonnet'
  const [choices, setChoices] = useState<Partial<Record<keyof ProjectAgents, string>>>({})
  const lead = choices.lead ?? initial
  const worker = choices.worker ?? initial

  const session = useId()
  const options = { retry: false, gcTime: 0, refetchOnWindowFocus: false }
  const files = useQuery({
    ...options,
    queryKey: ['project-add', session, repo, 'files'],
    queryFn: () => api.workspace('files', repo, ''),
  })
  const tests = useQuery({
    ...options,
    queryKey: ['project-add', session, repo, 'tests'],
    queryFn: () => api.projectTests(repo),
  })
  const chatOnly = tests.error?.message.includes('Git 저장소 폴더를 골라 주세요.')
  const data = tests.data
  const suggestion = data?.configured ? null : data?.suggestion
  const [commandInput, setCommand] = useState<string>()
  const [setupInput, setSetup] = useState<string>()
  const command = commandInput ?? data?.command ?? suggestion?.command ?? ''
  const setup = setupInput ?? data?.setup ?? suggestion?.setup ?? ''
  const missing = !!setup.trim() && !command.trim()
  const change = useMutation({
    mutationFn: () => window.banjang.chooseFolder(),
    onSuccess: path => {
      if (!path || path === repo) return
      modal.current?.close?.()
      onChange(path)
    },
  })
  const save = useMutation({
    mutationFn: async (agents: ProjectAgents) => {
      if (!chatOnly && command.trim()) {
        const saved = await api.saveProjectTests(repo, { command: command.trim(), setup: setup.trim() || null })
        const queryKey = ['project-tests', repo]
        await cache.cancelQueries({ queryKey })
        cache.setQueryData(queryKey, saved)
      }
      return agents
    },
    onError: () => { submitting.current = false },
    onSuccess: agents => {
      modal.current?.close?.()
      onAdd(agents)
    },
  })
  const busy = change.isPending || save.isPending
  const blocked = busy || tests.isPending || tests.isFetching || missing
  useEffect(() => {
    modal.current?.showModal()
    modal.current?.querySelector('button')?.focus()
  }, [])

  const loginIssue = !status.isPending && (status.isError ||
    [lead, worker].some(value => method(agent(value).kind) !== 'subscription'))
  useEffect(() => {
    if (loginIssue || missing || save.error) setExpanded(true)
  }, [loginIssue, missing, save.error])
  useEffect(() => {
    const dialog = modal.current
    if (dialog && document.activeElement === dialog.querySelector('button'))
      dialog.querySelector<HTMLInputElement>('#project-command')?.focus()
  }, [data, tests.isFetching])

  function cancel() {
    if (busy || submitting.current) return
    modal.current?.close?.()
    onClose()
  }

  return (
    <dialog ref={modal} aria-labelledby="project-title"
      className="m-auto w-[28rem] max-w-[95vw] max-h-[90vh] overflow-y-auto rounded-xl border bg-panel p-5 text-ink"
      onCancel={event => { event.preventDefault(); cancel() }}>
      <form className="space-y-4 text-sm" onSubmit={event => {
        event.preventDefault()
        if (blocked || submitting.current) return
        submitting.current = true
        save.mutate({ lead: agent(lead), worker: agent(worker) })
      }}>
        <h2 id="project-title" className="font-semibold">프로젝트 추가</h2>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 break-all">
            <strong>{name}</strong>
            <p className={hint}>{repo}</p>
          </div>
          <Button type="button" variant="outline" disabled={busy} onClick={() => change.mutate()}>
            바꾸기
          </Button>
        </div>
        {change.error && <p role="alert" className="text-failure">{change.error.message}</p>}
        {chatOnly && (
          <p>Git 저장소가 아니라 대화만 할 수 있습니다. 작업을 맡기려면 Git 저장소 폴더가 필요합니다.</p>
        )}
        {!chatOnly && (tests.isPending || tests.isFetching ? (
          <p role="status">테스트 설정 확인 중…</p>
        ) : tests.error ? (
          <div>
            <p role="alert" className="text-failure">{tests.error.message}</p>
            <p className={hint}>테스트 설정을 변경하지 않고 추가할 수 있습니다.</p>
            <Button type="button" variant="outline" disabled={busy} onClick={() => void tests.refetch()}>
              다시 시도
            </Button>
          </div>
        ) : (
          <>
            {suggestion && <p>저장소에서 찾은 제안입니다. 저장하기 전에는 실행하지 않습니다.</p>}
            <div>
              <label htmlFor="project-command">테스트 명령 (선택)</label>
              <input id="project-command" aria-describedby="command-help" className={field}
                disabled={busy} value={command} onChange={event => setCommand(event.target.value)} />
              <p id="command-help" className={hint}>
                일이 끝나면 이 명령으로 제대로 됐는지 확인해요. 잘 모르면 그대로 두세요. npm test처럼 셸 연산자 없이 한 줄로 입력하세요. 종료 코드가 0이면 통과합니다.{' '}
                {data?.configured ? '비워 두면 저장된 설정을 유지합니다.' : '비워 두면 첫 작업을 맡길 때 다시 묻습니다.'}
              </p>
            </div>
          </>
        ))}
        {!expanded && suggestion?.setup && setup.trim() && (
          <p className="break-all text-xs text-muted">준비 명령도 함께 저장됩니다. <code>{setup}</code></p>
        )}
        <Button type="button" variant="outline" aria-expanded={expanded} aria-controls="project-details"
          onClick={() => setExpanded(!expanded)}>자세히</Button>
        <div id="project-details" hidden={!expanded} className="space-y-3">
          {!chatOnly && (
            <div>
              기준 브랜치 <strong className="break-all">{files.isPending ? '확인 중…' : files.data?.branch || '확인할 수 없음'}</strong>
              <p className={hint}>지금 열린 브랜치에서 작업을 시작하고, 승인하면 이 브랜치로 합칩니다.</p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            {(['lead', 'worker'] as const).map(role => {
              const value = role === 'lead' ? lead : worker
              const auth = method(agent(value).kind)
              return (
                <div key={role}>
                  <label htmlFor={'project-' + role}>{names[role] + ' AI'}</label>
                  <select id={'project-' + role} className={field} value={value} disabled={busy}
                    onChange={event => setChoices({ ...choices, [role]: event.target.value })}>
                    {presets.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                  {auth !== 'subscription' && (
                    <p className="text-xs text-waiting">
                      {auth ? warnings[auth] : status.isPending ? '확인 중…' : '로그인 확인 불가'}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
          {data && !tests.isFetching && !tests.error && (
            <div>
              <label htmlFor="project-setup">준비 명령 (선택)</label>
              <input id="project-setup" aria-describedby="project-setup-help" className={field}
                disabled={busy} value={setup} onChange={event => setSetup(event.target.value)} />
              <p id="project-setup-help" className={hint}>이 앱이 깨끗한 작업 트리에서 구현 전과 매 테스트 전에 실행합니다.</p>
              {missing && <p role="alert" className="text-failure">준비 명령을 사용하려면 테스트 명령도 입력해 주세요.</p>}
            </div>
          )}
        </div>
        {save.error && <p role="alert" className="text-failure">{save.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={cancel}>취소</Button>
          <Button type="submit" disabled={blocked}>{save.isPending ? '저장 중…' : '추가'}</Button>
        </div>
      </form>
    </dialog>
  )
}
