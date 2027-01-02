import { chooseContextSettings, useContextSettings } from './contextSettings'
import { chooseNotifications, useNotifications } from './notifications'
import { defaults, descriptions as roleHelp, roles, saveNames, useNames } from './names'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAgentStatus } from './AgentDialog'
import { Button } from './components/ui/button'
import { chooseTheme, useTheme } from './theme'
import { useUI } from './store'
import type { Api, Login } from './api'
import { useChat } from './chatStore'
import { ProjectTestButton } from './ProjectTestButton'

const tabs = ['화면', '프로젝트', 'AI 연결'] as const
export type Tab = typeof tabs[number]
const descriptions = {
  subscription: ['연결됨', '구독 계정으로 사용 중입니다.', 'text-success'],
  not_logged_in: ['로그인 필요', '구독 계정으로 로그인해 주세요.', 'text-waiting'],
  not_installed: ['설치 필요', '설치한 뒤 다시 확인해 주세요.', 'text-failure'],
  api_key: ['API 키 사용 중', '별도 요금이 나올 수 있어 이 앱에서는 실행하지 않습니다.', 'text-failure'],
  unknown: ['확인 필요', '로그인 상태를 다시 확인해 주세요.', 'text-waiting'],
}

function useLogin(api: Api, agent: Login['agent'], visible: boolean) {
  const cache = useQueryClient()
  const port = useUI((state) => state.connection?.port)
  const queryKey = ['login', port, agent]
  const login = useQuery<Login>({
    queryKey,
    enabled: (query) => visible || query.state.data?.state === 'running',
    queryFn: () => api.login(agent),
    refetchInterval: (query) => query.state.data?.state === 'running' ? 1000 : false,
  })
  const result = login.data
  useEffect(() => {
    if (result && result.state !== 'idle' && result.state !== 'running') {
      void cache.invalidateQueries({ queryKey: ['status'] })
    }
  }, [result, cache])
  return { login, queryKey, agent }
}

function AgentCard({ api, progress }: { api: Api; progress: ReturnType<typeof useLogin> }) {
  const { login, queryKey, agent } = progress
  const cache = useQueryClient()
  const status = useAgentStatus(api)
  const info = status.data?.agents.find((item) => item.agent === agent)
  const method = info?.method ?? 'unknown'
  const [label, description, color] = descriptions[method]
  const result = login.data
  const running = result?.state === 'running'
  const failed = result?.state === 'failed' || result?.state === 'timed_out'
  const action = useMutation({
    mutationFn: (operation: 'start' | 'cancel') => api.login(agent, operation),
    onSuccess: async (data) => {
      await cache.cancelQueries({ queryKey })
      cache.setQueryData(queryKey, data)
    },
    onError: () => {
      void login.refetch()
      void status.refetch()
    },
  })
  const name = agent === 'claude' ? 'Claude' : 'Codex'
  const command = agent === 'claude' ? 'claude auth login' : 'codex login'
  return (
    <section aria-label={name} className="card p-4 space-y-2">
      <div className="flex flex-wrap gap-2 items-center">
        <h2>{name}</h2>
        {status.isPending ? '확인 중…' : status.isError ?
          <span className="text-failure">조회 실패</span> :
          <strong className={color}>{label}</strong>}
        <Button variant="outline" size="sm" className="ml-auto"
          disabled={status.isFetching || action.isPending}
          onClick={() => {
            action.reset()
            void status.refetch()
            void login.refetch()
          }}>다시 확인</Button>
      </div>
      {status.isError ? <p role="alert">연결 상태를 읽지 못했습니다. 다시 확인해 주세요.</p> :
        status.isSuccess && <p>{description}</p>}
      {info?.path && <p className="text-xs text-muted break-all">{info.path}</p>}
      <div aria-live="polite">
        {action.isPending ? '처리 중…' : running ?
          <p className="text-running">{result.message}</p> :
          method !== 'subscription' && failed ?
            <div className="space-y-1">
              <p className="text-failure">{result.message}</p>
              <p>아래 명령을 복사해 터미널에서 실행해 보세요.</p>
              <code tabIndex={0} className="select-all rounded bg-raised p-1"
                onFocus={(event) => window.getSelection()?.selectAllChildren(event.currentTarget)}>
                {command}
              </code>
            </div> : result?.state === 'cancelled' && result.message}
        {(action.isError || login.isError) &&
          <p role="alert">로그인 요청을 확인하지 못했습니다. 다시 확인해 주세요.</p>}
      </div>
      {running ?
        <Button variant="outline" disabled={action.isPending} onClick={() => action.mutate('cancel')}>
          취소
        </Button> :
        status.isSuccess && method === 'not_logged_in' &&
          <Button disabled={action.isPending || login.isPending} onClick={() => action.mutate('start')}>
            로그인하기
          </Button>}
    </section>
  )
}

function RoleNames() {
  const names = useNames()
  const [error, setError] = useState(false)
  return (
    <section className="card space-y-3 p-4">
      <h2>부르는 이름</h2>
      {roles.map(role => (
        <div key={role}>
          <label htmlFor={'name-' + role}>{defaults[role]} 이름</label>
          <input key={names[role]} id={'name-' + role} defaultValue={names[role]}
            aria-describedby={'help-' + role} className="my-1 h-8 w-full rounded-lg border bg-panel px-3"
            onBlur={event => {
              const input = event.currentTarget
              setError(!saveNames({ ...names, [role]: input.value }))
              input.value = useNames.getState()[role]
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
                event.currentTarget.blur()
            }} />
          <p id={'help-' + role} className="text-xs text-muted">{roleHelp[role]}</p>
        </div>
      ))}
      {error && <p role="alert">두 이름을 다르게 정해 주세요.</p>}
      <Button variant="outline" onClick={() => { saveNames(defaults); setError(false) }}>
        기본 이름으로 되돌리기
      </Button>
    </section>
  )
}

