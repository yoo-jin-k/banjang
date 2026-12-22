// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider, QueryClient } from '@tanstack/react-query'
import { afterEach, test, vi, expect } from 'vitest'
import { Workspace } from '../src/renderer/src/App'
import { createApi } from '../src/renderer/src/api'
import { useUI } from '../src/renderer/src/store'

vi.mock('../src/renderer/src/Changes', () => ({
  default: ({ diff }: { diff: string }) => <div>{diff}</div>,
}))
afterEach(() => {
  cleanup()
  useUI.setState({ selected: null })
})
const run = {
  id: 'abc',
  task: '예외 처리',
  repo: 'repo',
  status: 'running',
  created_at: '2026-12-10T12:00:00Z',
  finished_at: null,
}
function setup(
  reply: (path: string, init: RequestInit) => Promise<Response>,
  method = 'subscription',
) {
  // jsdom에는 모달을 여는 브라우저 동작이 없어 열린 상태만 대체합니다.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      if (path === '/api/status')
        return Promise.resolve(
          Response.json({
            billing_mode: 'subscription',
            agents: [
              { agent: 'claude', method, detail: '' },
              { agent: 'codex', method: 'subscription', detail: '' },
            ],
          }),
        )
      return reply(path, init)
    }),
  )
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={cache}>
      <Workspace api={createApi({ token: 'test', port: 1234 })} />
    </QueryClientProvider>,
  )
  return userEvent.setup()
}
test('목록 응답을 기다리는 동안 로딩 상태를 표시한다', () => {
  setup(() => new Promise(() => {}))
  expect(screen.getByText('불러오는 중…')).toBeInTheDocument()
})
test('목록 요청 실패 후 다시 시도하면 첫 실행을 안내한다', async () => {
  let tries = 0
  const user = setup(async () =>
    tries++
      ? Response.json([])
      : Response.json({ error: { message: '조회 실패' } }, { status: 409 }),
  )
  expect(await screen.findByRole('alert')).toHaveTextContent('조회 실패')
  await user.click(screen.getByText('다시 시도하기'))
  expect(await screen.findByText('첫 작업을 시작해 보세요')).toBeVisible()
})
test.each(['approve', 'reject'])('승인 대기 요청 %s 및 충돌 오류를 처리한다', async (action) => {
  const submit = vi.fn()
  let reply!: (res: Response) => void
  const user = setup(async (path, init) => {
    if (path.endsWith('/runs')) return Response.json([run])
    if (path.endsWith('/diff')) return Response.json({ diff: '변경 구간' })
    if (path.endsWith('/abc'))
      return Response.json({ run, state: 'awaiting_approval', attempt: 1, events: [] })
    submit(path, init.body)
    return new Promise((resolve) => {
      reply = resolve
    })
  })
  await user.click(await screen.findByRole('tab', { name: '변경' }))
  await screen.findByText('변경 구간')
  const approve = screen.getByRole('button', { name: '승인하고 병합하기' })
  const reject = screen.getByRole('button', { name: '거절' })
  if (action === 'reject') {
    await user.click(reject)
    const confirm = screen.getByRole('button', { name: '거절하기' })
    expect(confirm).toBeDisabled()
    await user.type(screen.getByLabelText('거절 사유'), ' 수정 필요 ')
    await user.click(confirm)
  } else await user.click(approve)
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      '/api/runs/abc/' + action,
      action === 'approve' ? '{}' : '{"reason":"수정 필요"}',
    ),
  )
  expect(approve).toBeDisabled()
  expect(reject).toBeDisabled()
  reply(Response.json({ error: { message: '이미 실행 중입니다.' } }, { status: 409 }))
  expect(await screen.findByRole('alert')).toHaveTextContent('이미 실행 중입니다. (409)')
})

test('선택한 순서표를 전송하고 미완료 실행을 재개한다', async () => {
  const chooseWorkflow = vi.fn().mockResolvedValue('/plans/test.yaml')
  Object.defineProperty(window, 'banjang', { configurable: true, value: { chooseWorkflow } })
  const sent = vi.fn()
  let started = false
  const user = setup(async (path, init) => {
    if (init.method === 'POST') {
      sent(path, init.body)
      started = true
      return Response.json({ id: 'abc', state: 'created' })
    }
    if (path.endsWith('/runs')) return Response.json(started ? [run] : [])
    return Response.json({ run, state: 'implementing', attempt: 1, events: [] })
  })
  await user.click(await screen.findByRole('button', { name: /선택하기/ }))
  expect(sent).toHaveBeenCalledWith('/api/runs', '{"workflow_path":"/plans/test.yaml"}')
  const resume = await screen.findByRole('button', { name: '이어서 실행하기' })
  resume.focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(sent).toHaveBeenCalledWith('/api/runs/abc/resume', '{}'))
})

test.each([
  ['subscription', '구독 사용량'],
  ['unknown', 'claude 인증 방식 확인 필요'],
  ['api_key', 'claude API 키 사용 중, 별도 과금 가능'],
  ['not_logged_in', 'claude 로그인 필요, 실행 불가'],
  ['not_installed', 'claude CLI 미설치, 실행 불가'],
])('인증 방식 %s를 상태 막대에 표시한다', async (method, message) => {
  setup(async () => Response.json([]), method)
  expect((await screen.findByText(message)).closest('footer')).toBeInTheDocument()
  if (method !== 'subscription') expect(screen.queryByText('구독 사용량')).toBeNull()
})

function waitingRun() {
  return setup(async (path) => {
    if (path.endsWith('/runs')) return Response.json([run])
    if (path.endsWith('/diff')) return Response.json({ diff: '변경 구간' })
    return Response.json({
      run,
      state: 'awaiting_approval',
      attempt: 1,
      events: [
        { seq: 1, type: 'step_finished', created_at: run.created_at, payload: { cost_usd: 0.15 } },
      ],
    })
  })
}
test('탭을 전환하고 기록의 환산값과 변경 구간을 확인한다', async () => {
  const user = waitingRun()
  expect(await screen.findByRole('tab', { name: '진행' })).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByRole('tab', { name: '기록' }))
  expect(screen.getByRole('log')).toHaveTextContent('환산값 $0.15 (실제 청구액 아님)')
  await user.keyboard('{ArrowRight}')
  expect(await screen.findByText('변경 구간')).toBeVisible()
  await user.click(screen.getByRole('tab', { name: '진행' }))
  expect(screen.getByRole('list', { name: '실행 단계' })).toBeVisible()
})
test('목록을 접고 펼쳐도 선택한 실행을 유지한다', async () => {
  const user = waitingRun()
  await screen.findByRole('heading', { name: run.task })
  await user.click(screen.getByRole('button', { name: '접기 실행 목록' }))
  expect(screen.queryByRole('button', { name: '열기 ' + run.task })).toBeNull()
  await user.click(screen.getByRole('button', { name: '펼치기 실행 목록' }))
  expect(screen.getByRole('button', { name: '열기 ' + run.task })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
})
test('거절 사유 입력에 포커스를 두고 순환하며 Esc로 원래 버튼에 복귀한다', async () => {
  const user = waitingRun()
  const trigger = await screen.findByRole('button', { name: '거절' })
  await user.click(trigger)
  const input = screen.getByLabelText('거절 사유')
  expect(input).toHaveFocus()
  await user.tab({ shift: true })
  expect(screen.getByRole('button', { name: '취소' })).toHaveFocus()
  await user.tab()
  expect(input).toHaveFocus()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(trigger).toHaveFocus()
})
