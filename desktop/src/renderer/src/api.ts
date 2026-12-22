import type { Connection } from '../../shared'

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
export type AuthMethod = 'subscription' | 'unknown' | 'api_key' | 'not_logged_in' | 'not_installed'
type Status = {
  billing_mode: 'subscription' | 'api_key'
  agents: { agent: string; method: AuthMethod; detail: string }[]
}
export type Action = 'approve' | 'reject' | 'resume'
type Result = { id: string; state: State }

export function createApi({ port, token }: Connection) {
  async function request<T>(path: string, body?: object): Promise<T> {
    const response = await fetch('http://127.0.0.1:' + port + '/api' + path, {
      method: body ? 'POST' : 'GET',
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
    status: () => request<Status>('/status'),
    list: () => request<Run[]>('/runs'),
    detail: (id: string) => request<Detail>(route(id)),
    diff: (id: string) => request<{ diff: string }>(route(id) + '/diff'),
    start: (path: string) => request<Result>('/runs', { workflow_path: path }),
    action: (id: string, action: Action, reason?: string) =>
      request<Result>(route(id) + '/' + action, action === 'reject' ? { reason } : {}),
  }
}
export type Api = ReturnType<typeof createApi>

export function subscribe(
  connection: Connection,
  id: string | null,
  initial: number,
  onEvent: (id: string) => void,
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
      onEvent(message.run_id)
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