function TaskNotifications() {
  const enabled = useNotifications()
  return (
    <section className="card p-4">
      <label className="inline-flex gap-2 cursor-pointer">
        <input type="checkbox" checked={enabled} aria-describedby="notification-help"
          onChange={event => chooseNotifications(event.target.checked)} />
        알림
      </label>
      <p id="notification-help" className="mt-1 text-xs text-muted">
        다른 창을 보고 있을 때 답변과 확인할 작업, 끝난 작업을 알려 드려요.
      </p>
    </section>
  )
}

function ProjectSettings({ api }: { api: Api }) {
  const projects = useChat(state => state.projects)
  return (
    <>
      <h2 className="font-semibold">테스트 명령</h2>
      <p className="text-sm text-muted">
        AI가 일을 끝낼 때마다 이 명령을 실행해, 원래 되던 기능이 망가지지 않았는지 확인해요. 테스트가 없는 프로젝트는 테스트 없이 진행을 고르면 돼요.
      </p>
      {!projects.length && <p className="card p-4 text-muted">등록된 프로젝트가 없습니다.</p>}
      {projects.map(repo => (
        <section key={repo} aria-label={repo} className="card min-w-0 space-y-2 break-all p-4">
          <h3 className="font-medium">{repo.split(/[\\/]/).filter(Boolean).at(-1) ?? repo}</h3>
          <p className="text-xs text-muted">{repo}</p>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <ProjectTestButton api={api} repo={repo} />
          </div>
        </section>
      ))}
    </>
  )
}

function ContextSettings() {
  const { auto, percent } = useContextSettings()
  return (
    <section aria-label="대화 자동 압축" className="card p-4 space-y-3">
      <h2 className="font-semibold">대화 자동 압축</h2>
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={auto}
          onChange={event => chooseContextSettings({ auto: event.target.checked })} />
        자동으로 압축하기
      </label>
      <div className="flex items-center gap-3">
        <label htmlFor="context-percent">압축 기준</label>
        <input id="context-percent" type="range" min={0} max={95} step={5}
          className="min-w-0 flex-1 cursor-pointer" value={percent} aria-valuetext={percent + '%'}
          onChange={event => chooseContextSettings({ percent: event.target.valueAsNumber })} />
        <span className="tabular-nums">{percent}%</span>
      </div>
      <p className="text-xs text-muted">0%로 하면 대화가 길어질 때마다 압축해요. 낮을수록 자주 요약해서 사용량이 더 들 수 있어요.</p>
      <p className="text-sm">{auto
        ? '대화가 정한 만큼 차면 다음 말을 보낼 때 앞 대화를 요약한 뒤 답해요. 요약할 때 AI 사용량이 조금 들어요.'
        : '대화가 정한 만큼 차면 입력창 아래 글자가 노란색으로 바뀌어요.'}</p>
      <p className="text-xs text-muted">기준이 0%보다 높으면 AI가 최대 용량을 알려 줄 때만 자동으로 압축해요.</p>
    </section>
  )
}

export function Settings({ api, tab, select }: { api: Api; tab: Tab | null; select: (tab: Tab) => void }) {
  const theme = useTheme()
  const menu = useRef<HTMLDivElement>(null)
  const claude = useLogin(api, 'claude', tab === 'AI 연결')
  const codex = useLogin(api, 'codex', tab === 'AI 연결')
  if (!tab) return null
  return (
    <>
      <div ref={menu} role="tablist" aria-label="설정" className="border-b px-4 py-2">
        {tabs.map((name, index) => (
          <button key={name} role="tab" className="tab" id={'settings-' + index}
            aria-controls="settings-body" aria-selected={tab === name} tabIndex={tab === name ? 0 : -1}
            onClick={() => select(name)}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
              event.preventDefault()
              const offset = event.key === 'ArrowRight' ? 1 : -1
              const next = (index + offset + tabs.length) % tabs.length
              select(tabs[next])
              menu.current?.querySelectorAll('button')[next].focus()
            }}>{name}</button>
        ))}
      </div>
      <div role="tabpanel" id="settings-body" aria-labelledby={'settings-' + tabs.indexOf(tab)}
        className="overflow-auto flex-1 bg-baseplate p-4">
        <div className="mx-auto max-w-xl space-y-3">
          {tab === '화면' ?
            <>
              <fieldset className="card p-4">
                <legend className="sr-only">화면 모드</legend>
                {(['light', 'dark'] as const).map((value) => (
                  <label key={value} className="inline-flex gap-2 mr-5 cursor-pointer">
                    <input type="radio" name="theme" checked={theme === value}
                      onChange={() => chooseTheme(value)} />
                    {value === 'light' ? '라이트' : '다크'}
                  </label>
                ))}
              </fieldset>
              <TaskNotifications />
              <RoleNames />
            </> : tab === '프로젝트' ? <ProjectSettings api={api} /> :
            <>
              <AgentCard progress={claude} api={api} />
              <AgentCard progress={codex} api={api} />
              <ContextSettings />
            </>}
        </div>
      </div>
    </>
  )
}
