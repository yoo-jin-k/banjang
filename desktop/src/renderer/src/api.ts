import type { Connection, ProposedTask, Usage } from '../../shared'

export type Change = {
  path: string
  old_path: string | null
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted'
  additions: number | null
  deletions: number | null
}
type TextResult = { branch: string; content: string | null; reason: 'too_large' | 'binary' | 'invalid_utf8' | null }
type Resources = {
  files: { branch: string; files: string[]; truncated: boolean }
  changes: { branch: string; changes: Change[]; truncated: boolean }
  file: TextResult
  diff: TextResult
}

export type State =
  | 'created'
  | 'implementing'
  | 'testing'
  | 'reviewing'
  | 'awaiting_approval'
  | 'merging'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'usage_limited'
export type Run = {
  id: string
  task: string
  repo: string
  stopped?: boolean
  status: State | 'running'
  created_at: string
  finished_at: string | null
}
export type RunEvent = {
  seq: number
  type: string
  payload: Record<string, unknown>
  created_at: string
}
export type Detail = { run: Run; state: State; attempt: number; events: RunEvent[] }
export type Dependency = { id: string; run_id: string }
export function dependencies(detail?: Detail): Dependency[] {
  const value = detail?.events.find((e) => e.type === 'dependencies_set')?.payload.depends_on
  return Array.isArray(value)
    ? value.filter((item) => typeof item?.id === 'string' && typeof item.run_id === 'string')
    : []
}
export type AuthMethod = 'subscription' | 'unknown' | 'api_key' | 'not_logged_in' | 'not_installed'
export type AgentChoice = { kind: 'claude' | 'codex'; model?: string }
export type ChatMessage = { role: 'user' | 'assistant'; text: string }
type Instructions = { instructions?: import('./library').Instruction[] }
export type ChatRequest = Instructions & { templates?: {name:string;when:string;body:string}[]; skills?: {name:string;when:string}[]; chat_id: string; repo?: string; lead: AgentChoice; messages: ChatMessage[] }
export type ChatFile = { path: string; size: number }
export type ContextUsage = { used: number | null; window: number | null; source: 'reported' | 'estimated' }
export type ChatReply = { context: ContextUsage; workspace: string; files: ChatFile[]; warning?: string | null; reply: string; interview?: import('./interview').Interview | null; tasks: (ProposedTask & {skills?:string[]})[] }
export type PlanRequest = {
  workflow_path?: string
  repo?: string
  tasks: (ProposedTask & Instructions & { agent: AgentChoice; reviewer?: AgentChoice })[]
}
export type TestCommands = { command: string | null; setup: string | null }
export type ProjectTests = TestCommands & {
  repo: string
  configured: boolean
  suggestion: TestCommands | null
}
export type PlanStarted = { runs: { id: string; run_id: string }[] }
export type Login = {
  agent: AgentChoice['kind']
  state: 'idle' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled'
  message: string
}
type Status = {
  billing_mode: 'subscription' | 'api_key'
  agents: { agent: string; method: AuthMethod; detail: string; path?: string | null }[]
}
export type Action = 'approve' | 'reject' | 'resume' | 'stop' | 'discard'
type Result = { id: string; state: State }

export function createApi({ port, token }: Connection) {
  async function request<T>(path: string, body?: object | null): Promise<T> {
    const response = await fetch('http://127.0.0.1:' + port + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }).catch(() => {
      throw new Error('엔진에 연결하지 못했습니다.')
    })
    const value = await response.json()
    if (!response.ok)
      throw new Error(
        (value.error?.message ?? '요청에 실패했습니다.') + ' (' + response.status + ')',
      )
    return value as T
  }
  const route = (id: string) => '/runs/' + encodeURIComponent(id)
  return {
    workspace: <K extends keyof Resources>(kind: K, repo: string, id: string, path?: string) => {
      const params = new URLSearchParams(id ? { run_id: id } : { repo })
      if (path !== undefined) params.set('path', path)
      return request<Resources[K]>('/workspace/' + kind + '?' + params)
    },
    projectTests: (repo: string) =>
      request<ProjectTests>('/project-tests?repo=' + encodeURIComponent(repo)),
    saveProjectTests: (repo: string, commands: TestCommands) =>
      request<ProjectTests>('/project-tests', { repo, ...commands }),
    usage: (refresh = false) => request<Usage>(refresh ? '/usage?refresh=1' : '/usage'),
    login: (agent: Login['agent'], action?: 'start' | 'cancel') =>
      request<Login>('/agents/' + agent + '/login' + (action === 'cancel' ? '/cancel' : ''), action ? {} : undefined),
    status: () => request<Status>('/status'),
    list: () => request<Run[]>('/runs'),
    detail: (id: string) => request<Detail>(route(id)),
    revise: (id: string, feedback: string) =>
      request<Result>(route(id) + '/revise', { feedback }),
    diff: (id: string) => request<{ diff: string }>(route(id) + '/diff'),
    compact: ({ chat_id, repo, lead, messages }: ChatRequest) =>
      request<{ summary: string; context: ContextUsage }>('/chat/compact', { chat_id, repo, lead, messages }),
    chat: (body: ChatRequest) => request<ChatReply>('/chat', body),
    startPlan: (body: PlanRequest) => request<PlanStarted>('/plans', body),
    start: (path: string, agent?: AgentChoice, task?: string, repo?: string, title?: string | null, branch?: string | null, reviewer?: AgentChoice, extra?: Instructions) =>
      request<Result>('/runs', { workflow_path: path || undefined, agent, task, repo, title, branch, reviewer, ...(!path && extra) }),
    action: (id: string, action: Action, reason?: string) =>
      request<Result>(route(id) + '/' + action, action === 'reject' ? { reason } : action === 'discard' ? null : {}),
  }
}
export type Api = ReturnType<typeof createApi>

export function subscribe(
  connection: Connection,
  id: string | null,
  initial: number,
  onEvent: (id: string, event: RunEvent) => void,
  onStatus: (online: boolean) => void,
) {
  let last = initial,
    closed = false,
    timeout: ReturnType<typeof setTimeout>,
    socket: WebSocket
  function open() {
    socket = new WebSocket('ws://127.0.0.1:' + connection.port + '/ws')
    socket.onopen = () => {
      if (closed) return
      socket.send(JSON.stringify({ type: 'auth', token: connection.token }))
      socket.send(
        JSON.stringify({ type: 'subscribe', run_id: id, ...(id ? { after_seq: last } : {}) }),
      )
      onStatus(true)
    }
    socket.onmessage = (e) => {
      const message = JSON.parse(e.data)
      if (
        closed ||
        message.type !== 'event' ||
        (id && (message.run_id !== id || message.event.seq <= last))
      )
        return
      last = message.event.seq
      onEvent(message.run_id, message.event)
    }
    socket.onclose = () => {
      if (closed) return
      onStatus(false)
      timeout = setTimeout(open, 1500)
    }
  }
  open()
  return () => {
    closed = true
    clearTimeout(timeout)
    socket.close()
  }
}
