// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, within, fireEvent, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider, QueryClient } from '@tanstack/react-query'
import { afterEach, test, vi, expect } from 'vitest'
import { defaults, readNames, saveNames, useNames } from '../src/renderer/src/names'
import { chooseNotifications } from '../src/renderer/src/notifications'
import { restoreTheme } from '../src/renderer/src/theme'
import { checkResults } from '../src/renderer/src/Checks'
import { describeRun, MergeAlert } from '../src/renderer/src/Chat'
import { Workspace } from '../src/renderer/src/App'
import { changeInterval } from '../src/renderer/src/WorkspaceFiles'
import { createApi } from '../src/renderer/src/api'
import { activeConversation, deleteConversation, newConversation, removeProject, updateConversation, useChat } from '../src/renderer/src/chatStore'
import { useUI } from '../src/renderer/src/store'

vi.mock('../src/renderer/src/Changes', () => ({
  FileReader: ({ content }: { content: string }) => <pre>{content}</pre>,
  default: ({ diff }: { diff: string }) => <div>{diff}</div>,
}))

test('변경이 100개를 넘거나 목록이 잘리면 자동 조회 간격을 늘립니다', () => {
  expect(changeInterval(100, false)).toBe(3000)
  expect(changeInterval(101, false)).toBe(15000)
  expect(changeInterval(1, true)).toBe(15000)
})

function chatArea() {
  return within(screen.getByRole('region', { name: '반장 대화' }))
}

async function openPanel(user: ReturnType<typeof userEvent.setup>) {
  const open = screen.queryByRole('button', { name: '작업 패널 열기' })
  if (open) await user.click(open)
  return within(screen.getByRole('complementary', { name: '작업' }))
}

function currentChat() {
  return activeConversation(useChat.getState())
}

afterEach(() => {
  cleanup()
  useNames.setState(defaults)
  localStorage.removeItem('banjang-names')
  useChat.setState(useChat.getInitialState(), true)
  useChat.persist.clearStorage()
  localStorage.removeItem('banjang-chat')
  useUI.setState({ selected: null, online: false })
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
  method: string | (() => string) = 'subscription',
  chat = false,
  projectTests?: (url: URL, init: RequestInit) => Promise<Response>,
  pendingStatus?: Promise<Response>,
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
      if (path === '/api/project-tests') {
        if (projectTests) return projectTests(new URL(url), init)
        return Promise.resolve(Response.json({
          repo: new URL(url).searchParams.get('repo'), configured: false,
          command: null, setup: null, suggestion: null,
        }))
      }
      if (path === '/api/status')
        return pendingStatus ?? Promise.resolve(
          Response.json({
            billing_mode: 'subscription',
            agents: [
              { agent: 'claude', method: typeof method === 'function' ? method() : method, detail: '' },
              { agent: 'codex', method: 'subscription', detail: '구독 계정', path: '/bin/codex' },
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
  if (!chat) fireEvent.click(screen.getByRole('button', { name: '실행' }))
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
const mergeEvents = [
  { seq: 1, type: 'worktree_created', payload: { path: '/tmp/work' } },
  { seq: 2, type: 'state_changed', payload: { from: 'merging', to: 'awaiting_approval', reason: '병합 충돌: a' } },
  { seq: 3, type: 'step_finished', payload: { summary: '기록' } },
]

test('병합 실패 후 변경을 다시 읽고 재승인 중과 성공 후에는 알림을 숨긴다', async () => {
  let attempts = 0
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const user = setup(async (path) => {
    if (path.endsWith('/runs')) return Response.json([run])
    if (path.endsWith('/diff')) return Response.json({ diff: '변경 ' + attempts })
    if (path.endsWith('/approve')) {
      attempts++
      if (attempts === 2) await pending
    }
    return Response.json({
      run: attempts === 2 ? { ...run, finished_at: run.created_at } : run,
      state: attempts === 2 ? 'succeeded' : 'awaiting_approval',
      attempt: 1, events: attempts === 1 ? mergeEvents : [],
    })
  })
  await user.click(await screen.findByRole('tab', { name: '변경' }))
  await screen.findByText('변경 0')
  const approve = screen.getByRole('button', { name: '승인하고 병합하기' })
  await user.click(approve)
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('병합하지 못했습니다. 작업 결과는 보존했습니다.')
  expect(alert).toHaveTextContent('병합 충돌: a')
  expect(alert).toHaveTextContent('/tmp/work')
  await screen.findByText('변경 1')
  await user.click(approve)
  expect(approve).toBeDisabled()
  expect(screen.getByText('병합 전 테스트 및 병합 중…')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  finish()
  await waitFor(() => expect(approve).not.toBeInTheDocument())
  expect(screen.queryByRole('alert')).toBeNull()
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
    return Response.json({ run: { ...run, stopped: true }, state: 'implementing', attempt: 1, events: [] })
  })
  await user.click(await screen.findByRole('button', { name: /선택하기/ }))
  expect(await screen.findByRole('dialog', { name: '새 실행' })).toBeVisible()
  expect(sent).not.toHaveBeenCalled()
  const models = screen.getByRole('combobox')
  expect(models).toHaveValue('sonnet')
  await user.selectOptions(models, 'opus')
  await user.click(screen.getByRole('button', { name: '시작하기' }))
  await waitFor(() =>
    expect(sent).toHaveBeenCalledWith(
      '/api/runs',
      JSON.stringify({
        workflow_path: '/plans/test.yaml',
        agent: { kind: 'claude', model: 'opus' },
      }),
    ),
  )
  const resume = await screen.findByRole('button', { name: '이어서 하기' })
  expect(screen.getByRole('button', { name: '버리기' })).toBeEnabled()
  expect(screen.getByRole('main').querySelector('header .badge')).toHaveTextContent('멈춤')
  const steps = screen.getByRole('list', { name: '실행 단계' })
  expect(steps.querySelector('[data-phase=active]')).toBeNull()
  expect(steps.querySelector('[data-phase=stopped]')).toHaveTextContent('구현')
  resume.focus()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(sent).toHaveBeenCalledWith('/api/runs/abc/resume', '{}'))
})

test.each([
  ['subscription', 'claude 구독'],
  ['unknown', 'claude 인증 방식 확인 필요'],
  ['api_key', 'claude API 키 사용 중, 별도 과금 가능'],
  ['not_logged_in', 'claude 로그인 필요, 실행 불가'],
  ['not_installed', 'claude CLI 미설치, 실행 불가'],
])('인증 방식 %s를 상태 막대에 표시한다', async (method, message) => {
  setup(async () => Response.json([]), method)
  const claude = await screen.findByRole('button', { name: message })
  expect(claude.closest('footer')).toBeInTheDocument()
  expect(claude).toHaveAttribute('title', message)
  const codex = screen.getByRole('button', { name: 'codex 구독' })
  expect(codex).toHaveAttribute('title', 'codex 구독\n구독 계정\n/bin/codex')
  expect(codex.textContent).toBe('')
  for (const button of [claude, codex]) {
    expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  }
  if (method === 'subscription') {
    expect(claude.textContent).toBe('')
  } else {
    const warning = message.slice('claude '.length)
    expect(claude.textContent).toBe(warning)
    expect(within(claude).getByText(warning)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'claude 구독' })).toBeNull()
  }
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
  await openPanel(user)
  await user.click(screen.getByRole('button', { name: '작업 패널 닫기' }))
  expect(screen.queryByRole('button', { name: run.task + ' 실행 보기' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '작업 패널 열기' }))
  expect(screen.getByRole('button', { name: run.task + ' 실행 보기' })).toHaveAttribute(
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

async function openChoice(method = 'subscription') {
  Object.defineProperty(window, 'banjang', {
    configurable: true,
    value: { chooseWorkflow: async () => '/test.yaml' },
  })
  const sent = vi.fn()
  const user = setup(async (path, init) => {
    if (init.method === 'POST') {
      sent(JSON.parse(String(init.body)))
      return Response.json({ id: run.id, state: 'created' })
    }
    if (path.endsWith('/runs')) return Response.json([run])
    return Response.json({
      run,
      state: 'implementing',
      attempt: 1,
      events: [
        {
          seq: 1,
          type: 'workflow_loaded',
          created_at: run.created_at,
          payload: { workflow: { agent: { kind: 'codex', model: null } } },
        },
      ],
    })
  }, method)
  await screen.findByText('codex, 기본 모델')
  const trigger = (await openPanel(user)).getByRole('button', { name: '시작하기 새 실행' })
  await user.click(trigger)
  await screen.findByRole('dialog', { name: '새 실행' })
  return { user, sent, trigger }
}

test('일꾼을 전환하고 직접 입력을 검사한 뒤 취소하면 실행하지 않는다', async () => {
  const { user, sent, trigger } = await openChoice()
  expect(screen.getByRole('option', { name: 'haiku' })).toBeInTheDocument()
  await user.click(screen.getByRole('radio', { name: 'Codex' }))
  expect(screen.queryByRole('combobox')).toBeNull()
  await user.type(screen.getByRole('textbox'), '-x')
  expect(screen.getByRole('alert')).toHaveTextContent('64자')
  expect(screen.getByRole('button', { name: '시작하기' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: '취소' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(trigger).toHaveFocus()
  expect(sent).not.toHaveBeenCalled()
})

test.each(['', 'sample-1.2:test'])('로그인된 일꾼과 모델 %s을 전송한다', async (model) => {
  const { user, sent } = await openChoice('not_logged_in')
  expect(screen.getByRole('radio', { name: 'Claude' })).toBeDisabled()
  expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked()
  const input = screen.getByPlaceholderText('기본 모델(설정 따름)')
  if (model) await user.type(input, model)
  const submit = screen.getByRole('button', { name: '시작하기' })
  await waitFor(() => expect(submit).toBeEnabled())
  await user.click(submit)
  await waitFor(() =>
    expect(sent).toHaveBeenCalledWith({
      workflow_path: '/test.yaml',
      agent: model ? { kind: 'codex', model } : { kind: 'codex' },
    }),
  )
})

function openChat(
  reply: (path: string, init: RequestInit) => Promise<Response>,
  projectTests?: (url: URL, init: RequestInit) => Promise<Response>,
  pendingStatus?: Promise<Response>,
) {
  Object.defineProperty(window, 'banjang', {
    configurable: true,
    value: {
      chooseFolder: async () => '/work/sample',
      notify: vi.fn().mockResolvedValue(undefined),
    },
  })
  return setup(
    async (path, init) => {
      if (init.method === 'POST') return reply(path, init)
      if (path.endsWith('/runs')) return Response.json([run])
      return Response.json({ run, state: 'implementing', attempt: 1, events: [] })
    },
    'subscription',
    true,
    projectTests,
    pendingStatus,
  )
}

async function confirmProject(user: ReturnType<typeof userEvent.setup>) {
  const dialog = within(await screen.findByRole('dialog', { name: '프로젝트 추가' }))
  const add = dialog.getByRole('button', { name: '추가' })
  await waitFor(() => expect(add).toBeEnabled())
  await user.click(add)
}

test('일반 대화에서 폴더를 고르면 다음 요청부터 기존 대화와 폴더를 함께 보낸다', async () => {
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    sent(path, JSON.parse(String(init.body)))
    return Response.json({ reply: '답변입니다', tasks: [] })
  })
  const input = screen.getByLabelText('메시지')
  expect(input).toBeEnabled()
  expect(screen.getByText('폴더 없이 일반 대화 중, 작업을 맡기려면 폴더를 고르세요')).toBeVisible()
  await user.type(input, '질문')
  const send = screen.getByRole('button', { name: '전송' })
  await waitFor(() => expect(send).toBeEnabled())
  await user.click(send)
  await screen.findByText('답변입니다')
  expect(sent.mock.calls[0][1]).not.toHaveProperty('repo')
  expect(window.banjang.notify).toHaveBeenCalledOnce()
  expect(window.banjang.notify).toHaveBeenCalledWith({
    chat_id: currentChat().id, title: '답변이 왔어요', body: '질문',
  })
  await user.click(screen.getByRole('button', { name: '폴더 고르기 (선택)' }))
  await chatArea().findByTitle('/work/sample')
  await user.type(input, '계획{Enter}')
  await waitFor(() => expect(sent).toHaveBeenNthCalledWith(2, '/api/chat', {
    chat_id: currentChat().id,
    repo: '/work/sample',
    lead: { kind: 'claude', model: 'sonnet' },
    messages: [
      { role: 'user', text: '질문' },
      { role: 'assistant', text: '답변입니다' },
      { role: 'user', text: '계획' },
    ],
  }))
})

test('폴더만으로 대화하고 편집한 카드를 실행한 뒤 상세로 이동한다', async () => {
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    sent(path, JSON.parse(String(init.body)))
    return path.endsWith('/chat')
      ? Response.json({ reply: '제안입니다', tasks: [{ id: 'fix', title: '목록 수정', branch: 'fix/list_view', task: '원본' }] })
      : Response.json({ id: run.id, state: 'created' })
  })
  const input = screen.getByLabelText('메시지')
  expect(input).toBeEnabled()
  expect(screen.getByText('물어보고 시작')).toHaveAttribute('aria-pressed', 'true')
  await user.type(input, '계획')
  expect(input).toHaveValue('계획')
  const send = screen.getByRole('button', { name: '전송' })
  await waitFor(() => expect(send).toBeEnabled())
  expect(sent).not.toHaveBeenCalled()
  await user.click(screen.getAllByRole('button', { name: '폴더 고르기 (선택)' })[0])
  await confirmProject(user)
  await chatArea().findByTitle('/work/sample')
  expect(screen.queryByRole('button', { name: /순서표 (고르기|바꾸기)/ })).toBeNull()
  await waitFor(() => expect(send).toBeEnabled())
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  expect(input).toHaveValue('계획')
  expect(sent).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '물어보고 시작' }))
  await user.type(input, '{Enter}')
  expect(await screen.findByText('제안입니다')).toBeVisible()
  expect(window.banjang.notify).toHaveBeenCalledOnce()
  expect(window.banjang.notify).toHaveBeenCalledWith({
    chat_id: currentChat().id, title: '맡길 작업을 확인해 주세요', body: '계획',
  })
  expect(screen.getByText('내용을 확인하고 시작해 주세요.')).toBeVisible()
  const agent = { kind: 'claude', model: 'sonnet' }
  expect(sent).toHaveBeenCalledWith('/api/chat', {
    chat_id: currentChat().id,
    repo: '/work/sample',
    lead: agent,
    messages: [{ role: 'user', text: '계획' }],
  })
  expect(screen.queryByText(allLabel)).toBeNull()
  expect(chatArea().getByTitle('/work/sample')).toBeDisabled()
  expect(screen.getByText('테스트 명령 정하기')).toBeVisible()
  expect(sent).toHaveBeenCalledTimes(1)
  expect(within(screen.getByRole('article')).getByText('시작')).toBeEnabled()
  expect(screen.queryByRole('button', { name: /순서표 (고르기|바꾸기)/ })).toBeNull()
  const instruction = screen.getByLabelText('fix 지시문')
  await user.clear(instruction)
  await user.type(instruction, '수정본')
  await user.click(within(screen.getByRole('article')).getByRole('button', { name: '시작' }))
  expect(await screen.findByText('시작됨')).toBeDisabled()
  expect(sent).toHaveBeenCalledWith('/api/runs', {
    repo: '/work/sample',
    agent,
    task: '수정본',
    title: '목록 수정',
    branch: 'fix/list_view',
  })
  await user.click(screen.getByText('보기'))
  expect(await screen.findByRole('heading', { name: run.task })).toBeVisible()
  expect(useUI.getState().selected).toBe(run.id)
})

test('대화 오류 후 같은 메시지를 다시 보내고 새 대화에서도 이전 대화를 다시 연다', async () => {
  const sent = vi.fn()
  const user = openChat(async (_, init) => {
    sent(init.body)
    return sent.mock.calls.length === 1
      ? Response.json({ error: { message: '응답 실패' } }, { status: 409 })
      : Response.json({ reply: '성공', tasks: [] })
  })
  await user.click(screen.getAllByRole('button', { name: '폴더 고르기 (선택)' })[0])
  await confirmProject(user)
  await chatArea().findByTitle('/work/sample')
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('응답 실패')
  expect(window.banjang.notify).toHaveBeenCalledOnce()
  expect(window.banjang.notify).toHaveBeenCalledWith({
    chat_id: currentChat().id, title: '답변을 받지 못했어요', body: '요청 / 다시 시도를 눌러 주세요.',
  })
  await user.click(screen.getByText('다시 시도'))
  expect(await screen.findByText('성공')).toBeVisible()
  expect(sent.mock.calls[0]).toEqual(sent.mock.calls[1])
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  expect(screen.queryByText('성공')).toBeNull()
  expect(currentChat().messages).toEqual([])
  expect(currentChat().repo).toBe('/work/sample')
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  expect(useChat.getState().conversations).toHaveLength(2)
  const previous = screen.getByRole('button', { name: '열기 대화 요청' })
  await user.click(previous)
  expect(previous).toHaveAttribute('aria-current', 'true')
  expect(screen.getByText('성공')).toBeVisible()
  await user.type(screen.getByLabelText('메시지'), '후속 질문')
  await waitFor(() => expect(screen.getByRole('button', { name: '전송' })).toBeEnabled())
  await user.click(screen.getByRole('button', { name: '전송' }))
  await waitFor(() => expect(currentChat().messages).toHaveLength(4))
  expect(JSON.parse(String(sent.mock.calls[2][0])).messages).toEqual([
    { role: 'user', text: '요청' },
    { role: 'assistant', text: '성공' },
    { role: 'user', text: '후속 질문' },
  ])
})

test('저장한 설정과 실행 카드를 복원하고 손상된 값은 무시한다', async () => {
  const agent = { kind: 'codex' } as const
  const saved = {
    repo: '/work/sample',
    path: '/test.yaml',
    lead: agent,
    messages: [
      { role: 'user' as const, text: '질문', cards: [] },
      {
        role: 'assistant' as const,
        text: '대답',
        files: [{ path: 'docs/note.md', size: 7 }],
        cards: [{ id: 'fix', task: '변경', agent, runId: 'abc' }],
      },
    ],
  }
  updateConversation(currentChat().id, saved)
  const original = currentChat()
  const raw = localStorage.getItem('banjang-chats')!
  useChat.setState(useChat.getInitialState(), true)
  localStorage.setItem('banjang-chats', raw)
  await useChat.persist.rehydrate()
  expect(currentChat()).toEqual(original)
  expect(currentChat()).toMatchObject(saved)
  useChat.persist.clearStorage()
  const legacy = { ...saved, repo: undefined }
  localStorage.setItem('banjang-chat', JSON.stringify({ state: legacy }))
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject({ ...saved, repo: '', title: '질문', auto: true })
  expect(localStorage.getItem('banjang-chat')).toBeNull()
  expect(localStorage.getItem('banjang-chats')).toBeTruthy()
  updateConversation(currentChat().id, { ...saved, path: '' })
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject({ ...saved, path: '' })

  const corrupt = { ...original, id: 'broken', messages: [null] }
  localStorage.setItem('banjang-chats', JSON.stringify({
    state: { conversations: [corrupt, original], activeId: corrupt.id },
  }))
  await useChat.persist.rehydrate()
  expect(useChat.getState()).toEqual({ projects: [original.repo], projectAgents: {}, conversations: [original], activeId: original.id })
  useChat.persist.clearStorage()
  localStorage.setItem('banjang-chat', JSON.stringify({ state: corrupt }))
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject({ messages: [], repo: '' })
  updateConversation(currentChat().id, saved)
  localStorage.setItem('banjang-chats', '{')
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject({ messages: [], repo: '' })
})

test('카드 실행이 실패하면 오류를 표시하고 다시 실행할 수 있다', async () => {
  let attempts = 0
  const user = openChat(async (path) => {
    if (path === '/api/chat')
      return Response.json({ reply: '제안', tasks: [{ id: 'one', task: '작업' }] })
    return attempts++ === 0
      ? Response.json({ error: { message: '실행 실패' } }, { status: 409 })
      : Response.json({ id: 'abc', state: 'created' })
  })
  await user.click(screen.getAllByRole('button', { name: '폴더 고르기 (선택)' })[0])
  await confirmProject(user)
  await chatArea().findByTitle('/work/sample')
  await user.click(screen.getByRole('button', { name: '물어보고 시작' }))
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  const card = within(await screen.findByRole('article'))
  await waitFor(() => expect(card.getByText('시작')).toBeEnabled())
  await user.click(card.getByText('시작'))
  expect(await card.findByRole('alert')).toHaveTextContent('실행 실패')
  await user.click(card.getByText('시작'))
  expect(await card.findByText('시작됨')).toBeDisabled()
})

const allLabel = '모두 시작 (한 번에 2개씩)'

function seedCards() {
  const agent = { kind: 'claude' as const, model: 'sonnet' }
  updateConversation(currentChat().id, {
    repo: '/work/sample',
    path: '/test.yaml',
    messages: [
      { role: 'user', text: '요청', cards: [] },
      {
        role: 'assistant',
        text: '제안',
        cards: [
          { id: 'one', task: '첫 작업', agent, runId: 'old' },
          { id: 'two', task: '둘째', agent },
          { id: 'three', task: '셋째', agent },
        ],
      },
    ],
  })
}

test('멈춘 카드를 키보드로 재개하고 응답 전 진행 표시를 복원한다', async () => {
  seedCards()
  const sent = vi.fn()
  let stopped = true
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const user = setup(async (path, init) => {
    if (path === '/api/runs/old/resume') {
      sent(init.method, init.body)
      return pending
    }
    const old = { ...run, id: 'old', repo: '/work/sample', stopped }
    if (path === '/api/runs') return Response.json([old])
    const events = stopped ? [] : [{ seq: 1, type: 'run_resumed', payload: {}, created_at: run.created_at }]
    return Response.json({ run: old, state: 'implementing', attempt: 1, events })
  }, 'subscription', true)
  const card = within(await screen.findByRole('article', { name: 'one' }))
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  const panel = await openPanel(user)
  expect(await panel.findByText('멈춤')).toBeVisible()
  expect(list.getByText('멈춤')).toBeVisible()
  expect(list.queryByText('진행 중')).toBeNull()
  expect(card.getByText('멈춤')).toBeVisible()
  expect(card.queryByText('작업 중…')).toBeNull()
  expect(card.getByText('작업이 멈췄어요. 이어서 하면 멈춘 단계부터 다시 시작해요.')).toBeVisible()
  const resume = card.getByRole('button', { name: '이어서 하기' })
  resume.focus()
  await user.keyboard('{Enter}{Enter}')
  await waitFor(() => expect(resume).toBeDisabled())
  expect(card.getByRole('button', { name: '버리기' })).toBeDisabled()
  expect(sent).toHaveBeenCalledTimes(1)
  expect(sent).toHaveBeenCalledWith('POST', '{}')
  stopped = false
  await card.findByText('작업 중…', {}, { timeout: 3500 })
  expect(card.queryByText('이어서 하기')).toBeNull()
  expect(card.queryByText('버리기')).toBeNull()
  expect(panel.getByText('구현 중')).toBeVisible()
  expect(list.getByText('진행 중')).toBeVisible()
  await user.click(card.getByRole('button', { name: '보기' }))
  expect(await screen.findByRole('list', { name: '실행 단계' })).toBeVisible()
  expect(screen.queryByRole('button', { name: '이어서 하기' })).toBeNull()
  finish(Response.json({ id: 'old', state: 'implementing' }))
})

test('병합 재개 응답과 새 이벤트가 없어도 상세 조회로 카드의 멈춤 표시를 지운다', async () => {
  seedCards()
  const old = { ...run, id: 'old', repo: '/work/sample', stopped: true }
  let stopped = true
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const user = setup(async path => {
    if (path === '/api/runs/old/resume') {
      stopped = false
      return pending
    }
    if (path === '/api/runs') return Response.json([old])
    return Response.json({ run: { ...old, stopped }, state: 'merging', attempt: 1, events: [] })
  }, 'subscription', true)
  const card = within(await screen.findByRole('article', { name: 'one' }))
  const resume = await card.findByRole('button', { name: '이어서 하기' })
  expect(card.getByText('멈춤')).toBeVisible()
  expect(card.queryByText('버리기')).toBeNull()
  await user.click(resume)
  await waitFor(() => expect(resume).toBeDisabled())
  expect(await card.findByText('병합 전 테스트 및 병합 중…', {}, { timeout: 3500 })).toBeVisible()
  expect(card.queryByText('멈춤')).toBeNull()
  expect(card.queryByRole('button', { name: '이어서 하기' })).toBeNull()
  finish(Response.json({ id: 'old', state: 'merging' }))
})

test('대화에서 재개가 거부되면 오류를 표시하고 다시 요청할 수 있다', async () => {
  vi.stubGlobal('innerWidth', 820)
  try {
    seedCards()
    const old = { ...run, id: 'old', repo: '/work/sample', stopped: true }
    const sent = vi.fn()
    const user = setup(async path => {
      if (path.endsWith('/resume')) {
        sent(path)
        return Response.json({ error: { message: '이미 실행 중입니다.' } }, { status: 409 })
      }
      if (path === '/api/runs') return Response.json([old])
      return Response.json({ run: old, state: 'testing', attempt: 1, events: [] })
    }, 'subscription', true)
    const card = within(await screen.findByRole('article', { name: 'one' }))
    const resume = await card.findByRole('button', { name: '이어서 하기' })
    await user.click(resume)
    expect(await card.findByRole('alert')).toHaveTextContent('이미 실행 중입니다. (409)')
    await waitFor(() => expect(resume).toBeEnabled())
    expect(sent).toHaveBeenCalledTimes(1)
    await user.click(resume)
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2))
  } finally {
    vi.unstubAllGlobals()
  }
})

test('미실행 카드의 편집 내용만 보내고 접수 중 중복 실행을 막는다', async () => {
  seedCards()
  const sent = vi.fn()
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const user = setup(
    async (path, init) => {
      if (path === '/api/plans') {
        sent(JSON.parse(String(init.body)))
        return pending
      }
      if (path === '/api/runs')
        return Response.json([
          run,
          { ...run, id: 'end', status: 'failed', finished_at: run.created_at },
        ])
      return Response.json({ run, state: 'awaiting_approval', attempt: 1, events: [] })
    },
    'subscription',
    true,
  )
  const two = within(screen.getByRole('article', { name: 'two' }))
  const three = within(screen.getByRole('article', { name: 'three' }))
  const all = screen.getByRole('button', { name: allLabel })
  await waitFor(() => expect(all).toBeEnabled())
  expect(two.getByRole('heading', { name: 'two' })).toBeVisible()
  const input = two.getByLabelText('two 지시문')
  await user.clear(input)
  expect(all).toBeDisabled()
  await user.type(input, '수정본')
  await user.click(two.getByRole('button', { name: /일꾼 AI/ }))
  await user.click(screen.getByRole('radio', { name: 'Codex' }))
  const apply = screen.getByRole('button', { name: '적용' })
  await waitFor(() => expect(apply).toBeEnabled())
  await user.click(apply)
  await user.click(all)
  await waitFor(() => expect(all).toBeDisabled())
  expect(input).toBeDisabled()
  expect(three.getByText('시작 중…')).toBeDisabled()
  expect(sent).toHaveBeenCalledWith({
    repo: '/work/sample',
    tasks: [
      { id: 'two', task: '수정본', agent: { kind: 'codex' } },
      { id: 'three', task: '셋째', agent: { kind: 'claude', model: 'sonnet' } },
    ],
  })
  finish(
    Response.json({
      runs: [
        { id: 'three', run_id: 'end' },
        { id: 'two', run_id: run.id },
      ],
    }),
  )
  expect(await two.findByText('시작됨')).toBeDisabled()
  expect(await two.findByText('승인 대기')).toHaveClass('text-waiting')
  expect(three.getByText('실패')).toHaveClass('text-failure')
  expect(screen.getByText('old')).toBeVisible()
  expect(screen.queryByText(allLabel)).toBeNull()
})

test('모두 실행이 실패해도 지시문과 기존 실행을 유지하고 다시 실행할 수 있다', async () => {
  seedCards()
  const user = openChat(async () =>
    Response.json({ error: { message: '구독 확인 실패' } }, { status: 409 }),
  )
  const all = screen.getByText(allLabel)
  await waitFor(() => expect(all).toBeEnabled())
  await user.click(all)
  expect(await screen.findByRole('alert')).toHaveTextContent('구독 확인 실패')
  expect(screen.getByLabelText('two 지시문')).toHaveValue('둘째')
  expect(screen.getByText('시작됨')).toBeDisabled()
  expect(screen.getByText('old')).toBeVisible()
  expect(all).toBeEnabled()
  const card = within(screen.getByRole('article', { name: 'three' }))
  expect(card.getByText('시작')).toBeEnabled()
})

test('화면 선택 아이콘으로 실행과 대화를 오간다', async () => {
  const user = openChat(async () => Response.json({}))
  const rail = within(screen.getByRole('navigation', { name: '화면 선택' }))
  const chat = rail.getByRole('button', { name: '대화' })
  const runs = rail.getByRole('button', { name: '실행' })
  expect(chat).toHaveAttribute('aria-pressed', 'true')
  await user.click(runs)
  expect(runs).toHaveAttribute('aria-pressed', 'true')
  expect(await screen.findByRole('heading', { name: run.task })).toBeVisible()
  await user.click(chat)
  expect(screen.getByLabelText('메시지')).toBeVisible()
})

test('작업 문장으로 실행 목록만 필터링하고 검색을 지우면 복원한다', async () => {
  const user = setup(
    async path => path.endsWith('/runs') ? Response.json([run, { ...run, id: 'other', task: '문서 작성' }])
      : Response.json({ run, state: 'implementing', attempt: 1, events: [] }),
    'subscription',
    true,
  )
  await openPanel(user)
  const search = screen.getByRole('searchbox', { name: '실행 검색' })
  const first = await screen.findByRole('button', { name: '예외 처리 실행 보기' })
  await user.type(search, '문서')
  expect(first).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '예외 처리 실행 보기' })).toBeNull()
  expect(screen.getByRole('button', { name: '문서 작성 실행 보기' })).toBeVisible()
  await user.clear(search)
  expect(screen.getByRole('button', { name: '예외 처리 실행 보기' })).toBeVisible()
})

test('넓은 창의 작업 패널은 기본으로 열리고 닫았다 다시 열 수 있다', async () => {
  vi.stubGlobal('innerWidth', 1280)
  try {
    const user = setup(async () => Response.json([]), 'subscription', true)
    const empty = '아직 실행한 작업이 없습니다.'
    expect(await screen.findByText(empty)).toBeVisible()
    await user.click(screen.getByRole('button', { name: '작업 패널 닫기' }))
    expect(screen.queryByText(empty)).toBeNull()
    await user.click(screen.getByRole('button', { name: '작업 패널 열기' }))
    expect(screen.getByText(empty)).toBeVisible()
    vi.stubGlobal('innerWidth', 1024)
    fireEvent(window, new Event('resize'))
    expect(screen.queryByText(empty)).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('작업 패널에는 맡긴 카드만 표시하고 클릭하면 해당 실행을 연다', async () => {
  seedCards()
  const other = { ...run, id: 'old', task: '첫 작업' }
  const user = setup(
    async (path) =>
      path.endsWith('/runs')
        ? Response.json([run, other])
        : Response.json({
            run: path.endsWith('/old') ? other : run,
            state: 'implementing',
            attempt: 1,
            events: [],
          }),
    'subscription',
    true,
  )
  const open = screen.queryByRole('button', { name: '작업 패널 열기' })
  if (open) await user.click(open)
  const panel = within(screen.getByRole('complementary', { name: '작업' }))
  expect(panel.getByRole('tab', { name: '이 대화' })).toHaveAttribute('aria-selected', 'true')
  expect(await panel.findAllByRole('button', { name: /실행 보기$/ })).toHaveLength(1)
  await user.click(panel.getByRole('button', { name: '첫 작업 실행 보기' }))
  expect(await screen.findByRole('heading', { name: other.task })).toBeVisible()
})

test('입력창의 AI 설정에서 반장 선택 창을 연다', async () => {
  const user = openChat(async () => Response.json({}))
  await user.click(screen.getByRole('button', { name: /^AI 설정/ }))
  await user.click(screen.getByRole('button', { name: /반장 AI/ }))
  expect(await screen.findByRole('dialog', { name: '반장 AI 선택' })).toBeVisible()
})

test('순서표 경로가 저장된 대화에서도 테스트 명령을 표시하고 폴더만으로 카드를 시작한다', async () => {
  seedCards()
  await useChat.persist.rehydrate()
  expect(currentChat().path).toBe('/test.yaml')
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    sent(path, JSON.parse(String(init.body)))
    return Response.json({ id: run.id, state: 'created' })
  })
  expect(await screen.findByRole('button', { name: '테스트 명령 정하기' })).toBeVisible()
  expect(screen.queryByRole('button', { name: /순서표 (고르기|바꾸기)/ })).toBeNull()
  const card = within(screen.getByRole('article', { name: 'two' }))
  const start = card.getByRole('button', { name: '시작' })
  await waitFor(() => expect(start).toBeEnabled())
  await user.click(start)
  await waitFor(() => expect(sent).toHaveBeenCalledWith('/api/runs', expect.objectContaining({
    repo: '/work/sample', task: '둘째',
  })))
  expect(sent.mock.calls[0][1]).not.toHaveProperty('workflow_path')
})

test('폴더 선택을 취소하면 기존 폴더를 유지하고 다시 선택하면 새 폴더로 바꾼다', async () => {
  updateConversation(currentChat().id, { repo: '/old' })
  const user = openChat(async () => Response.json({}))
  const choose = vi.spyOn(window.banjang, 'chooseFolder').mockResolvedValueOnce(null)
  await user.click(chatArea().getByTitle('/old'))
  await waitFor(() => expect(chatArea().getByTitle('/old')).toBeEnabled())
  expect(currentChat()).toMatchObject({ repo: '/old' })
  choose.mockRestore()
  await user.click(chatArea().getByTitle('/old'))
  await confirmProject(user)
  await chatArea().findByTitle('/work/sample')
  expect(currentChat().repo).toBe('/work/sample')
})

test('이전 대화에서 폴더를 고르면 순서표 없이 모두 실행할 수 있다', async () => {
  seedCards()
  updateConversation(currentChat().id, { repo: '' })
  const user = openChat(async () => Response.json({}))
  expect(screen.getByText(allLabel)).toBeDisabled()
  await user.click(screen.getByText('폴더 고르기 (선택)'))
  await screen.findByText('테스트 명령 정하기')
  await waitFor(() => expect(screen.getByText(allLabel)).toBeEnabled())
  expect(screen.getByText('old')).toBeVisible()
})

test('응답을 기다릴 때 Enter를 눌러도 다음 초안이 남는다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const sent = vi.fn(() => pending)
  const user = openChat(sent)
  const input = screen.getByLabelText('메시지')
  await user.type(input, '첫 요청')
  const send = screen.getByRole('button', { name: '전송' })
  await waitFor(() => expect(send).toBeEnabled())
  await user.click(send)
  await screen.findByText('반장 생각 중…')
  await user.type(input, '다음 요청{Enter}')
  expect(send).toBeDisabled()
  expect(sent).toHaveBeenCalledTimes(1)
  finish(Response.json({ reply: '답변', tasks: [] }))
  await screen.findByText('답변')
  expect(input).toHaveValue('다음 요청')
})

test('반장 구독 로그인이 필요하면 초안만 작성할 수 있다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const sent = vi.fn()
  const user = setup(
    async (_, init) => {
      if (init.method === 'POST') sent()
      return Response.json([])
    },
    'not_logged_in',
    true,
  )
  await screen.findByText('구독으로 로그인한 반장 AI를 선택하세요.')
  const input = screen.getByLabelText('메시지')
  await user.type(input, '초안{Enter}')
  expect(input).toHaveValue('초안')
  expect(screen.getByRole('button', { name: '전송' })).toBeDisabled()
  expect(sent).not.toHaveBeenCalled()
})

test('응답이 늦어도 원래 대화에 기록하고 최신순으로 표시한다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  const user = openChat(() => pending)
  await user.type(screen.getByLabelText('메시지'), '기존 질문')
  await waitFor(() => expect(screen.getByRole('button', { name: '전송' })).toBeEnabled())
  await user.click(screen.getByRole('button', { name: '전송' }))
  await screen.findByText('반장 생각 중…')
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  const first = () => list.getAllByRole('button', { name: /^열기 대화/ })[0]
  expect(first()).toHaveAccessibleName('열기 대화 새 대화')
  finish(Response.json({ reply: '늦은 응답', tasks: [] }))
  await waitFor(() => expect(first()).toHaveAccessibleName('열기 대화 기존 질문'))
  expect(currentChat().messages).toEqual([])
  await user.click(first())
  expect(screen.getByText('늦은 응답')).toBeVisible()
})

test('실행 접수 중 대화를 바꾸면 원래 카드에만 실행 ID를 기록한다', async () => {
  seedCards()
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  const user = openChat(() => pending)
  const card = within(screen.getByRole('article', { name: 'two' }))
  await waitFor(() => expect(card.getByText('시작')).toBeEnabled())
  await user.click(card.getByText('시작'))
  await card.findByText('시작 중…')
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  finish(Response.json({ id: 'abc', state: 'created' }))
  await waitFor(() => expect(useChat.getState().conversations[0].messages[1]?.cards[1].runId).toBe('abc'))
  expect(currentChat().messages).toEqual([])
})

test('제목을 검색하고 삭제 취소와 확인 후 최근 대화 및 빈 대화로 이동한다', async () => {
  const title = '가'.repeat(40)
  updateConversation(currentChat().id, {
    messages: [{ role: 'user', text: title + '끝\n둘째 줄', cards: [] }],
  })
  newConversation()
  updateConversation(currentChat().id, {
    messages: [{ role: 'user', text: 'Test\n본문', cards: [] }],
  })
  const user = openChat(async () => Response.json({}))
  const button = (name: string) => screen.getByRole('button', { name })
  const search = screen.getByRole('searchbox')
  await user.type(search, 'test')
  expect(button('열기 대화 Test')).toBeVisible()
  expect(screen.queryByRole('button', { name: '열기 대화 ' + title })).toBeNull()
  await user.clear(search)
  await user.click(button('삭제하기 대화 Test'))
  expect(screen.getByText(/실행 기록과 진행 중인 실행/)).toBeVisible()
  await user.click(button('취소'))
  expect(currentChat().title).toBe('Test')
  await user.click(button('삭제하기 대화 Test'))
  await user.click(button('삭제'))
  expect(button('열기 대화 ' + title)).toHaveAttribute('aria-current', 'true')
  await user.click(button('삭제하기 대화 ' + title))
  await user.click(button('삭제'))
  expect(button('열기 대화 새 대화')).toHaveAttribute('aria-current', 'true')
  await openPanel(user)
  expect(button('예외 처리 실행 보기')).toBeVisible()
})

test('최근 50개를 저장하고 처음 8개 이후는 더 보기로 연다', async () => {
  for (let i = 0; i < 51; i++) {
    newConversation()
    updateConversation(currentChat().id, {
      messages: [{ role: 'user', text: '제목 ' + i, cards: [] }],
    }, true)
  }
  await useChat.persist.rehydrate()
  const { conversations } = useChat.getState()
  expect(conversations).toHaveLength(50)
  expect(conversations.at(-1)?.title).toBe('제목 1')
  const user = openChat(async () => Response.json({}))
  const rows = () => screen.getAllByRole('button', { name: /^열기 대화/ })
  expect(rows()).toHaveLength(8)
  await user.click(screen.getByRole('button', { name: '더 보기' }))
  expect(rows()).toHaveLength(50)
})

test('대화 파일을 표시하고 열기와 Finder 보기 및 답변 그림 저장을 요청한다', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>'
  const files = [{ path: 'docs/image.svg', size: 42 }]
  const user = openChat(async () => Response.json({
    reply: '~~~svg\n' + svg + '\n~~~',
    tasks: [],
    files,
  }))
  const bridge = {
    readSvg: vi.fn().mockResolvedValue(svg),
    openFile: vi.fn().mockResolvedValue(undefined),
    revealFile: vi.fn().mockResolvedValue(undefined),
    saveSvg: vi.fn().mockResolvedValue(undefined),
  }
  Object.assign(window.banjang, bridge)
  const id = currentChat().id
  await user.type(screen.getByLabelText('메시지'), '그림')
  await waitFor(() => expect(screen.getByLabelText('전송')).toBeEnabled())
  await user.keyboard('{Enter}')
  expect(await screen.findByAltText(files[0].path)).toHaveAttribute(
    'src', 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
  )
  expect(screen.getByAltText('답변 그림 1')).toBeVisible()
  expect(screen.getByText('42 B')).toBeVisible()
  expect(currentChat().messages.at(-1)?.files).toEqual(files)
  await user.click(screen.getByRole('button', { name: '열기' }))
  const reveal = screen.getByRole('button', { name: 'Finder에서 보기' })
  await waitFor(() => expect(reveal).toBeEnabled())
  await user.click(reveal)
  const save = screen.getByRole('button', { name: 'SVG로 저장' })
  await waitFor(() => expect(save).toBeEnabled())
  await user.click(save)
  for (const handler of [bridge.readSvg, bridge.openFile, bridge.revealFile])
    expect(handler).toHaveBeenCalledWith(id, files[0].path)
  await waitFor(() => expect(bridge.saveSvg).toHaveBeenCalledWith(svg))
})

test('UTF-8로 200KB를 넘는 답변 그림은 미리보기를 생략한다', async () => {
  const user = openChat(async () => Response.json({
    reply: '<svg>' + '가'.repeat(70000) + '</svg>', tasks: [],
  }))
  await user.type(screen.getByLabelText('메시지'), '그림')
  await waitFor(() => expect(screen.getByLabelText('전송')).toBeEnabled())
  await user.keyboard('{Enter}')
  await screen.findByText(/^<svg>/)
  expect(screen.queryByText('SVG로 저장')).toBeNull()
  expect(screen.queryByAltText('답변 그림 1')).toBeNull()
})

test('잘못된 파일 경로와 크기는 제외하고 대화는 복원한다', async () => {
  updateConversation(currentChat().id, {
    messages: [
      { role: 'user', text: '질문', cards: [] },
      { role: 'assistant', text: '답변', cards: [], files: [
        { path: '../secret', size: 2 },
        { path: 'invalid', size: -1 },
        { path: 'note.md', size: 0 },
      ] },
    ],
  })
  await useChat.persist.rehydrate()
  expect(currentChat().messages.at(-1)).toMatchObject({
    text: '답변', files: [{ path: 'note.md', size: 0 }],
  })
})

test('작업 제목을 카드에 표시하고 자동 맡기기와 대화 복원에 유지한다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const task = { id: 'fix', title: '입력 검증 추가', branch: 'feature/input_check', task: '입력 검증을 추가해 주세요.' }
  const plans = vi.fn()
  const reply = async (path: string, init: RequestInit) => {
    if (path === '/api/chat') return Response.json({ reply: '계획', tasks: [task] })
    expect(path).toBe('/api/plans')
    plans(JSON.parse(String(init.body)))
    return Response.json({ runs: [{ id: task.id, run_id: run.id }] })
  }
  const user = openChat(reply)
  vi.mocked(window.banjang.notify).mockRejectedValueOnce(new Error('전송 실패'))
  await user.click(screen.getByRole('button', { name: '바로 시작' }))
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  await screen.findByText('시작됨')
  expect(window.banjang.notify).toHaveBeenCalledOnce()
  expect(window.banjang.notify).toHaveBeenCalledWith({
    chat_id: currentChat().id, title: '답변이 왔어요', body: '요청',
  })
  expect(currentChat().messages[1].text).toBe('계획')
  expect(screen.getByRole('heading', { name: task.title })).toBeVisible()
  expect(plans).toHaveBeenCalledWith({
    repo: '/work/sample',
    tasks: [{ ...task, agent: { kind: 'claude', model: 'sonnet' } }],
  })
  cleanup()
  await useChat.persist.rehydrate()
  openChat(reply)
  expect(await screen.findByRole('heading', { name: task.title })).toBeVisible()
  expect(currentChat().messages[1].cards[0].branch).toBe(task.branch)
})

test('자동 맡기기 실패 후 다시 맡기고 복원해도 중복 실행하지 않는다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const plans = vi.fn()
  const reply = async (path: string, init: RequestInit) => {
    if (path === '/api/chat')
      return Response.json({ reply: '계획', tasks: [{ id: 'fix', task: '수정' }] })
    expect(path).toBe('/api/plans')
    plans(JSON.parse(String(init.body)))
    if (plans.mock.calls.length === 1)
      return Response.json({ error: { message: '접수 실패' } }, { status: 422 })
    return Response.json({ runs: [{ id: 'fix', run_id: run.id }] })
  }
  const user = openChat(reply)
  await user.click(screen.getByRole('button', { name: '바로 시작' }))
  expect(screen.getByRole('button', { name: '바로 시작' })).toHaveAttribute('aria-pressed', 'true')
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('접수 실패')
  expect(plans).toHaveBeenCalledWith({
    repo: '/work/sample',
    tasks: [{ id: 'fix', task: '수정', agent: { kind: 'claude', model: 'sonnet' } }],
  })
  await user.click(screen.getByText('다시 맡기기'))
  expect(await screen.findByText('시작됨')).toBeDisabled()
  cleanup()
  await useChat.persist.rehydrate()
  openChat(reply)
  await screen.findByText('구현 중', { selector: 'article span.badge' })
  expect(screen.getByLabelText('fix 지시문')).toBeDisabled()
  expect(plans).toHaveBeenCalledTimes(2)
})

test('모든 승인 대기를 한 번 보고하고 초안을 유지하며 요약 재시도와 승인 및 거절을 처리한다', async () => {
  const notify = vi.fn()
  vi.stubGlobal('banjang', { notify })
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const calls = vi.fn()
  const decisions = vi.fn()
  const states = new Map<string, string>()
  const tasks = [{ id: 'one', task: '첫째' }, { id: 'two', task: '둘째' }]
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const respond = async (path: string, init: RequestInit) => {
    const body = init.body && JSON.parse(String(init.body))
    if (path === '/api/chat') {
      calls(body.messages)
      if (calls.mock.calls.length === 1) return Response.json({ reply: '제안', tasks })
      if (calls.mock.calls.length === 2)
        return Response.json({ error: { message: '요약 실패' } }, { status: 409 })
      return Response.json({ reply: '요약 완료', tasks: [] })
    }
    if (path === '/api/plans') {
      return Response.json({ runs: tasks.map(({ id }) => ({ id, run_id: 'run-' + id })) })
    }
    if (path === '/api/runs')
      return Response.json(tasks.map(({ id }) => ({ ...run, id: 'run-' + id })))
    const [, , , id, action] = path.split('/')
    if (action) {
      decisions(id, action, body)
      if (action === 'approve' && !states.has(id)) states.set(id, 'awaiting_approval')
      else states.set(id, action === 'approve' ? 'succeeded' : 'rejected')
      return Response.json({ id, state: states.get(id) })
    }
    if (id === 'run-two') await pending
    return Response.json({
      run: { ...run, id }, state: states.get(id) ?? 'awaiting_approval', attempt: 1,
      events: states.get(id) === 'awaiting_approval' ? mergeEvents :
        [{ type: 'step_finished', payload: { step: 'implementing', summary: id + ' 결과' } }],
    })
  }
  const user = setup(respond, 'subscription', true)
  await user.click(screen.getByRole('button', { name: '바로 시작' }))
  const input = screen.getByLabelText('메시지')
  await user.type(input, '시작{Enter}')
  await within(await screen.findByRole('article', { name: 'one' })).findByText('승인 대기')
  await user.type(input, '다음 질문')
  expect(calls).toHaveBeenCalledTimes(1)
  await user.click(screen.getByRole('button', { name: '컨텍스트' }))
  expect(screen.getByText('압축하기')).toBeDisabled()
  expect(screen.getByText('초기화')).toBeDisabled()
  await user.click(input)
  finish()
  expect(await screen.findByRole('alert')).toHaveTextContent('요약 실패')
  const report = currentChat().messages.at(-1)!
  expect(report.kind).toBe('report')
  expect(report.text).toContain('run-one 결과')
  expect(report.text).toContain('run-two 결과')
  expect(calls.mock.calls[1][0].at(-1)).toEqual({ role: 'user', text: report.text })
  await user.click(screen.getByText('다시 시도'))
  await screen.findByText('요약 완료')
  expect(input).toHaveValue('다음 질문')
  expect(notify).toHaveBeenCalledOnce()
  expect(calls.mock.calls[2]).toEqual(calls.mock.calls[1])
  expect(screen.getAllByText('변경 보기')).toHaveLength(2)
  await user.click(screen.getAllByRole('button', { name: '승인' })[0])
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('병합하지 못했습니다. 작업 결과는 보존했습니다.')
  expect(alert).toHaveTextContent('병합 충돌: a')
  expect(alert).toHaveTextContent('고칠 점 말하기를 누르면 일꾼이 양쪽 내용을 합쳐요.')
  await user.click(screen.getAllByText('고칠 점 말하기')[0])
  expect(screen.getByLabelText('어떤 점을 고칠까요?')).toHaveValue(
    '원본에서 바뀐 내용과 이 작업을 모두 살려서 합쳐 줘.',
  )
  await user.keyboard('{Escape}')
  await user.click(screen.getAllByRole('button', { name: '승인' })[0])
  await waitFor(() => expect(screen.getAllByRole('button', { name: '거절' })).toHaveLength(1))
  expect(screen.queryByRole('alert')).toBeNull()
  await user.click(screen.getByRole('button', { name: '거절' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '승인' })).toBeNull())
  expect(decisions).toHaveBeenCalledWith('run-one', 'approve', {})
  expect(decisions).toHaveBeenCalledWith('run-two', 'reject', { reason: '대화에서 거절' })
  cleanup()
  await useChat.persist.rehydrate()
  setup(respond, 'subscription', true)
  await screen.findByText('요약 완료')
  expect(screen.getAllByText(/^작업 보고/)).toHaveLength(1)
  expect(calls).toHaveBeenCalledTimes(3)
})

test('기본 일꾼과 자동 맡기기 선택을 대화마다 복원한다', async () => {
  const user = openChat(async () => Response.json({ reply: '확인', tasks: [] }))
  await user.click(screen.getByRole('button', { name: /^AI 설정/ }))
  await user.click(screen.getByRole('button', { name: /일꾼 AI/ }))
  await user.click(screen.getByRole('radio', { name: 'Codex' }))
  const apply = screen.getByRole('button', { name: '적용' })
  await waitFor(() => expect(apply).toBeEnabled())
  await user.click(apply)
  await user.click(within(screen.getByRole('dialog', { name: 'AI 설정' })).getByText('닫기'))
  await user.click(screen.getByRole('button', { name: '바로 시작' }))
  await user.click(screen.getByRole('button', { name: '물어보고 시작' }))
  await user.type(screen.getByLabelText('메시지'), '첫 대화{Enter}')
  await screen.findByText('확인')
  const first = currentChat().id
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  const second = currentChat().id
  cleanup()
  updateConversation(second, { worker: { kind: 'claude', model: 'opus' }, auto: true })
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject({ id: second, auto: true, worker: { model: 'opus' } })
  expect(useChat.getState().conversations.find(({ id }) => id === first))
    .toMatchObject({ auto: false, worker: { kind: 'codex' } })
})

async function sendChatMessage(user: ReturnType<typeof userEvent.setup>, message: string) {
  await user.type(screen.getByLabelText('메시지'), message)
  await waitFor(() => expect(screen.getByRole('button', { name: '전송' })).toBeEnabled())
  await user.keyboard('{Enter}')
}

test('작업이 없으면 전체를 최신순으로 열고 직접 고른 탭을 대화 전환까지 유지한다', async () => {
  const older = { ...run, id: 'old', task: '이전 실행', created_at: '2026-12-09T00:00:00Z' }
  const user = setup(async (path) => {
    if (path === '/api/runs') return Response.json([older, run])
    if (path === '/api/chat') return Response.json({ reply: '답변 완료', tasks: [] })
    return Response.json({ run: older, state: 'implementing', attempt: 1, events: [] })
  }, 'subscription', true)
  const open = screen.queryByRole('button', { name: '작업 패널 열기' })
  if (open) await user.click(open)
  const panel = within(screen.getByRole('complementary', { name: '작업' }))
  const all = panel.getByRole('tab', { name: '전체' })
  expect(all).toHaveAttribute('aria-selected', 'true')
  expect((await panel.findAllByRole('button', { name: /실행 보기$/ }))[0]).toHaveAccessibleName('예외 처리 실행 보기')
  all.focus()
  await user.keyboard('{ArrowLeft}')
  expect(panel.getByRole('tab', { name: '프로젝트' })).toHaveFocus()
  await user.keyboard('{ArrowLeft}')
  expect(panel.getByRole('tab', { name: '이 대화' })).toHaveFocus()
  await sendChatMessage(user, '질문')
  await screen.findByText('답변 완료')
  expect(panel.getByText('아직 맡긴 작업이 없습니다.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  expect(all).toHaveAttribute('aria-selected', 'true')
  await user.click(panel.getByRole('button', { name: '이전 실행 실행 보기' }))
  expect(await screen.findByRole('heading', { name: older.task })).toBeVisible()
})

test('압축 요약과 사용량을 복원하고 초기화 이후에는 새 메시지만 보낸다', async () => {
  const sent = vi.fn()
  const context = { used: 12000, window: null, source: 'estimated' }
  const respond = async (path: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body))
    sent(path, messages)
    if (path.endsWith('/compact')) return Response.json({ summary: '이전 결정', context })
    return Response.json({
      reply: '답변 ' + sent.mock.calls.length, tasks: [],
      context: { used: 80, window: 100, source: 'reported' },
    })
  }
  let user = openChat(respond)
  await sendChatMessage(user, '질문')
  const chip = await screen.findByRole('button', { name: '컨텍스트 80%' })
  expect(chip.title).toContain('압축을 권장합니다')
  expect(within(chip).getByRole('progressbar')).toHaveAttribute('value', '80')
  await user.click(chip)
  await user.click(screen.getByText('압축하기'))
  await user.click(await screen.findByText('여기까지 압축됨'))
  expect(window.banjang.notify).toHaveBeenCalledOnce()
  expect(screen.getByText('이전 결정')).toBeVisible()
  expect(sent.mock.calls[1][1].at(-1).role).toBe('user')
  cleanup()
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject({ contextStart: 2, summary: '이전 결정', context })
  user = openChat(respond)
  expect(screen.getByRole('button', { name: '컨텍스트 약 12k 토큰' }).title).toContain('추정치')
  await sendChatMessage(user, '후속')
  await screen.findByText('답변 3')
  expect(sent).toHaveBeenLastCalledWith('/api/chat', [
    { role: 'user', text: '지난 대화 요약: 이전 결정' },
    { role: 'user', text: '후속' },
  ])
  await user.click(screen.getByRole('button', { name: '컨텍스트 80%' }))
  await user.click(screen.getByText('초기화'))
  expect(screen.getByText('여기부터 새 컨텍스트')).toBeVisible()
  expect(screen.getByText('답변 1')).toBeVisible()
  await sendChatMessage(user, '시작')
  await screen.findByText('답변 4')
  expect(sent).toHaveBeenLastCalledWith('/api/chat', [{ role: 'user', text: '시작' }])
})

test('반장 응답 대기 중에는 압축과 초기화를 막는다', async () => {
  const user = openChat(() => new Promise(() => {}))
  await sendChatMessage(user, '질문')
  await screen.findByText('반장 생각 중…')
  await user.click(screen.getByRole('button', { name: '컨텍스트' }))
  expect(screen.getByText('압축하기')).toBeDisabled()
  expect(screen.getByText('초기화')).toBeDisabled()
})

test('구독 사용량을 열 때만 조회하고 경고와 실패를 표시하며 수동으로 갱신한다', async () => {
  useUI.setState({ online: true })
  const usage = vi.fn(() => Response.json({
    agents: [
      {
        agent: 'claude', ok: true, detail: null, checked_at: run.created_at,
        windows: [
          { label: '5시간', used_percent: 80, resets_at: run.created_at },
          { label: '주간', used_percent: 79, resets_at: null },
        ],
      },
      {
        agent: 'codex', ok: false, detail: '확인 불가', windows: [], checked_at: run.created_at,
      },
    ],
  }))
  const user = setup(async path => path === '/api/usage' ? usage() : Response.json([]))
  const button = screen.getByRole('button', { name: /엔진 연결됨, 구독 사용량/ })
  expect(usage).not.toHaveBeenCalled()
  await user.click(button)
  const panel = within(screen.getByRole('dialog', { name: '구독 사용량' }))
  expect(await panel.findByText('Claude')).toBeVisible()
  expect(panel.getByText('Codex')).toBeVisible()
  expect(panel.getByText('확인 불가')).toBeVisible()
  expect(panel.getByText('80% 사용')).toHaveClass('text-waiting')
  expect(panel.getByText('79% 사용')).not.toHaveClass('text-waiting')
  expect(panel.getAllByRole('progressbar')).toHaveLength(2)
  await user.keyboard('{Escape}')
  expect(button).toHaveFocus()
  expect(button).toHaveAttribute('aria-expanded', 'false')
  await user.click(button)
  expect(usage).toHaveBeenCalledTimes(1)
  await user.click(await screen.findByRole('button', { name: '새로고침' }))
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/usage?refresh=1'), expect.anything())
  await user.click(document.body)
  expect(screen.queryByRole('dialog', { name: '구독 사용량' })).toBeNull()
})

test('재연결 중에는 사용량을 요청하지 않는다', async () => {
  useUI.setState({ online: false })
  const user = setup(async () => Response.json([]))
  await user.click(screen.getByRole('button', { name: /엔진 재연결 중, 구독 사용량/ }))
  expect(screen.getByText('엔진에 연결되면 사용량을 확인할 수 있습니다.')).toBeVisible()
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/usage'), expect.anything())
})

test('사용량 응답을 기다리는 동안 새로고침을 비활성화한다', async () => {
  useUI.setState({ online: true })
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  const user = setup(async path => path === '/api/usage' ? pending : Response.json([]))
  await user.click(screen.getByRole('button', { name: /엔진 연결됨, 구독 사용량/ }))
  const panel = within(screen.getByRole('dialog', { name: '구독 사용량' }))
  expect(panel.getByRole('button', { name: '조회 중…' })).toBeDisabled()
  resolve(Response.json({ error: { message: '사용량 요청 실패' } }, { status: 503 }))
  expect(await panel.findByRole('alert')).toHaveTextContent('사용량 요청 실패')
  expect(panel.getByRole('button', { name: '새로고침' })).toBeEnabled()
})

test('순서가 있는 카드는 모두 실행과 재시도에 선행 관계를 보내고 보고 전에 승인한다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample', auto: false })
  const tasks = [
    { id: 'one', task: '먼저', branch: 'docs/readme', depends_on: [] },
    { id: 'two', task: '다음', depends_on: ['one'] },
  ]
  const plans = vi.fn()
  let merged = false
  let started = false
  const user = setup(async (path, init) => {
    if (path === '/api/chat')
      return Response.json(merged ? { reply: '보고 완료', tasks: [] } : { reply: '계획', tasks })
    if (path === '/api/plans') {
      plans(JSON.parse(String(init.body)).tasks)
      if (plans.mock.calls.length === 1)
        return Response.json({ error: { message: '접수 실패' } }, { status: 422 })
      started = true
      return Response.json({ runs: tasks.map(({ id }) => ({ id, run_id: id })) })
    }
    if (path === '/api/runs')
      return Response.json(started ? tasks.map(({ id }) => ({ ...run, id })) : [])
    if (path === '/api/runs/one/approve') {
      merged = true
      return Response.json({ id: 'one', state: 'succeeded' })
    }
    const id = path.split('/').at(-1)
    const state = id === 'one' ? (merged ? 'succeeded' : 'awaiting_approval')
      : (merged ? 'awaiting_approval' : 'created')
    return Response.json({ run: { ...run, id }, state, events: [], attempt: 1 })
  }, 'subscription', true)
  await user.type(screen.getByLabelText('메시지'), '시작{Enter}')
  await screen.findByText('먼저 끝나야 하는 작업: one')
  const first = within(screen.getByRole('article', { name: 'one' }))
  const second = within(screen.getByRole('article', { name: 'two' }))
  for (const card of [first, second]) expect(card.queryByText('시작')).toBeNull()
  await user.click(screen.getByText(allLabel))
  await user.click(await screen.findByText('다시 맡기기'))
  await second.findByText('선행 작업 대기')
  const expected = tasks.map((task) => ({ ...task, agent: { kind: 'claude', model: 'sonnet' } }))
  expect(plans.mock.calls).toEqual([[expected], [expected]])
  expect(screen.queryByText(/^작업 보고/)).toBeNull()
  expect(await first.findByText('병합하면 다음 작업이 시작됩니다.')).toBeVisible()
  expect(first.queryByText('보기')).toBeNull()
  expect(first.getByText('변경 보기')).toBeVisible()
  expect(first.getByText('거절')).toBeEnabled()
  await user.click(first.getByText('승인'))
  await screen.findByText('보고 완료')
  expect(screen.getAllByRole('button', { name: '승인' })).toHaveLength(1)
  expect(screen.getAllByText('변경 보기')).toHaveLength(2)
  expect(second.queryByText('승인')).toBeNull()
})

test('선행 작업이 병합되지 않으면 실행 상세에서 재개를 막는다', async () => {
  setup(async (path) => {
    if (path === '/api/runs') return Response.json([run])
    if (path.endsWith('/parent'))
      return Response.json({ run: { ...run, id: 'parent' }, state: 'awaiting_approval', events: [] })
    return Response.json({
      run, state: 'created', attempt: 0,
      events: [
        {
          seq: 1,
          type: 'dependencies_set',
          created_at: run.created_at,
          payload: { depends_on: [{ id: 'one', run_id: 'parent' }] },
        },
      ],
    })
  })
  expect(await screen.findByText(/선행 작업이 병합될 때까지 기다려 주세요/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '이어서 하기' })).not.toBeInTheDocument()
})

test('선행 관계가 있거나 필드가 없는 이전 카드도 복원한다', async () => {
  seedCards()
  const messages = currentChat().messages.map((turn) => ({
    ...turn, cards: turn.cards.map((card) =>
      card.id === 'three' ? { ...card, depends_on: ['two'] } : card),
  }))
  updateConversation(currentChat().id, { messages })
  await useChat.persist.rehydrate()
  expect(currentChat().messages).toEqual(messages)
})

const unsetTests = {
  repo: '/work/sample', configured: false, command: null, setup: null,
  suggestion: { command: 'npm test', setup: 'npm ci' },
}

test('제안은 저장 전까지 실행하지 않고 저장 오류와 생략 상태를 표시한다', async () => {
  updateConversation(currentChat().id, { repo: unsetTests.repo })
  const saves = vi.fn()
  const user = openChat(async () => { throw Error('실행 요청') }, async (url, init) => {
    if (init.method === 'GET') {
      expect(url.searchParams.get('repo')).toBe(unsetTests.repo)
      return Response.json(unsetTests)
    }
    const body = JSON.parse(String(init.body))
    saves(body)
    if (saves.mock.calls.length === 1)
      return Response.json({ error: { message: '셸 연산자는 사용할 수 없습니다.' } }, { status: 422 })
    return Response.json({ ...body, configured: true, suggestion: null })
  })
  const trigger = await screen.findByRole('button', { name: '테스트 명령 정하기' })
  await user.click(trigger)
  expect(screen.getByText(/저장소에서 찾은 제안/)).toBeVisible()
  expect(screen.getByLabelText('테스트 명령')).toHaveValue('npm test')
  expect(screen.getByLabelText('준비 명령 (선택)')).toHaveValue('npm ci')
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(trigger).toHaveFocus()
  expect(saves).not.toHaveBeenCalled()
  await user.click(trigger)
  await user.click(screen.getByText('저장'))
  expect(await screen.findByRole('alert')).toHaveTextContent('셸 연산자')
  await user.click(screen.getByText('저장'))
  await user.click(await screen.findByRole('button', { name: '테스트: npm test' }))
  expect(saves).toHaveBeenCalledWith({ repo: unsetTests.repo, command: 'npm test', setup: 'npm ci' })
  await user.click(screen.getByText('테스트 없이 진행'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByRole('button', { name: '테스트 없이 진행' })).toBeVisible()
  expect(saves).toHaveBeenLastCalledWith({ repo: unsetTests.repo, command: null, setup: null })
})

test('이전 폴더의 조회가 늦게 끝나도 새 폴더의 설정을 유지한다', async () => {
  updateConversation(currentChat().id, { repo: unsetTests.repo })
  const targetId = currentChat().id
  newConversation('/old')
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>((done) => { resolve = done })
  const user = openChat(async () => Response.json({}), async (url) =>
    url.searchParams.get('repo') === '/old' ? pending : Response.json(unsetTests),
  )
  await user.click(chatArea().getByTitle('/old'))
  await waitFor(() => expect(currentChat()).toMatchObject({ id: targetId, repo: unsetTests.repo }))
  await screen.findByText('테스트 명령 정하기')
  resolve(Response.json({ ...unsetTests, repo: '/old', configured: true, command: 'old test' }))
  await user.click(screen.getByText('테스트 명령 정하기'))
  expect(screen.getByLabelText('테스트 명령')).toHaveValue('npm test')
})

test.each([true, false])('미설정 거절 후 직접 다시 맡긴다 (자동 %s)', async (auto) => {
  updateConversation(currentChat().id, { repo: unsetTests.repo, auto })
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    if (path === '/api/chat')
      return Response.json({ reply: '계획', tasks: [{ id: 'fix', task: '수정', branch: 'fix/login_timeout' }] })
    const body = JSON.parse(String(init.body))
    expect(auto ? body.tasks[0].branch : body.branch).toBe('fix/login_timeout')
    sent(path)
    if (sent.mock.calls.length === 1)
      return Response.json({ error: { message: '테스트 명령을 먼저 정해 주세요.' } }, { status: 409 })
    return Response.json(auto ? { runs: [{ id: 'fix', run_id: run.id }] } : { id: run.id })
  }, async (_, init) => Response.json(init.method === 'GET' ? unsetTests : {
    ...unsetTests, configured: true, command: 'npm test', setup: 'npm ci',
  }))
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  if (!auto) await user.click(within(await screen.findByRole('article')).getByText('시작'))
  await user.click(await screen.findByText('테스트 설정 열기'))
  await user.click(screen.getByText('저장'))
  await screen.findByText('테스트: npm test')
  expect(sent).toHaveBeenCalledTimes(1)
  await user.click(screen.getByText('다시 맡기기'))
  expect(await screen.findByText('시작됨')).toBeDisabled()
  expect(sent.mock.calls).toEqual(Array(2).fill([auto ? '/api/plans' : '/api/runs']))
})

test('프로젝트 추가를 취소하거나 중복 선택해도 빈 대화와 프로젝트 순서를 유지한다', async () => {
  const first = currentChat().id
  const preferences = { lead: { kind: 'codex' as const }, worker: { kind: 'claude' as const, model: 'opus' }, auto: false }
  updateConversation(first, {
    ...preferences, repo: '/other/sample', path: '/other/order.yaml',
    messages: [{ role: 'user', text: '기존 작업', cards: [] }],
  })
  const user = openChat(async () => Response.json({}))
  const choose = vi.spyOn(window.banjang, 'chooseFolder').mockResolvedValueOnce(null)
  const add = screen.getByRole('button', { name: '프로젝트 추가' })
  await user.click(add)
  await waitFor(() => expect(add).toBeEnabled())
  expect(currentChat().id).toBe(first)
  expect(useChat.getState().projects).toEqual(['/other/sample'])
  await user.click(add)
  const dialog = within(await screen.findByRole('dialog', { name: '프로젝트 추가' }))
  await user.click(dialog.getByText('자세히'))
  await user.selectOptions(dialog.getByLabelText('반장 AI'), 'codex')
  await user.selectOptions(dialog.getByLabelText('일꾼 AI'), 'opus')
  await user.click(dialog.getByRole('button', { name: '추가' }))
  await waitFor(() => expect(currentChat()).toMatchObject({ ...preferences, repo: '/work/sample', path: '' }))
  const empty = currentChat().id
  await user.click(add)
  await waitFor(() => expect(add).toBeEnabled())
  expect(screen.queryByRole('dialog', { name: '프로젝트 추가' })).toBeNull()
  expect(currentChat().id).toBe(empty)
  expect(useChat.getState().conversations).toHaveLength(2)
  choose.mockRestore()
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  const firstGroup = list.getByRole('button', { name: 'sample (/other)' })
  expect(firstGroup).toHaveAttribute('title', '/other/sample')
  expect(list.getByRole('button', { name: 'sample (/work)' })).toHaveAttribute('title', '/work/sample')
  await user.click(firstGroup)
  expect(list.queryByRole('button', { name: '열기 대화 기존 작업' })).toBeNull()
  const search = screen.getByRole('searchbox', { name: '프로젝트와 대화 검색' })
  await user.type(search, '기존')
  expect(list.getByRole('button', { name: '열기 대화 기존 작업' })).toBeVisible()
  expect(list.queryByTitle('/work/sample')).toBeNull()
  await user.clear(search)
  await user.type(search, 'sample')
  expect(list.getByRole('button', { name: '열기 대화 기존 작업' })).toBeVisible()
  await user.clear(search)
  await user.click(list.getByRole('button', { name: 'sample (/other) 새 대화' }))
  expect(currentChat()).toMatchObject({ ...preferences, repo: '/other/sample', path: '', messages: [] })
  expect(list.getAllByRole('button', { name: /^열기 대화/ })).toHaveLength(3)
  expect(list.queryByRole('button', { name: /목록에서 빼기/ })).toBeNull()
  cleanup()
  updateConversation(first, { auto: true }, true)
  await useChat.persist.rehydrate()
  expect(useChat.getState().projects).toEqual(['/other/sample', '/work/sample'])
})

test('빈 프로젝트는 다시 열어도 남으며 대화가 없는 프로젝트만 목록에서 뺀다', async () => {
  updateConversation(currentChat().id, { repo: '/one' })
  updateConversation(currentChat().id, { repo: '/two' })
  await useChat.persist.rehydrate()
  const user = openChat(async () => Response.json({}))
  expect(screen.queryByRole('button', { name: 'two 목록에서 빼기' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'one 목록에서 빼기' }))
  expect(screen.getByText(/실제 폴더와 실행 기록/)).toBeVisible()
  await user.click(screen.getByRole('button', { name: '빼기' }))
  expect(useChat.getState().projects).toEqual(['/two'])
  expect(currentChat().repo).toBe('/two')
})

test('잘못된 프로젝트 저장값은 대화에서 복원하고 폴더 없는 대화는 마지막에 둔다', async () => {
  updateConversation(currentChat().id, { repo: '/one' })
  newConversation('')
  const state = { ...useChat.getState(), projects: ['/wrong', 42] }
  localStorage.setItem('banjang-chats', JSON.stringify({ state, version: 0 }))
  await useChat.persist.rehydrate()
  expect(useChat.getState().projects).toEqual(['/one'])
  openChat(async () => Response.json({}))
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  const groups = list.getAllByRole('button', { name: /^(one|폴더 없는 대화)$/ })
  expect(groups.map(button => button.title)).toEqual(['/one', '폴더 없는 대화'])
})

test('에이전트 범위마다 해당 실행만 보이고 상세에서 돌아와도 초안을 유지한다', async () => {
  seedCards()
  const runs = [
    { ...run, id: 'old', repo: '/work/sample', task: '첫 작업' },
    { ...run, id: 'second', repo: '/work/sample', task: '추가 작업' },
    { ...run, repo: '/else' },
  ]
  const user = setup(async path => path.endsWith('/runs') ? Response.json(runs)
    : Response.json({ run: runs.find(item => path.endsWith('/' + item.id)), state: 'implementing', attempt: 1, events: [] }),
  'subscription', true)
  await user.type(screen.getByLabelText('메시지'), '작성 중')
  const panel = await openPanel(user)
  const cards = () => panel.getAllByRole('button', { name: /실행 보기$/ })
  await panel.findByRole('button', { name: '첫 작업 실행 보기' })
  expect(cards()).toHaveLength(1)
  await user.click(panel.getByRole('tab', { name: '프로젝트' }))
  expect(cards()).toHaveLength(2)
  expect(panel.queryByRole('button', { name: '예외 처리 실행 보기' })).toBeNull()
  await user.click(panel.getByRole('tab', { name: '전체' }))
  expect(cards()).toHaveLength(3)
  await user.click(panel.getByRole('button', { name: '추가 작업 실행 보기' }))
  expect(await screen.findByRole('heading', { name: '추가 작업' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: '대화로 돌아가기' }))
  expect(screen.getByLabelText('메시지')).toHaveValue('작성 중')
})

test('에이전트 요약은 최신 20개부터 읽고 끝난 실행은 더 보기와 탭 이동 후 다시 읽지 않는다', async () => {
  const runs = Array.from({ length: 21 }, (_, i) => ({
    ...run, id: String(i), task: '작업 ' + i, status: 'succeeded',
    finished_at: run.created_at, created_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }))
  const reads = vi.fn()
  const user = setup(async path => {
    if (path.endsWith('/runs')) return Response.json(runs)
    const index = Number(path.split('/').at(-1))
    reads(index)
    return Response.json({ run: runs[index], state: 'succeeded', attempt: 1,
      events: [{ type: 'step_finished', payload: { summary: '요약 ' + index } }] })
  }, 'subscription', true)
  const panel = await openPanel(user)
  await panel.findByText('요약 1')
  expect(reads).toHaveBeenCalledTimes(20)
  expect(reads).not.toHaveBeenCalledWith(0)
  await user.click(panel.getByRole('button', { name: '더 보기' }))
  await panel.findByText('요약 0')
  panel.getByRole('tab', { name: '에이전트' }).focus()
  await user.keyboard('{ArrowRight}')
  expect(panel.getByRole('tab', { name: '파일' })).toHaveFocus()
  await user.keyboard('{ArrowRight}')
  expect(panel.getByRole('tab', { name: '변경' })).toHaveFocus()
  await user.keyboard('{ArrowRight}')
  expect(panel.getByRole('tab', { name: '검사' })).toHaveFocus()
  await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}')
  expect(panel.getByRole('tab', { name: '에이전트' })).toHaveFocus()
  expect(panel.getByText('요약 20')).toBeVisible()
  expect(reads).toHaveBeenCalledTimes(21)
})

test('검사 탭에서 마지막 테스트 결과와 검토 실패 이유를 펼쳐 본다', async () => {
  const events = [
    { from: 'implementing', to: 'testing' },
    { from: 'testing', to: 'implementing', reason: '첫 시도 실패' },
    { from: 'implementing', to: 'testing' },
    { from: 'testing', to: 'reviewing', reason: '테스트 통과' },
    { from: 'reviewing', to: 'failed', reason: '입력 검사 누락' },
  ].map((payload, seq) => ({ type: 'state_changed', payload, seq, created_at: run.created_at }))
  const user = setup(async path => path.endsWith('/runs') ? Response.json([run])
    : Response.json({ run, state: 'failed', attempt: 2, events }))
  await screen.findByRole('heading', { name: run.task })
  const panel = await openPanel(user)
  await user.click(panel.getByRole('tab', { name: '검사' }))
  expect(await panel.findByText('통과 (2회)')).toBeVisible()
  expect(panel.getByText('실패')).toBeVisible()
  await user.click(panel.getByText('검토 실패 이유'))
  expect(panel.getByText('입력 검사 누락')).toBeVisible()
})

test.each([['테스트 생략', null], ['테스트 통과', { command: ['/usr/bin/true'] }]])(
  '검사 탭에서 생략한 테스트를 통과로 표시하지 않는다 (%s)', async (reason, tests) => {
    const events = [
      { type: 'workflow_loaded', payload: { workflow: { tests } } },
      { type: 'state_changed', payload: { from: 'testing', to: 'reviewing', reason } },
      { type: 'state_changed', payload: { from: 'reviewing', to: 'awaiting_approval' } },
      { type: 'state_changed', payload: { from: 'awaiting_approval', to: 'merging' } },
      { type: 'state_changed', payload: { from: 'merging', to: 'succeeded', reason: '병합 성공' } },
    ].map((event, seq) => ({ ...event, seq, created_at: run.created_at }))
    const user = setup(async path => path.endsWith('/runs') ? Response.json([run])
      : Response.json({ run, state: 'succeeded', attempt: 1, events }))
    await screen.findByRole('heading', { name: run.task })
    const panel = await openPanel(user)
    await user.click(panel.getByRole('tab', { name: '검사' }))
    expect(await panel.findAllByText('생략')).toHaveLength(2)
    expect(panel.getAllByText('통과')).toHaveLength(3)
  },
)

test('대화 검사에서 병합 전 테스트 실패와 승인 대기를 구분한다', async () => {
  seedCards()
  const old = { ...run, id: 'old', repo: '/work/sample' }
  const events = [
    { from: 'reviewing', to: 'awaiting_approval', reason: '검토 통과' },
    { from: 'awaiting_approval', to: 'merging', reason: '승인' },
    { from: 'merging', to: 'awaiting_approval', reason: '병합 전 테스트 실패: 종료 코드 1' },
  ].map((payload, seq) => ({ type: 'state_changed', payload, seq, created_at: run.created_at }))
  const user = setup(async path => path.endsWith('/runs') ? Response.json([old, run])
    : Response.json({ run: old, state: 'awaiting_approval', attempt: 1, events }), 'subscription', true)
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  expect(await list.findByText('승인 대기')).toBeVisible()
  const panel = await openPanel(user)
  await user.click(panel.getByRole('tab', { name: '검사' }))
  await user.click(await panel.findByText('병합 전 테스트 실패 이유'))
  expect(panel.getByText('병합 전 테스트 실패: 종료 코드 1')).toBeVisible()
  expect(panel.getByText('병합').parentElement).toHaveTextContent('아직 안 함')
  expect(panel.getByText('승인').parentElement).toHaveTextContent('진행 중')
  expect(panel.getByText(run.task)).toBeVisible()
})

test('설정에서 돌아오면 메시지 초안과 열린 작업 패널이 남습니다', async () => {
  const user = setup(async path => Response.json(path.endsWith('/login') ? { state: 'idle' } : []), 'subscription', true)
  await user.type(screen.getByLabelText('메시지'), '작성 중')
  await openPanel(user)
  await user.click(screen.getByRole('button', { name: '설정' }))
  expect(screen.queryByRole('complementary', { name: '작업' })).toBeNull()
  await user.click(screen.getByRole('tab', { name: '화면' }))
  await user.keyboard('{ArrowRight}')
  expect(screen.getByRole('tab', { name: 'AI 연결' })).toHaveFocus()
  await user.keyboard('{ArrowLeft}')
  expect(screen.getByRole('tab', { name: '화면' })).toHaveFocus()
  await user.click(screen.getByRole('button', { name: '대화로 돌아가기' }))
  expect(screen.getByLabelText('메시지')).toHaveValue('작성 중')
  expect(screen.getByRole('complementary', { name: '작업' })).toBeVisible()
})

test('저장 값과 창 설정이 잘못되어도 화면 모드를 바꿀 수 있습니다', async () => {
  const setTheme = vi.fn().mockRejectedValue(new Error('연결 실패'))
  Object.defineProperty(window, 'banjang', { configurable: true, value: { setTheme } })
  const key = 'banjang-theme'
  localStorage.setItem(key, 'invalid')
  restoreTheme()
  const user = setup(async () => Response.json([]))
  await user.click(screen.getByRole('button', { name: '설정' }))
  expect(screen.getByRole('radio', { name: '라이트' })).toBeChecked()
  await user.click(screen.getByRole('radio', { name: '다크' }))
  expect(document.documentElement.dataset.theme).toBe('dark')
  expect(localStorage.getItem(key)).toBe('dark')
  expect(setTheme).toHaveBeenCalledWith('dark')
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('공간 부족')
  })
  try {
    await user.click(screen.getByRole('radio', { name: '라이트' }))
    expect(document.documentElement.dataset.theme).toBe('light')
    cleanup()
    restoreTheme()
    expect(document.documentElement.dataset.theme).toBe('dark')
  } finally {
    storage.mockRestore()
    localStorage.removeItem(key)
    restoreTheme()
  }
})

test.each([
  ['subscription', '연결됨'],
  ['api_key', 'API 키 사용 중'],
  ['not_logged_in', '로그인 필요'],
  ['not_installed', '설치 필요'],
  ['unknown', '확인 필요'],
])('하단에서 AI 연결을 열어 %s 상태를 확인합니다', async (method, label) => {
  const user = setup(async path => Response.json(path.endsWith('/login') ? { state: 'idle' } : []), method)
  await user.click(await screen.findByRole('button', { name: 'codex 구독' }))
  expect(screen.getByRole('tab', { name: 'AI 연결' })).toHaveAttribute('aria-selected', 'true')
  const card = within(screen.getByRole('region', { name: 'Claude' }))
  expect(card.getByText(label)).toBeVisible()
  expect(!!card.queryByText('로그인하기')).toBe(method === 'not_logged_in')
  expect(screen.getByText('/bin/codex')).toBeVisible()
})

test.each(['cancelled', 'failed', 'timed_out', 'succeeded'])('브라우저 로그인 결과 %s를 표시합니다', async outcome => {
  let state = 'idle'
  const user = setup(async (path, init) => {
    if (!path.startsWith('/api/agents/claude/login')) return Response.json([])
    if (init.method === 'POST') state = path.endsWith('/cancel') ? 'cancelled' : 'running'
    return Response.json({ agent: 'claude', state, message: state === 'running' ? '브라우저에서 로그인해 주세요.' : state })
  }, () => state === 'succeeded' ? 'subscription' : 'not_logged_in')
  await user.click(await screen.findByRole('button', { name: 'codex 구독' }))
  await waitFor(() => expect(screen.getByText('로그인하기')).toBeEnabled())
  await user.click(screen.getByText('로그인하기'))
  await screen.findByText('브라우저에서 로그인해 주세요.')
  await user.click(screen.getByRole('button', { name: '대화로 돌아가기' }))
  await user.click(await screen.findByRole('button', { name: 'codex 구독' }))
  const card = within(screen.getByRole('region', { name: 'Claude' }))
  if (outcome === 'cancelled') {
    await user.click(await card.findByText('취소'))
    expect(await card.findByText('cancelled')).toBeVisible()
  } else {
    state = outcome
    expect(await card.findByText(outcome === 'succeeded' ? '연결됨' : 'claude auth login', {}, { timeout: 3000 })).toBeVisible()
  }
})

test('인증 조회가 실패하면 하단과 설정에서 다시 확인할 수 있습니다', async () => {
  let unavailable = true
  const user = setup(async path => Response.json(path.endsWith('/login') ? { state: 'idle' } : []), () => {
    if (unavailable) throw new Error('조회 실패')
    return 'subscription'
  })
  const retry = await screen.findByText('다시 시도 (인증 조회 실패)')
  unavailable = false
  await user.click(retry)
  const entry = await screen.findByRole('button', { name: 'codex 구독' })
  unavailable = true
  await user.click(entry)
  const card = within(screen.getByRole('region', { name: 'Claude' }))
  await card.findByText('조회 실패')
  unavailable = false
  await user.click(card.getByText('다시 확인'))
  expect(await card.findByText('연결됨')).toBeVisible()
})

test('파일 탭을 열어야 목록을 읽고 폴더와 검색을 거쳐 본 뒤 초안을 유지한다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const requests = vi.fn()
  const user = setup(async path => {
    if (!path.startsWith('/api/workspace/')) return Response.json([])
    requests(path)
    return Response.json(path.endsWith('/files')
      ? { files: ['src/화면.ts', 'other.txt'], branch: 'main', truncated: false }
      : { content: '파일 본문', branch: 'main', reason: null })
  }, 'subscription', true)
  await user.type(screen.getByLabelText('메시지'), '작성 중')
  const panel = await openPanel(user)
  expect(requests).not.toHaveBeenCalled()
  await user.click(panel.getByRole('tab', { name: '파일' }))
  const folder = await panel.findByRole('button', { name: 'src' })
  expect(folder).toHaveAttribute('aria-expanded', 'false')
  expect(panel.queryByText('화면.ts')).toBeNull()
  await user.click(folder)
  expect(panel.getByText('화면.ts')).toBeVisible()
  await user.type(panel.getByLabelText('파일 검색'), '화면')
  expect(panel.queryByText('other.txt')).toBeNull()
  await user.click(panel.getByText('화면.ts'))
  expect(await screen.findByText('파일 본문')).toBeVisible()
  expect(screen.getByText('src/화면.ts')).toBeVisible()
  expect(screen.queryByRole('button', { name: '대화로 돌아가기' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '파일 닫기' }))
  expect(screen.getByLabelText('메시지')).toHaveFocus()
  expect(screen.queryByText('파일 본문')).toBeNull()
  expect(screen.getByLabelText('메시지')).toHaveValue('작성 중')
  expect(requests).not.toHaveBeenCalledWith('/api/workspace/changes')
})

test('줄 수가 없는 변경은 파일 형식을 단정하지 않는다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const user = setup(async path => {
    if (!path.endsWith('/changes')) return Response.json([])
    return Response.json({ branch: 'main', truncated: false, changes: [
      { path: 'large', status: 'added', additions: null, deletions: null, old_path: null },
    ] })
  }, 'subscription', true)
  const panel = await openPanel(user)
  await user.click(panel.getByRole('tab', { name: '변경' }))
  expect(await panel.findByText(/줄 수 표시 안 함/)).toBeVisible()
})

test('변경 목록 오류를 다시 시도하고 요약에서 변경 구간을 연다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  let tries = 0
  const user = setup(async path => {
    if (path.endsWith('/changes')) {
      if (!tries++) return Response.json({ error: { message: '조회 실패' } }, { status: 422 })
      return Response.json({ branch: 'main', truncated: false, changes: [
        { path: 'one', status: 'modified', additions: 40, deletions: 5, old_path: null },
      ] })
    }
    if (path.endsWith('/diff')) return Response.json({ content: '수정한 줄', branch: 'main' })
    return Response.json([])
  }, 'subscription', true)
  const panel = await openPanel(user)
  await user.click(panel.getByRole('tab', { name: '변경' }))
  await user.click(await panel.findByText('다시 시도'))
  expect(await panel.findByText('파일 1개, +40 -5')).toBeVisible()
  await user.click(panel.getByText('one'))
  expect(await screen.findByText('수정한 줄')).toBeVisible()
  expect(screen.getByLabelText('메시지')).not.toBeVisible()
  expect(screen.getByRole('button', { name: '대화로 돌아가기' })).toBeVisible()
  expect(screen.queryByLabelText('파일 닫기')).toBeNull()
})

test('실행의 작업 폴더를 기본으로 보고 정리되면 원본으로 돌아간다', async () => {
  let removed = false
  const user = setup(async path => {
    if (path === '/api/runs') return Response.json([run])
    if (path.endsWith('/changes')) {
      if (removed) {
        removed = false
        return Response.json({ error: { message: '폴더 정리' } }, { status: 409 })
      }
      return Response.json({ branch: 'main', changes: [], truncated: false })
    }
    return Response.json({ run, state: 'implementing', attempt: 1,
      events: [{ seq: 1, type: 'worktree_created', payload: {}, created_at: run.created_at }] })
  })
  const panel = await openPanel(user)
  await user.click(panel.getByRole('tab', { name: '변경' }))
  await panel.findByText('변경된 파일이 없습니다.')
  const select = panel.getByLabelText('보는 곳')
  expect(select).toHaveValue(run.id)
  await user.selectOptions(select, '프로젝트 원본')
  expect(select).toHaveValue('')
  await panel.findByText('변경된 파일이 없습니다.')
  removed = true
  await user.selectOptions(select, run.id)
  expect(await panel.findByText(/원본으로 돌아왔습니다/)).toBeVisible()
  expect(select).toHaveValue('')
})

async function addProject(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '프로젝트 추가' }))
  return within(await screen.findByRole('dialog', { name: '프로젝트 추가' }))
}

test('새 프로젝트 설정은 취소하거나 Esc로 닫으면 저장하지 않고 추가 버튼으로 돌아갑니다', async () => {
  const before = useChat.getState()
  const save = vi.fn()
  const user = openChat(async () => Response.json({}), async (_, init) => {
    if (init.method === 'POST') save()
    return Response.json(unsetTests)
  })
  for (const escape of [false, true]) {
    const dialog = await addProject(user)
    await dialog.findByText(/저장소에서 찾은 제안/)
    await user.click(dialog.getByText('자세히'))
    await user.selectOptions(dialog.getByLabelText('반장 AI'), 'haiku')
    if (escape) fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
    else await user.click(dialog.getByText('취소'))
    expect(screen.getByRole('button', { name: '프로젝트 추가' })).toHaveFocus()
    expect(useChat.getState()).toEqual(before)
    expect(save).not.toHaveBeenCalled()
  }
})

test('설정 저장 실패 시 입력을 보존하고 성공한 프로젝트의 기본 AI는 대화 변경과 재시작 후에도 유지합니다', async () => {
  const saves = vi.fn()
  const user = openChat(async () => Response.json({}), async (_, init) => {
    if (init.method === 'GET') return Response.json(unsetTests)
    const body = JSON.parse(String(init.body))
    saves(body)
    if (saves.mock.calls.length === 1)
      return Response.json({ error: { message: '저장 실패' } }, { status: 422 })
    return Response.json({ ...body, configured: true, suggestion: null })
  })
  const dialog = await addProject(user)
  const command = await dialog.findByLabelText('테스트 명령 (선택)')
  expect(command).toHaveValue('npm test')
  await user.click(dialog.getByText('자세히'))
  expect(dialog.getByLabelText('반장 AI')).toHaveValue('sonnet')
  await user.selectOptions(dialog.getByLabelText('반장 AI'), 'opus')
  await user.selectOptions(dialog.getByLabelText('일꾼 AI'), 'codex')
  await user.clear(command)
  expect(dialog.getByText('추가')).toBeDisabled()
  expect(dialog.getByRole('alert')).toHaveTextContent('테스트 명령')
  await user.type(command, 'npm run check')
  await user.click(dialog.getByText('추가'))
  await dialog.findByText(/저장 실패/)
  expect(command).toHaveValue('npm run check')
  expect(useChat.getState().projects).toEqual([])
  await user.click(dialog.getByText('추가'))
  const defaults = { lead: { kind: 'claude', model: 'opus' }, worker: { kind: 'codex' } }
  await waitFor(() => expect(currentChat()).toMatchObject({ repo: '/work/sample', ...defaults }))
  expect(saves).toHaveBeenLastCalledWith({ repo: '/work/sample', command: 'npm run check', setup: 'npm ci' })
  cleanup()
  const id = currentChat().id
  updateConversation(id, {
    lead: { kind: 'codex' }, worker: { kind: 'claude', model: 'haiku' },
    auto: false, messages: [{ role: 'user', text: '첫 작업', cards: [] }],
  }, true)
  await useChat.persist.rehydrate()
  newConversation('/work/sample')
  expect(currentChat()).toMatchObject({ ...defaults, auto: false, messages: [] })
  deleteConversation(id)
  deleteConversation(currentChat().id)
  expect(useChat.getState().projectAgents['/work/sample']).toEqual(defaults)
  removeProject('/work/sample')
  expect(useChat.getState().projectAgents).toEqual({})
})

test('폴더를 바꾸면 이전 입력은 사라지고 저장된 테스트를 비워도 저장 요청을 보내지 않습니다', async () => {
  const saves = vi.fn()
  const user = openChat(async () => Response.json({}), async (url, init) => {
    if (init.method === 'POST') saves()
    const repo = url.searchParams.get('repo')
    return Response.json(repo === '/next'
      ? { repo, configured: true, command: 'pytest', setup: null, suggestion: null }
      : unsetTests)
  })
  const dialog = await addProject(user)
  await user.type(await dialog.findByLabelText('테스트 명령 (선택)'), ' old')
  vi.spyOn(window.banjang, 'chooseFolder').mockResolvedValueOnce('/next')
  await user.click(dialog.getByText('바꾸기'))
  const next = await screen.findByDisplayValue('pytest')
  expect(screen.getByLabelText('준비 명령 (선택)')).toHaveValue('')
  expect(screen.getByText(/저장된 설정을 유지합니다/)).toBeVisible()
  await user.clear(next)
  await user.click(screen.getByRole('button', { name: '추가' }))
  await waitFor(() => expect(currentChat().repo).toBe('/next'))
  expect(useChat.getState().projects).toEqual(['/next'])
  expect(saves).not.toHaveBeenCalled()
})

test('Git 저장소가 아니면 대화만 가능하다고 안내하고 추가합니다', async () => {
  const user = openChat(async () => Response.json({}), async () =>
    Response.json({ error: { message: 'Git 저장소 폴더를 골라 주세요.' } }, { status: 422 }))
  const dialog = await addProject(user)
  await dialog.findByText(/대화만 할 수 있습니다/)
  expect(dialog.queryByText(/기준 브랜치/)).toBeNull()
  expect(dialog.queryByRole('textbox')).toBeNull()
  await user.click(dialog.getByText('추가'))
  await waitFor(() => expect(currentChat().repo).toBe('/work/sample'))
})

test('기본 AI가 없거나 잘못된 기존 기록에서도 프로젝트와 대화를 복원합니다', async () => {
  updateConversation(currentChat().id, { repo: '/old', lead: { kind: 'codex' } })
  const { projects, conversations, activeId } = useChat.getState()
  for (const projectAgents of [undefined, { '/old': { lead: null, worker: 1 } }]) {
    const state = { projects, conversations, activeId, projectAgents }
    localStorage.setItem('banjang-chats', JSON.stringify({ state, version: 0 }))
    await useChat.persist.rehydrate()
    expect(useChat.getState()).toMatchObject({ projects, activeId, projectAgents: {} })
    expect(currentChat()).toMatchObject({ repo: '/old', lead: { kind: 'codex' } })
  }
})

test('조회 실패 후 재시도하며 저장 중에는 중복 제출과 Esc 닫기를 막습니다', async () => {
  let reads = 0
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const save = vi.fn()
  const user = openChat(async () => Response.json({}), async (_, init) => {
    if (init.method === 'POST') {
      save()
      return pending
    }
    if (++reads === 1) return Response.json({ error: { message: '조회 실패' } }, { status: 500 })
    return Response.json(unsetTests)
  })
  const dialog = await addProject(user)
  await dialog.findByText(/조회 실패/)
  expect(dialog.getByText('추가')).toBeEnabled()
  await user.click(dialog.getByText('다시 시도'))
  await dialog.findByDisplayValue('npm test')
  const modal = screen.getByRole('dialog', { name: '프로젝트 추가' })
  await user.click(dialog.getByText('추가'))
  await dialog.findByText('저장 중…')
  expect(dialog.getByText('취소')).toBeDisabled()
  fireEvent.submit(modal.querySelector('form')!)
  fireEvent(modal, new Event('cancel', { cancelable: true }))
  expect(modal).toBeVisible()
  expect(useChat.getState().projects).toEqual([])
  finish(Response.json({ ...unsetTests, configured: true, command: 'npm test', setup: 'npm ci', suggestion: null }))
  await waitFor(() => expect(currentChat().repo).toBe('/work/sample'))
  expect(save).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(screen.getByLabelText('메시지')).toHaveFocus())
})

test('로그인 확인 중에는 도움말 자리에 상태를 표시하고 확인 후 도움말로 돌아옵니다', async () => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  openChat(async () => Response.json({}), undefined, pending)
  const chat = chatArea()
  const help = '일꾼에게 맡기기 전에 확인해요'
  const status = await chat.findByText('반장 로그인을 확인하고 있습니다.')
  const line = status.closest('p')
  expect(status).toHaveAttribute('role', 'status')
  expect(chat.queryByText(help)).toBeNull()

  finish(Response.json({
    billing_mode: 'subscription',
    agents: [{ agent: currentChat().lead.kind, method: 'subscription', detail: '' }],
  }))
  expect(await chat.findByText(help)).toBe(line)
  expect(line).not.toHaveAttribute('role', 'status')
  expect(status).not.toBeInTheDocument()
})

test('로그인 확인 중에도 프로젝트 추가 후 Enter를 누르면 폴더 선택창이 다시 열리지 않습니다', async () => {
  const user = openChat(async () => Response.json({}), undefined, new Promise<Response>(() => undefined))
  const choose = vi.spyOn(window.banjang, 'chooseFolder')
  const dialog = await addProject(user)
  await waitFor(() => expect(dialog.getByText('추가')).toBeEnabled())
  await user.click(dialog.getByText('추가'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByText('반장 로그인을 확인하고 있습니다.')).toBeVisible()
  expect(screen.getByLabelText('메시지')).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(choose).toHaveBeenCalledTimes(1)
})

test('조회 중 기존 프로젝트로 바꾸면 이전 응답이 도착해도 창을 다시 열지 않습니다', async () => {
  newConversation('/existing')
  const existing = currentChat().id
  newConversation('')
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const user = openChat(async () => Response.json({}), async url =>
    url.searchParams.get('repo') === '/work/sample' ? pending : Response.json(unsetTests))
  const dialog = await addProject(user)
  expect(dialog.getByText('추가')).toBeDisabled()
  vi.spyOn(window.banjang, 'chooseFolder').mockResolvedValueOnce('/existing')
  await user.click(dialog.getByText('바꾸기'))
  await waitFor(() => expect(currentChat().id).toBe(existing))
  await waitFor(() => expect(screen.getByLabelText('메시지')).toHaveFocus())
  finish(Response.json(unsetTests))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(useChat.getState().projects).toEqual(['/existing'])
})

async function openDocument(content: string, draft = '', execution = false, pending = false) {
  updateConversation(currentChat().id, { repo: execution ? '/other' : run.repo })
  const sent = vi.fn()
  const read = vi.fn()
  const user = setup(async path => {
    if (path === '/api/chat') sent()
    if (path.endsWith('/runs')) return Response.json(execution ? [run] : [])
    if (path.endsWith('/abc')) return Response.json({
      run, state: 'implementing', attempt: 1, events: [mergeEvents[0]],
    })
    const base = { branch: 'main', truncated: false }
    if (path.endsWith('/files')) return Response.json({
      ...base, files: ['one.MD', 'two.Markdown', 'code.ts'],
    })
    if (path.endsWith('/changes')) return Response.json({ ...base, changes: [
      { path: 'one.MD', status: 'modified', additions: 1, deletions: 0, old_path: null },
    ] })
    if (path.endsWith('/file')) read()
    return Response.json({ ...base, content, reason: null })
  }, 'subscription', !execution, undefined, pending ? new Promise<Response>(() => {}) : undefined)
  if (draft) fireEvent.change(screen.getByLabelText('메시지'), { target: { value: draft } })
  const panel = await openPanel(user)
  await user.click(panel.getByRole('tab', { name: '파일' }))
  if (execution) await waitFor(() => expect(panel.getByLabelText('보는 곳')).toHaveValue(run.id))
  await user.click(await panel.findByText('one.MD'))
  await screen.findByText('이 문서 고쳐 줘', {}, { timeout: 3000 })
  return { user, sent, read }
}

function selectParagraph() {
  const paragraph = document.querySelector('.document p')!
  const selection = window.getSelection()!
  selection.setBaseAndExtent(paragraph.lastChild!, paragraph.lastChild!.textContent!.length,
    paragraph.firstChild!, 0)
  fireEvent(document, new Event('selectionchange'))
}

test('문서의 표와 체크 목록을 그리며 HTML과 링크 이동, 그림 요청을 차단합니다', async () => {
  const { user } = await openDocument([
    '# 설명', '| 이름 |\n| --- |\n| 자료 |', '- [x] 완료',
    '[참고](https://example.org) ![구조](https://example.org/a.png)',
    '<script>danger()</script>', '<img src="https://example.org/b.png">',
  ].join('\n\n'))
  expect(screen.getByRole('heading', { name: '설명' })).toHaveAttribute('data-line', '1')
  expect(screen.getByRole('table')).toHaveTextContent('자료')
  expect(screen.getByRole('checkbox')).toBeChecked()
  expect(screen.getByText('참고')).toHaveAttribute('title', 'https://example.org')
  expect(screen.getByText('그림: 구조')).toBeVisible()
  expect(document.querySelector('.document :is(script, img, [href])')).toBeNull()
  expect(screen.getByText('완성 모습')).toHaveAttribute('aria-pressed', 'true')
  await user.click(screen.getByText('원문'))
  expect(screen.getByText('원문')).toHaveAttribute('aria-pressed', 'true')
  expect(await screen.findByText(/^# 설명/)).toBeVisible()
  expect(screen.queryByText('고칠 부분을 드래그해 보세요.')).toBeNull()
  await user.click(screen.getByText('완성 모습'))
  expect(screen.getByRole('table')).toBeVisible()
  const panel = await openPanel(user)
  await user.click(await panel.findByText('code.ts'))
  expect(await screen.findByText(/^# 설명/)).toBeVisible()
  expect(screen.queryByText('완성 모습')).toBeNull()
  const changes = await openPanel(user)
  await user.click(changes.getByRole('tab', { name: '변경' }))
  await user.click(await changes.findByText('one.MD'))
  await waitFor(() => expect(screen.getByText(/^# 설명/).tagName).toBe('DIV'))
  expect(screen.queryByText('완성 모습')).toBeNull()
})

test('거꾸로 고른 글의 시작 줄과 요청을 기존 초안에 붙이고 전송하지 않습니다', async () => {
  const { user, sent } = await openDocument('# 제목\n\n첫 줄\n둘째 줄', '초안')
  selectParagraph()
  await user.click(screen.getByText('여기 고쳐 줘'))
  const input = screen.getByLabelText('어떻게 고칠까요?')
  expect(input).toHaveFocus()
  expect(input).toHaveAttribute('maxlength', '2000')
  expect(screen.getByText('대화에 넣기')).toBeDisabled()
  await user.type(input, '줄여 주세요')
  await user.click(screen.getByText('대화에 넣기'))
  expect(screen.getByLabelText('메시지')).toHaveValue(
    '초안\n\n`one.MD` 문서에서 아래 부분을 고쳐 주세요. (3번째 줄 근처)\n\n> 첫 줄\n> 둘째 줄\n\n요청: 줄여 주세요')
  expect(screen.getByLabelText('메시지')).toHaveFocus()
  expect(sent).not.toHaveBeenCalled()
})

test('전송이 막혀도 선택 해제 후 문서 전체 요청을 넣고 입력창으로 돌아갑니다', async () => {
  const { user, sent } = await openDocument('본문', '', false, true)
  selectParagraph()
  expect(screen.getByText('여기 고쳐 줘')).toBeVisible()
  window.getSelection()!.removeAllRanges()
  fireEvent(document, new Event('selectionchange'))
  await user.click(screen.getByText('이 문서 고쳐 줘'))
  await user.type(screen.getByLabelText('어떻게 고칠까요?'), '교정')
  await user.click(screen.getByText('대화에 넣기'))
  expect(screen.getByLabelText('메시지')).toHaveValue('`one.MD` 문서를 고쳐 주세요.\n\n요청: 교정')
  expect(screen.getByLabelText('메시지')).toHaveFocus()
  expect(screen.getByRole('button', { name: '전송' })).toBeDisabled()
  expect(sent).not.toHaveBeenCalled()
})

test('합친 초안이 8000자를 넘으면 두 입력을 유지합니다', async () => {
  const draft = '가'.repeat(7990)
  const { user } = await openDocument('', draft)
  expect(screen.getByText('내용이 없는 문서입니다.')).toBeVisible()
  await user.click(screen.getByText('이 문서 고쳐 줘'))
  await user.type(screen.getByLabelText('어떻게 고칠까요?'), '작성')
  await user.click(screen.getByText('대화에 넣기'))
  expect(screen.getByText('대화 입력창에 쓰던 글이 길어 넣을 수 없습니다.')).toBeVisible()
  expect(screen.getByLabelText('어떻게 고칠까요?')).toHaveValue('작성')
  expect(screen.getByLabelText('메시지')).toHaveValue(draft)
})

test('선택문은 코드 포인트 2000개까지만 인용합니다', async () => {
  const quote = '가'.repeat(1999) + '🌱'
  const { user } = await openDocument(quote + '끝')
  selectParagraph()
  await user.click(screen.getByText('여기 고쳐 줘'))
  await user.type(screen.getByLabelText('어떻게 고칠까요?'), '교정')
  await user.click(screen.getByText('대화에 넣기'))
  expect((screen.getByLabelText('메시지') as HTMLTextAreaElement).value).toContain('> ' + quote + '…\n\n')
})

test('작업 폴더 및 다른 프로젝트 원본에서는 요청을 막습니다', async () => {
  const { user } = await openDocument('본문', '', true)
  expect(screen.getByLabelText('메시지')).not.toBeVisible()
  expect(screen.getByRole('button', { name: '대화로 돌아가기' })).toBeVisible()
  expect(screen.queryByLabelText('파일 닫기')).toBeNull()
  expect(screen.getByText('이 문서 고쳐 줘')).toBeDisabled()
  expect(screen.getByText('작업 중인 문서입니다. 먼저 승인하거나 거절한 뒤 프로젝트 원본에서 요청해 주세요.')).toBeVisible()
  const panel = await openPanel(user)
  await user.selectOptions(panel.getByLabelText('보는 곳'), '프로젝트 원본')
  await user.click(await panel.findByText('one.MD'))
  expect(await screen.findByText('이 프로젝트의 대화를 연 뒤 요청해 주세요.')).toBeVisible()
  expect(screen.getByText('이 문서 고쳐 줘')).toBeDisabled()
})

test('조합 중에는 닫지 않고 취소와 Esc는 버튼으로 돌아갑니다', async () => {
  const { user } = await openDocument('본문')
  const button = screen.getByText('이 문서 고쳐 줘')
  for (const escape of [true, false]) {
    await user.click(button)
    const input = screen.getByLabelText('어떻게 고칠까요?')
    await user.type(input, '수정')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
    expect(input).toHaveFocus()
    if (escape) await user.keyboard('{Escape}')
    else await user.click(screen.getByText('취소'))
    expect(button).toHaveFocus()
  }
})

test('새로고침은 요청을 유지하고 다른 문서는 완성 모습부터 다시 엽니다', async () => {
  const { user, read } = await openDocument('# 제목')
  await user.click(screen.getByText('원문'))
  await user.click(await screen.findByText('이 문서 고쳐 줘'))
  await user.type(screen.getByLabelText('어떻게 고칠까요?'), '수정')
  const count = read.mock.calls.length
  await user.click(within(screen.getByRole('main')).getByLabelText('새로고침'))
  await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(count))
  expect(screen.getByLabelText('어떻게 고칠까요?')).toHaveValue('수정')
  await user.click(await (await openPanel(user)).findByText('two.Markdown'))
  expect(await screen.findByRole('heading', { name: '제목' })).toBeVisible()
  expect(screen.queryByLabelText('어떻게 고칠까요?')).toBeNull()
})

test('20만 자를 넘는 문서는 원문만 표시합니다', async () => {
  await openDocument('가'.repeat(200001))
  expect(screen.getByText('문서가 길어 원문으로 표시합니다.')).toBeVisible()
  expect(screen.queryByText('완성 모습')).toBeNull()
  expect(document.querySelector('pre')?.textContent).toHaveLength(200001)
})

test('가운데 폭 840px에서 두 화면을 유지하고 부족할 때만 작업 패널을 닫습니다', async () => {
  vi.stubGlobal('innerWidth', 1476)
  try {
    const { user } = await openDocument('본문')
    const message = screen.getByLabelText('메시지')
    const close = screen.getByLabelText('파일 닫기')
    expect(message).toBeVisible()
    expect(close).toBeVisible()
    expect(screen.getByLabelText('작업 패널 닫기')).toBeVisible()
    await user.click(screen.getByText('이 문서 고쳐 줘'))
    await user.type(screen.getByLabelText('어떻게 고칠까요?'), '수정')
    await user.click(screen.getByText('대화에 넣기'))
    expect(message).toHaveFocus()
    expect(message).toHaveValue('`one.MD` 문서를 고쳐 주세요.\n\n요청: 수정')
    expect(screen.queryByLabelText('어떻게 고칠까요?')).toBeNull()
    expect(close).toBeVisible()
    vi.stubGlobal('innerWidth', 1475)
    fireEvent(window, new Event('resize'))
    expect(close).not.toBeVisible()
    await user.click(screen.getByLabelText('접기 프로젝트 목록'))
    expect(close).toBeVisible()
    await user.click(screen.getByLabelText('펼치기 프로젝트 목록'))
    expect(close).not.toBeVisible()
    const panel = await openPanel(user)
    await user.click(panel.getByText('code.ts'))
    expect(screen.getByLabelText('작업 패널 열기')).toBeVisible()
    expect(await screen.findByText('본문')).toBeVisible()
    expect(message).toBeVisible()
    await openPanel(user)
    expect(message).not.toBeVisible()
    await user.click(screen.getByLabelText('작업 패널 닫기'))
    expect(message).toBeVisible()
    await user.click(screen.getByLabelText('파일 닫기'))
    expect(message).toHaveFocus()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('좁은 화면에서 대화와 파일 전환 후에도 초안과 원문 보기와 요청을 유지합니다', async () => {
  const { user } = await openDocument('내용', '쓰던 글')
  const main = within(screen.getByRole('main'))
  const chat = main.getByRole('button', { name: '대화' })
  const file = main.getByRole('button', { name: '파일' })
  const message = screen.getByLabelText('메시지')
  expect(file).toHaveAttribute('aria-pressed', 'true')
  expect(message).not.toBeVisible()
  await user.click(screen.getByText('원문'))
  await user.click(await screen.findByText('이 문서 고쳐 줘'))
  const input = screen.getByLabelText('어떻게 고칠까요?')
  await user.type(input, '정리')
  await user.click(chat)
  expect(chat).toHaveAttribute('aria-pressed', 'true')
  expect(message).toBeVisible()
  expect(message).toHaveValue('쓰던 글')
  expect(input).not.toBeVisible()
  await user.click(file)
  expect(input).toBeVisible()
  expect(input).toHaveValue('정리')
  expect(screen.getByText('원문')).toHaveAttribute('aria-pressed', 'true')
  await user.click(screen.getByText('대화에 넣기'))
  expect(message).toHaveFocus()
  expect(chat).toHaveAttribute('aria-pressed', 'true')
  await user.click(file)
  expect(screen.queryByLabelText('어떻게 고칠까요?')).toBeNull()
  expect(screen.getByLabelText('파일 닫기')).toBeVisible()
})

test('답변이 도착해도 작성 중인 문서 요청에 포커스를 유지합니다', async () => {
  vi.stubGlobal('innerWidth', 1500)
  try {
    updateConversation(currentChat().id, { repo: '/work/sample' })
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const user = setup(async path => {
      if (path === '/api/chat') return pending
      if (path.endsWith('/files')) return Response.json({ files: ['note.md'], branch: 'main' })
      if (path.endsWith('/file')) return Response.json({ content: '본문', branch: 'main' })
      return Response.json([])
    }, 'subscription', true)
    await user.type(screen.getByLabelText('메시지'), '질문')
    await waitFor(() => expect(screen.getByLabelText('전송')).toBeEnabled())
    await user.click(screen.getByLabelText('전송'))
    await screen.findByText('반장 생각 중…')
    const panel = await openPanel(user)
    await user.click(panel.getByRole('tab', { name: '파일' }))
    await user.click(await panel.findByText('note.md'))
    await user.click(await screen.findByText('이 문서 고쳐 줘'))
    const input = screen.getByLabelText('어떻게 고칠까요?')
    await user.type(input, '작성')
    finish(Response.json({ reply: '답변 도착', tasks: [] }))
    await screen.findByText('답변 도착')
    await waitFor(() => expect(screen.queryByText('반장 생각 중…')).toBeNull())
    expect(input).toHaveFocus()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('대화 제목은 조합 중 키를 무시하고 취소하거나 한 번만 저장합니다', async () => {
  const user = openChat(async () => Response.json({ reply: '응답', tasks: [] }))
  const button = () => screen.getByLabelText('열기 대화 새 대화')
  await user.dblClick(button())
  const input = screen.getByLabelText('대화 이름') as HTMLInputElement
  expect(input).toHaveFocus()
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])
  fireEvent.change(input, { target: { value: '취소할 제목' } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
  expect(input).toHaveFocus()
  await user.keyboard('{Escape}')
  expect(button()).toHaveFocus()
  await user.dblClick(button())
  await user.keyboard('{Enter}')
  expect(currentChat().customTitle).toBeUndefined()
  await user.click(screen.getByLabelText('이름 바꾸기 대화 새 대화'))
  const title = '가'.repeat(39) + '🌱'
  fireEvent.change(screen.getByLabelText('대화 이름'), { target: { value: '  ' + title + '끝 ' } })
  const changed = vi.fn()
  const unsubscribe = useChat.subscribe(changed)
  await user.keyboard('{Enter}')
  unsubscribe()
  expect(changed).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('열기 대화 ' + title)).toHaveFocus()
  await user.type(screen.getByLabelText('메시지'), '첫 질문')
  await waitFor(() => expect(screen.getByLabelText('전송')).toBeEnabled())
  await user.click(screen.getByLabelText('전송'))
  await screen.findByText('응답')
  expect(currentChat().title).toBe(title)
  cleanup()
  await useChat.persist.rehydrate()
  expect(currentChat().title).toBe(title)
  newConversation()
  expect(currentChat().title).toBe('새 대화')
  expect(currentChat().customTitle).toBeUndefined()
})

test('포커스를 옮겨 이름을 저장해도 순서와 시각은 유지하고 비우면 첫 메시지를 씁니다', async () => {
  updateConversation(currentChat().id, { messages: [{ role: 'user', text: '자동 제목', cards: [] }] })
  newConversation()
  const order = () => useChat.getState().conversations.map(item => [item.id, item.updatedAt])
  const before = order()
  const user = openChat(async () => Response.json({}))
  await user.click(screen.getByLabelText('이름 바꾸기 대화 자동 제목'))
  fireEvent.change(screen.getByLabelText('대화 이름'), { target: { value: '  직접 지정  ' } })
  const search = screen.getByLabelText('프로젝트와 대화 검색')
  await user.click(search)
  expect(search).toHaveFocus()
  expect(order()).toEqual(before)
  await user.type(search, '직접')
  expect(screen.getByLabelText('열기 대화 직접 지정')).toBeVisible()
  await user.clear(search)
  await user.click(screen.getByLabelText('이름 바꾸기 대화 직접 지정'))
  await user.clear(screen.getByLabelText('대화 이름'))
  await user.keyboard('{Enter}')
  expect(screen.getByLabelText('열기 대화 자동 제목')).toHaveFocus()
  expect(order()).toEqual(before)
})

test('이전 저장 형식의 지정 제목을 복원하고 잘못된 이름은 무시합니다', async () => {
  const saved = { ...currentChat(), customTitle: '  첫 줄\n다음 줄  ',
    messages: [{ role: 'user', text: '기본 제목', cards: [] }] }
  useChat.persist.clearStorage()
  localStorage.setItem('banjang-chat', JSON.stringify({ state: saved }))
  await useChat.persist.rehydrate()
  expect(currentChat().title).toBe('첫 줄 다음 줄')
  const state = { conversations: [{ ...currentChat(), customTitle: 42 }] }
  localStorage.setItem('banjang-chats', JSON.stringify({ state, version: 0 }))
  await useChat.persist.rehydrate()
  expect(currentChat().title).toBe('기본 제목')
  expect(currentChat().customTitle).toBeUndefined()
})

test('안전모 로고는 장식으로 표시하고 제품명은 반장으로 유지합니다', () => {
  openChat(async () => Response.json({}))
  const name = screen.getByText('반장', { selector: 'aside strong' })
  expect(name).toBeVisible()
  const logo = within(name).getByAltText('')
  expect(logo).toBeVisible()
  expect(logo).toHaveAttribute('aria-hidden', 'true')
})

test('부르는 이름은 조합이 끝난 뒤 저장하고 제품 이름과 구분합니다', async () => {
  const user = openChat(async () => Response.json({}))
  await user.click(screen.getByRole('button', { name: '설정' }))
  await user.click(screen.getByRole('tab', { name: '화면' }))
  const lead = screen.getByLabelText('반장 이름')
  await user.click(lead)
  fireEvent.change(lead, { target: { value: '  대장  ' } })
  fireEvent.keyDown(lead, { key: 'Enter', isComposing: true })
  expect(lead).toHaveFocus()
  expect(useNames.getState()).toEqual(defaults)
  await user.keyboard('{Enter}')
  expect(readNames().lead).toBe('대장')
  expect(screen.getByText('반장', { selector: 'strong' })).toBeVisible()
  const worker = screen.getByLabelText('일꾼 이름')
  await user.clear(worker)
  await user.type(worker, '대장')
  await user.tab()
  expect(screen.getByRole('alert')).toHaveTextContent('두 이름을 다르게 정해 주세요.')
  expect(readNames().worker).toBe('일꾼')
  await user.clear(worker)
  await user.type(worker, '😀123456789끝')
  await user.tab()
  expect(readNames()).toEqual({ lead: '대장', worker: '😀123456789' })
  await user.click(screen.getByText('대화로 돌아가기'))
  const chat = within(screen.getByRole('region', { name: '대장 대화' }))
  expect(chat.getByText('😀123456789에게 맡기기 전에 확인해요')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '설정' }))
  await user.clear(screen.getByLabelText('일꾼 이름'))
  await user.tab()
  expect(readNames().worker).toBe('일꾼')
  await user.click(screen.getByText('기본 이름으로 되돌리기'))
  expect(readNames()).toEqual(defaults)
  expect(useNames.getState()).toEqual(defaults)
})

test('손상된 이름은 무시하고 저장소 오류가 나도 현재 창의 선택은 유지합니다', () => {
  localStorage.setItem('banjang-names', '{"lead":42,"worker":"작가"}')
  expect(readNames()).toEqual(defaults)
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw Error() })
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error() })
  try {
    expect(readNames()).toEqual(defaults)
    expect(saveNames({ lead: '  진행\n담당 ', worker: '작가' })).toBe(true)
    expect(useNames.getState()).toEqual({ lead: '진행 담당', worker: '작가' })
  } finally {
    read.mockRestore()
    write.mockRestore()
  }
})

test('환영 화면과 아래 폴더 버튼은 추가 창을 공유하고 취소하면 누른 곳으로 돌아갑니다', async () => {
  const send = vi.fn(async () => Response.json({}))
  const user = openChat(send)
  expect(screen.getByText('무엇을 도와드릴까요?')).toBeVisible()
  await user.click(screen.getByText('그냥 대화하기'))
  const input = screen.getByLabelText('메시지') as HTMLTextAreaElement
  expect(input).toHaveFocus()
  const pick = screen.getByText('프로젝트 폴더 고르기')
  vi.spyOn(window.banjang, 'chooseFolder').mockResolvedValueOnce(null)
  await user.click(pick)
  await waitFor(() => expect(pick).toHaveFocus())
  await user.click(pick)
  const dialog = within(await screen.findByRole('dialog', { name: '프로젝트 추가' }))
  await user.click(dialog.getByText('취소'))
  expect(pick).toHaveFocus()
  await user.click(screen.getByText('글 다듬기'))
  expect(input).toHaveValue('이 글을 읽기 쉽게 다듬어 줘: ')
  expect(input).toHaveFocus()
  expect(input.selectionStart).toBe(input.value.length)
  expect(screen.queryByText('아이디어 정리하기')).toBeNull()
  await user.clear(input)
  await user.click(screen.getByText('폴더 고르기 (선택)'))
  await confirmProject(user)
  expect(screen.queryByText('무엇을 도와드릴까요?')).toBeNull()
  await user.click(await screen.findByText('기능 추가하기'))
  expect(input).toHaveValue('이런 기능을 추가해 줘: ')
  expect(input.selectionStart).toBe(input.value.length)
  expect(screen.queryByText('오류 고치기')).toBeNull()
  expect(send).not.toHaveBeenCalled()
})

test.each([true, undefined])('저장된 시작 설정이 %s이면 바로 시작을 복원합니다', async auto => {
  const state = { ...useChat.getState(), conversations: [{ ...currentChat(), auto }] }
  localStorage.setItem('banjang-chats', JSON.stringify({ state, version: 0 }))
  await useChat.persist.rehydrate()
  expect(currentChat().auto).toBe(true)
  newConversation('/new')
  expect(currentChat().auto).toBe(true)
})

test('첫 대화에서는 작업 하나도 확인을 기다리고 계획을 자동 전송하지 않습니다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const sent = vi.fn(async (path: string) => path === '/api/chat'
    ? Response.json({ reply: '제안', tasks: [{ id: 'one', task: '점검' }] })
    : Response.json({ runs: [] }))
  const user = openChat(sent)
  expect(screen.getByText('물어보고 시작')).toHaveAttribute('aria-pressed', 'true')
  await sendChatMessage(user, '점검해 줘')
  expect(await screen.findByText('내용을 확인하고 시작해 주세요.')).toBeVisible()
  expect(within(screen.getByRole('article')).getByText('시작')).toBeEnabled()
  expect(sent.mock.calls.map(([path]) => path)).toEqual(['/api/chat'])
})

test('AI 설정 안에서 두 역할을 변경하고 닫을 때마다 포커스가 돌아옵니다', async () => {
  const user = openChat(async () => Response.json({}))
  const trigger = screen.getByRole('button', { name: /^AI 설정/ })
  await user.click(trigger)
  const modal = screen.getByRole('dialog', { name: 'AI 설정' })
  for (const role of ['반장', '일꾼']) {
    const button = within(modal).getByRole('button', { name: new RegExp(role + ' AI') })
    await user.click(button)
    await user.click(screen.getByRole('radio', { name: 'Codex' }))
    const apply = screen.getByRole('button', { name: '적용' })
    await waitFor(() => expect(apply).toBeEnabled())
    await user.click(apply)
    expect(button).toHaveFocus()
    expect(button).toHaveTextContent('codex')
  }
  expect(currentChat()).toMatchObject({ lead: { kind: 'codex' }, worker: { kind: 'codex' } })
  fireEvent(modal, new Event('cancel', { cancelable: true }))
  expect(trigger).toHaveFocus()
  await user.click(trigger)
  fireEvent.click(screen.getByRole('dialog', { name: 'AI 설정' }))
  expect(trigger).toHaveFocus()
})

test('접힌 프로젝트 설정에서도 제안된 준비 명령을 보여 주고 기본 AI와 함께 저장합니다', async () => {
  const save = vi.fn()
  const user = openChat(async () => Response.json({}), async (_, init) => {
    if (init.method === 'GET') return Response.json(unsetTests)
    save(JSON.parse(String(init.body)))
    return Response.json({ ...unsetTests, ...unsetTests.suggestion, configured: true, suggestion: null })
  })
  const dialog = await addProject(user)
  const command = await dialog.findByDisplayValue('npm test')
  await waitFor(() => expect(command).toHaveFocus())
  expect(dialog.getByText('자세히')).toHaveAttribute('aria-expanded', 'false')
  expect(dialog.getByText('npm ci')).toBeVisible()
  expect(dialog.getByLabelText('반장 AI')).not.toBeVisible()
  await user.clear(command)
  expect(dialog.getByText('자세히')).toHaveAttribute('aria-expanded', 'true')
  expect(dialog.getByRole('alert')).toHaveTextContent('테스트 명령')
  await user.type(command, 'npm test')
  await user.click(dialog.getByText('자세히'))
  expect(dialog.getByText('자세히')).toHaveAttribute('aria-expanded', 'false')
  await user.click(dialog.getByText('추가'))
  await waitFor(() => expect(currentChat().repo).toBe(unsetTests.repo))
  expect(save).toHaveBeenCalledWith(expect.objectContaining(unsetTests.suggestion))
  const agent = { kind: 'claude', model: 'sonnet' }
  expect(currentChat()).toMatchObject({ lead: agent, worker: agent })
})

test('구독 로그인이 필요한 기본 AI가 있으면 자세히를 엽니다', async () => {
  const user = openChat(async () => Response.json({}), undefined, Promise.resolve(Response.json({
    billing_mode: 'subscription',
    agents: [{ agent: 'claude', method: 'not_logged_in', detail: '' }],
  })))
  expect(await screen.findByRole('button', { name: /AI 설정.*구독 로그인 필요/ })).toBeVisible()
  const dialog = await addProject(user)
  await waitFor(() => expect(dialog.getByText('자세히')).toHaveAttribute('aria-expanded', 'true'))
  expect(dialog.getByLabelText('일꾼 AI')).toBeVisible()
})

const revisionEvents = [
  { seq: 4, type: 'state_changed', payload: { from: 'awaiting_approval', to: 'implementing', reason: '줄바꿈' } },
  { seq: 5, type: 'state_changed', payload: {
    from: 'testing', to: 'awaiting_approval', revision_failed: true, reason: '테스트 실행 실패',
  } },
]

test('상세 의견 입력과 조합, 실패 복구, 새 변경을 읽기 전 승인 제한', async () => {
  const requests = vi.fn()
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const user = setup(async (path, init) => {
    if (path.endsWith('/runs')) return Response.json([run])
    if (path.endsWith('/revise')) {
      requests(JSON.parse(String(init.body)))
      if (requests.mock.calls.length === 1)
        return Response.json({ error: { message: '로그인 필요' } }, { status: 409 })
      return Response.json({ id: run.id, state: 'implementing' })
    }
    const revised = requests.mock.calls.length > 1
    if (path.endsWith('/diff')) {
      if (revised) await pending
      return Response.json({ diff: revised ? '새 변경' : '옛 변경' })
    }
    return Response.json({ run, state: 'awaiting_approval', attempt: revised ? 2 : 1,
      events: revised ? revisionEvents : [] })
  })
  await user.click(await screen.findByRole('tab', { name: '변경' }))
  await screen.findByText('옛 변경')
  const trigger = screen.getByRole('button', { name: '고칠 점 말하기' })
  const approve = () => screen.getByRole('button', { name: '승인하고 병합하기' })
  await user.click(trigger)
  expect(approve()).toBeDisabled()
  expect(screen.getByText('다시 맡기기')).toBeDisabled()
  await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus()
  await user.click(trigger)
  const input = screen.getByLabelText('어떤 점을 고칠까요?')
  expect(input).toHaveAttribute('maxlength', '4000')
  await user.type(input, '줄바꿈{Enter}유지')
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, isComposing: true })
  expect(requests).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
  expect(await screen.findByRole('alert')).toHaveTextContent('로그인 필요')
  expect(input).toHaveValue('줄바꿈\n유지')
  await user.click(screen.getByText('다시 맡기기'))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('테스트 실행 실패'))
  expect(requests).toHaveBeenLastCalledWith({ feedback: '줄바꿈\n유지' })
  expect(approve()).toBeDisabled()
  expect(screen.queryByText('옛 변경')).toBeNull()
  finish()
  await screen.findByText('새 변경')
  expect(approve()).toBeEnabled()
  await user.click(screen.getByRole('tab', { name: '기록' }))
  expect(screen.getByText('사용자 의견')).toBeVisible()
})

test('대화에서 고치는 동안 옛 결과를 보고하지 않고 다시 연 후에도 한 번만 보고한다', async () => {
  const reports = vi.fn()
  const agent = currentChat().worker
  updateConversation(currentChat().id, {
    repo: '/work/sample',
    messages: [
      { role: 'user', text: '시작', cards: [] },
      { role: 'assistant', text: '작업', dispatch: 'started', reported: true,
        cards: [{ id: 'one', task: '첫째', runId: run.id, agent },
          { id: 'two', task: '둘째', runId: 'other', agent }] },
      { role: 'user', kind: 'report', source: 1, text: '이전 보고', cards: [] },
      { role: 'assistant', text: '이전 요약', cards: [] },
    ],
  })
  let revised = false
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const reply = async (path: string, init: RequestInit) => {
    if (path.endsWith('/runs')) return Response.json([run, { ...run, id: 'other' }])
    if (path.endsWith('/chat')) {
      reports(JSON.parse(String(init.body)).messages.at(-1).text)
      return Response.json({ reply: '새 요약', tasks: [] })
    }
    if (path.endsWith('/revise')) {
      expect(JSON.parse(String(init.body))).toEqual({ feedback: '줄바꿈' })
      revised = true
      return Response.json({ id: run.id, state: 'implementing' })
    }
    const id = path.split('/').at(-1)
    const updated = revised && id === run.id
    if (updated) await pending
    return Response.json({ run: { ...run, id }, state: 'awaiting_approval',
      attempt: updated ? 2 : 1, events: updated ? revisionEvents : [] })
  }
  const user = setup(reply, 'subscription', true)
  await waitFor(() => expect(screen.getAllByText('고칠 점 말하기')).toHaveLength(2))
  await user.click(screen.getAllByText('고칠 점 말하기')[0])
  await user.type(screen.getByLabelText('어떤 점을 고칠까요?'), '줄바꿈')
  await user.click(screen.getByText('다시 맡기기'))
  await screen.findByText('작업 중…')
  expect(reports).not.toHaveBeenCalled()
  cleanup()
  await useChat.persist.rehydrate()
  setup(reply, 'subscription', true)
  finish()
  await screen.findByText('새 요약')
  expect(reports).toHaveBeenCalledWith(expect.stringContaining('테스트 실행 실패'))
  expect(reports.mock.calls[0][0]).not.toContain('other')
  expect(screen.getByText('의견대로 고치지 못했습니다. 지금까지 바뀐 내용은 남아 있습니다.')).toBeVisible()
  cleanup()
  await useChat.persist.rehydrate()
  setup(reply, 'subscription', true)
  await screen.findByText('의견대로 고치지 못했습니다. 지금까지 바뀐 내용은 남아 있습니다.')
  expect(reports).toHaveBeenCalledTimes(1)
})

test('같은 묶음에서 동시에 끝난 의견은 작업마다 한 번씩 보고한다', async () => {
  const agent = currentChat().worker
  const cards = ['one', 'two'].map(id => ({ id, runId: id, task: id, agent }))
  updateConversation(currentChat().id, {
    repo: '/work/sample',
    messages: [
      { role: 'user', text: '시작', cards: [] },
      { role: 'assistant', text: '계획', cards, dispatch: 'started', reported: true },
      { role: 'user', text: '첫 보고', cards: [], kind: 'report', source: 1 },
      { role: 'assistant', text: '첫 요약', cards: [] },
    ],
  })
  const reports: string[] = []
  setup(async (path, init) => {
    if (path.endsWith('/runs')) return Response.json(cards.map(({ id }) => ({ ...run, id })))
    if (path.endsWith('/chat')) {
      reports.push(JSON.parse(String(init.body)).messages.at(-1).text)
      return Response.json({ reply: '의견 요약 ' + reports.length, tasks: [] })
    }
    const id = path.split('/').at(-1)
    return Response.json({ run: { ...run, id }, state: 'awaiting_approval', attempt: 2,
      events: revisionEvents })
  }, 'subscription', true)
  await screen.findByText('의견 요약 2')
  expect(reports).toHaveLength(2)
  for (const card of cards)
    expect(reports.filter(text => text.includes('(' + card.id + ')'))).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: '고칠 점 말하기' })).toHaveLength(2)
})

test.each(['implementing', 'testing', 'reviewing'])('카드와 상세에서 %s 작업을 한 번만 멈춘다', async state => {
  seedCards()
  const sent = vi.fn()
  let stopped = false
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const user = setup(async (path, init) => {
    if (path === '/api/runs/old/stop') {
      sent(init.method, init.body)
      return pending
    }
    const old = { ...run, id: 'old', repo: '/work/sample', stopped }
    if (path === '/api/runs') return Response.json([old])
    return Response.json({ run: old, state, attempt: 1, events: [] })
  }, 'subscription', true)
  const card = within(await screen.findByRole('article', { name: 'one' }))
  const stop = await card.findByRole('button', { name: '작업 멈추기' })
  stop.focus()
  await user.keyboard('{Enter}{Enter}')
  expect(await card.findByRole('button', { name: '멈추는 중…' })).toBeDisabled()
  await user.click(card.getByRole('button', { name: '보기' }))
  await screen.findByRole('list', { name: '실행 단계' })
  const header = within(screen.getByRole('main').querySelector('header')!)
  expect(await header.findByRole('button', { name: '멈추는 중…' })).toBeDisabled()
  expect(sent).toHaveBeenCalledTimes(1)
  expect(sent).toHaveBeenCalledWith('POST', '{}')
  stopped = true
  finish(Response.json({ id: 'old', state }))
  expect(await header.findByRole('button', { name: '이어서 하기' })).toBeEnabled()
  expect(header.getByText('멈춤')).toBeVisible()
  expect(header.queryByText('작업 멈추기')).toBeNull()
})

test('멈추기 오류 후 다시 요청하고 승인 대기로 바뀌면 오류를 숨긴다', async () => {
  seedCards()
  let count = 0
  let state = 'implementing'
  const user = setup(async path => {
    if (path.endsWith('/stop')) {
      if (++count === 2) state = 'awaiting_approval'
      return Response.json({ error: { message: '멈추기 실패' } }, { status: 409 })
    }
    const old = { ...run, id: 'old', repo: '/work/sample' }
    if (path === '/api/runs') return Response.json([old])
    return Response.json({ run: old, state, attempt: 1, events: [] })
  }, 'subscription', true)
  const card = within(await screen.findByRole('article', { name: 'one' }))
  await user.click(await card.findByRole('button', { name: '작업 멈추기' }))
  expect(await card.findByRole('alert')).toHaveTextContent('멈추기 실패')
  await user.click(card.getByRole('button', { name: '작업 멈추기' }))
  expect(await card.findByRole('button', { name: '승인' })).toBeVisible()
  expect(count).toBe(2)
  expect(card.queryByRole('alert')).toBeNull()
  expect(card.queryByText('작업 멈추기')).toBeNull()
})

test.each(['created', 'merging', 'awaiting_approval', 'succeeded'])('%s 카드에서는 멈추기를 숨긴다', async state => {
  seedCards()
  setup(async path => {
    const old = { ...run, id: 'old', repo: '/work/sample' }
    if (path === '/api/runs') return Response.json([old])
    return Response.json({ run: old, state, attempt: 1, events: [] })
  }, 'subscription', true)
  const card = within(await screen.findByRole('article', { name: 'one' }))
  await card.findByRole('button', { name: ['merging', 'awaiting_approval'].includes(state) ? '변경 보기' : '보기' })
  expect(card.queryByRole('button', { name: '작업 멈추기' })).toBeNull()
})

test('멈춘 작업 버리기를 취소하거나 확인하고 정리 실패 후 다시 시도한다', async () => {
  seedCards()
  const sent = vi.fn()
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  let rejected = false
  const user = setup(async (path, init) => {
    if (path === '/api/runs/old/discard') {
      sent(init.method, init.body)
      if (sent.mock.calls.length === 1) return pending
      rejected = true
      return Response.json({ id: 'old', state: 'rejected' })
    }
    const old = { ...run, id: 'old', repo: '/work/sample', stopped: !rejected,
      status: rejected ? 'rejected' : 'running', finished_at: rejected ? run.created_at : null }
    if (path === '/api/runs') return Response.json([old])
    return Response.json({ run: old, state: rejected ? 'rejected' : 'testing', attempt: 1, events: [] })
  }, 'subscription', true)
  const card = within(await screen.findByRole('article', { name: 'one' }))
  const trigger = await card.findByRole('button', { name: '버리기' })
  const dialog = () => within(screen.getByRole('dialog', { name: '작업 버리기' }))
  await user.click(trigger)
  const cancel = dialog().getByRole('button', { name: '취소' })
  expect(cancel).toHaveFocus()
  expect(dialog().queryByText(/기다리던 다음 작업/)).toBeNull()
  await user.click(cancel)
  expect(trigger).toHaveFocus()
  await user.click(trigger)
  await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus()
  expect(screen.queryByRole('dialog')).toBeNull()
  await user.click(trigger)
  expect(sent).not.toHaveBeenCalled()
  await user.click(dialog().getByRole('button', { name: '버리기' }))
  expect(await card.findByRole('button', { name: '버리는 중…' })).toBeDisabled()
  expect(card.getByRole('button', { name: '이어서 하기' })).toBeDisabled()
  expect(sent).toHaveBeenCalledTimes(1)
  expect(sent).toHaveBeenCalledWith('POST', undefined)
  finish(Response.json({ error: { message: '정리 실패' } }, { status: 409 }))
  expect(await card.findByRole('alert')).toHaveTextContent('정리 실패 (409)')
  await user.click(trigger)
  await user.click(dialog().getByRole('button', { name: '버리기' }))
  expect(await card.findByText('거절됨')).toBeVisible()
  expect(sent).toHaveBeenCalledTimes(2)
  expect(card.queryByText('이어서 하기')).toBeNull()
})

test('버리기 확인 창에 기다리는 다음 작업을 안내한다', async () => {
  seedCards()
  const chat = currentChat()
  updateConversation(chat.id, {
    messages: chat.messages.map(turn => ({
      ...turn,
      cards: turn.cards.map(card => card.id === 'two'
        ? { ...card, runId: 'next', depends_on: ['one'] } : card),
    })),
  })
  const old = { ...run, id: 'old', repo: '/work/sample', stopped: true }
  const next = { ...old, id: 'next', stopped: false }
  const user = setup(async path => {
    if (path === '/api/runs') return Response.json([old, next])
    const parent = path.endsWith('/old')
    return Response.json({ run: parent ? old : next, state: parent ? 'testing' : 'created', attempt: 1, events: [] })
  }, 'subscription', true)
  const card = within(await screen.findByRole('article', { name: 'one' }))
  await user.click(await card.findByRole('button', { name: '버리기' }))
  expect(screen.getByRole('dialog', { name: '작업 버리기' })).toHaveTextContent(
    '이 작업을 기다리던 다음 작업도 시작하지 않아요.',
  )
})

test.each([
  ['병합 충돌: a', true],
  ['병합 전 테스트 실패: 종료 코드 1', false],
  ['원본 작업 트리에 변경이 있습니다.', false],
] as const)('상세 화면의 병합 안내와 의견 기본값 %s', async (reason, conflict) => {
  useNames.setState({ worker: '작가' })
  const requests = vi.fn()
  const user = setup(async (path, init) => {
    if (path.endsWith('/runs')) return Response.json([run])
    if (path.endsWith('/diff')) return Response.json({ diff: '변경' })
    if (path.endsWith('/revise')) {
      requests(JSON.parse(String(init.body)))
      return Response.json({ id: run.id, state: 'implementing' })
    }
    return Response.json({ run, state: 'awaiting_approval', attempt: 1, events: [
      { seq: 1, type: 'state_changed', payload: { from: 'merging', to: 'awaiting_approval', reason } },
    ] })
  })
  await user.click(await screen.findByRole('tab', { name: '변경' }))
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent(reason)
  expect(alert.textContent?.includes('원본의 같은 부분이 그 사이에 바뀌었어요.')).toBe(conflict)
  if (conflict) expect(alert).toHaveTextContent('작가가 양쪽 내용을 합쳐요.')
  await user.click(screen.getByText('고칠 점 말하기'))
  const input = screen.getByLabelText('어떤 점을 고칠까요?')
  expect(input).toHaveValue(conflict ? '원본에서 바뀐 내용과 이 작업을 모두 살려서 합쳐 줘.' : '')
  await user.clear(input)
  await user.type(input, '두 함수 모두 유지해 주세요')
  await user.click(screen.getByText('다시 맡기기'))
  await waitFor(() => expect(requests).toHaveBeenCalledWith({ feedback: '두 함수 모두 유지해 주세요' }))
})

test('알림으로 이동할 때 확인 창을 기다리고 대화 초안을 보존합니다', async () => {
  let open!: (id: string) => void
  const unsubscribe = vi.fn()
  const onOpenRun = (callback: typeof open) => {
    open = callback
    return unsubscribe
  }
  vi.stubGlobal('banjang', { onOpenRun })
  const other = { ...run, id: 'other', task: '알림 대상' }
  const user = setup(async path => path.endsWith('/runs') ? Response.json([run, other])
    : Response.json({ run: path.endsWith('/other') ? other : run, state: 'implementing', attempt: 1, events: [] }),
  'subscription', true)
  await user.click(screen.getByRole('button', { name: '설정' }))
  const toggle = screen.getByRole('checkbox', { name: '알림' })
  expect(toggle).toBeChecked()
  await user.click(toggle)
  expect(localStorage.getItem('banjang-notifications')).toBe('false')
  await user.click(toggle)
  localStorage.removeItem('banjang-notifications')
  await user.click(screen.getByRole('button', { name: '대화로 돌아가기' }))
  await user.type(screen.getByLabelText('메시지'), '작성 중')
  const dialog = document.createElement('dialog')
  dialog.open = true
  dialog.textContent = '승인 전 확인'
  document.body.append(dialog)
  try {
    open('other')
    expect(dialog).toHaveTextContent('승인 전 확인')
    expect(useUI.getState().selected).toBeNull()
  } finally {
    dialog.remove()
  }
  expect(await screen.findByRole('heading', { name: '알림 대상' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: '대화로 돌아가기' }))
  expect(screen.getByLabelText('메시지')).toHaveValue('작성 중')
  cleanup()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test('알림을 꺼도 답변은 대화에 남습니다', async () => {
  const user = openChat(async () => Response.json({ reply: '저장된 답변', tasks: [] }))
  chooseNotifications(false)
  try {
    await sendChatMessage(user, '질문')
    await screen.findByText('저장된 답변')
    expect(window.banjang.notify).not.toHaveBeenCalled()
  } finally {
    chooseNotifications(true)
    localStorage.removeItem('banjang-notifications')
  }
})

test.each(['삭제', '삭제 후 실패', '길이 변경'])('%s 시 늦은 응답은 알리지 않습니다', async mode => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const user = openChat(() => pending)
  await sendChatMessage(user, '질문')
  await screen.findByText('반장 생각 중…')
  const id = currentChat().id
  await act(async () => {
    if (mode === '길이 변경') updateConversation(id, { messages: [] })
    else deleteConversation(id)
    finish(mode === '삭제 후 실패'
      ? Response.json({ error: { message: '실패' } }, { status: 409 })
      : Response.json({ reply: '버릴 답변', tasks: [] }))
    await pending
  })
  expect(currentChat().messages).toEqual([])
  expect(window.banjang.notify).not.toHaveBeenCalled()
})

test('대화 알림은 확인 창이 닫힌 뒤 설정에서 이동하고 삭제된 대화는 무시합니다', async () => {
  const id = currentChat().id
  updateConversation(id, { messages: [{ role: 'user', text: '기존 질문', cards: [] }] })
  newConversation()
  const other = currentChat().id
  let open!: (id: string) => void
  const unsubscribe = vi.fn()
  vi.stubGlobal('banjang', { onOpenChat: (callback: typeof open) => {
    open = callback
    return unsubscribe
  } })
  const user = setup(async () => Response.json([]), 'subscription', true)
  await user.click(screen.getByRole('button', { name: '설정' }))
  const dialog = document.createElement('dialog')
  dialog.open = true
  document.body.append(dialog)
  try {
    open(id)
    expect(currentChat().id).toBe(other)
    expect(screen.getByRole('checkbox', { name: '알림' })).toBeVisible()
  } finally {
    dialog.remove()
  }
  await waitFor(() => expect(currentChat().id).toBe(id))
  expect(chatArea().getByText('기존 질문')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '설정' }))
  document.body.append(dialog)
  try {
    open(other)
    act(() => deleteConversation(other))
  } finally {
    await act(async () => { dialog.remove() })
  }
  expect(currentChat().id).toBe(id)
  expect(screen.getByRole('checkbox', { name: '알림' })).toBeVisible()
  cleanup()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test('옛 대화에서 검토를 켜고 끄며 반대 종류를 선택하고 새 대화로 이어갑니다', async () => {
  seedCards()
  const saved = JSON.parse(localStorage.getItem('banjang-chats')!)
  delete saved.state.conversations[0].reviewer
  localStorage.setItem('banjang-chats', JSON.stringify(saved))
  await useChat.persist.rehydrate()
  expect(currentChat().reviewer).toBeNull()
  const user = openChat(async () => Response.json({}))
  await user.click(screen.getByRole('button', { name: /^AI 설정/ }))
  const toggle = screen.getByRole('checkbox', { name: '다른 AI에게 결과 검토 맡기기' })
  await user.click(toggle)
  expect(currentChat().reviewer).toEqual({ kind: 'codex' })
  expect(screen.getByRole('button', { name: /검토 AI .*codex/ })).toBeVisible()
  await user.click(toggle)
  expect(currentChat().reviewer).toBeNull()
  act(() => updateConversation(currentChat().id, { worker: { kind: 'codex' } }))
  await user.click(toggle)
  expect(currentChat().reviewer).toEqual({ kind: 'claude', model: 'sonnet' })
  act(() => {
    useNames.setState({ worker: '작가' })
    updateConversation(currentChat().id, { worker: { kind: 'claude', model: 'opus' } })
  })
  expect(screen.getByText('작가와 다른 AI를 고르면 놓친 문제를 찾기 더 좋아요.')).toBeVisible()
  cleanup()
  newConversation()
  expect(currentChat().reviewer).toEqual({ kind: 'claude', model: 'sonnet' })
})

test.each(['개별', '모두', '바로'])('%s 시작과 재접수에서 검토 설정을 전송하고 카드에 보존합니다', async mode => {
  const reviewer = { kind: 'codex' } as const
  const tasks = [{ id: 'a', task: '첫 작업' }, { id: 'b', task: '둘째 작업' }]
  updateConversation(currentChat().id, { repo: '/work/sample', auto: mode === '바로', reviewer })
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    if (path === '/api/chat') return Response.json({ reply: '제안', tasks })
    const body = JSON.parse(String(init.body))
    sent(path, (body.tasks ?? [body]).map((item: { reviewer: unknown }) => item.reviewer))
    if (mode === '바로' && sent.mock.calls.length === 1)
      return Response.json({ error: { message: '접수 거절' } }, { status: 409 })
    return Response.json(mode === '개별' ? { id: run.id }
      : { runs: tasks.map(({ id }) => ({ id, run_id: id })) })
  })
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  if (mode === '바로') {
    const retry = await screen.findByText('다시 맡기기')
    expect(sent).toHaveBeenCalledWith('/api/plans', [reviewer, reviewer])
    act(() => updateConversation(currentChat().id, { reviewer: { ...reviewer, model: 'custom' } }))
    await user.click(retry)
  } else {
    expect(await screen.findAllByText('검토: Codex 기본 모델')).toHaveLength(2)
    await user.click(mode === '모두' ? screen.getByText(allLabel) : screen.getAllByText('시작')[0])
  }
  await screen.findAllByText('시작됨')
  const chosen = mode === '바로' ? { ...reviewer, model: 'custom' } : reviewer
  if (mode === '개별') expect(sent).toHaveBeenCalledWith('/api/runs', [chosen])
  else expect(sent).toHaveBeenLastCalledWith('/api/plans', [chosen, chosen])
  act(() => updateConversation(currentChat().id, { reviewer: null }))
  expect(chatArea().getAllByText(mode === '바로' ? '검토: Codex custom' : '검토: Codex 기본 모델'))
    .toHaveLength(mode === '개별' ? 1 : 2)
})

test('검토 담당자만 미로그인인 경우 설정에 표시하고 시작을 막습니다', async () => {
  seedCards()
  updateConversation(currentChat().id, { reviewer: { kind: 'codex' } })
  openChat(async () => Response.json({}), undefined, Promise.resolve(Response.json({
    agents: [{ agent: 'claude', method: 'subscription' }, { agent: 'codex', method: 'not_logged_in' }],
  })))
  expect(await screen.findByRole('button', { name: /AI 설정.*구독 로그인 필요/ })).toBeVisible()
  expect(screen.getByText(allLabel)).toBeDisabled()
  expect(screen.getAllByText('시작')[0]).toBeDisabled()
})

test.each([
  ['passed', '통과', '다른 AI의 검토를 통과했어요.'],
  ['changes_requested', '실패', '검토에서 고칠 점이 남았어요.'],
  ['unfinished', '못 마침', '검토를 마치지 못했어요.'],
  ['skipped', '생략', ''],
  [undefined, '통과', ''],
  [undefined, '생략', ''],
])('검토 결과 %s를 승인 안내와 검사 및 보고에 반영합니다 (%s)', (review, status, title) => {
  const reason = status === '생략' ? '검토 생략' : '확인한 내용'
  const agent = { kind: 'claude' } as const
  const workflow = { agent, review: { agent: { kind: 'codex' } } }
  const events = [
    { type: 'workflow_loaded', payload: { workflow } },
    { type: 'step_finished', payload: { step: 'implementing', summary: '가'.repeat(1500) } },
    { type: 'state_changed', payload: { from: 'reviewing', to: 'awaiting_approval', review, reason } },
  ].map((event, seq) => ({ ...event, seq, created_at: run.created_at }))
  const detail = {
    run: { ...run, status: 'running' as const },
    state: 'awaiting_approval' as const, attempt: 1, events,
  }
  const { container, rerender } = render(<MergeAlert detail={detail} />)
  expect(checkResults(detail).get('검토')?.status).toBe(status)
  const report = describeRun({ agent, task: run.task, id: 'a', runId: run.id }, detail)
  if (title) {
    expect(container).toHaveTextContent(title)
    expect(container).toHaveTextContent(reason)
    expect(report).toContain(title)
    expect(report.indexOf(reason)).toBeLessThan(report.indexOf('가가'))
    expect(report).toContain(reason)
    if (review === 'passed') {
      workflow.review.agent = agent
      rerender(<MergeAlert detail={detail} />)
      expect(screen.getByText('검토를 통과했어요.')).toBeVisible()
    }
  } else {
    expect(container).toBeEmptyDOMElement()
    expect(report).not.toContain(reason)
  }
  const failure = { type: 'state_changed', seq: 4, created_at: run.created_at,
    payload: { from: 'merging', to: 'awaiting_approval', reason: '병합 오류' } }
  rerender(<MergeAlert detail={{ ...detail, events: [...events, failure] }} />)
  expect(container).toHaveTextContent('병합 오류')
  expect(container).not.toHaveTextContent(reason)
})

function prepareWeb(width: number) {
  vi.stubGlobal('innerWidth', width)
  const openWeb = vi.fn(async () => {})
  const webAction = vi.fn(async () => {})
  const webBounds = vi.fn(async () => {})
  let emit: (state: import('../src/shared').WebState) => void
  vi.stubGlobal('banjang', {
    openWeb, webAction, webBounds,
    onWebState: (receive: typeof emit) => {
      emit = receive
      return () => {}
    },
  })
  updateConversation(currentChat().id, { messages: [
    { role: 'user', text: 'localhost:3000에서', cards: [] },
    { role: 'assistant', text: '**https://a.com**', cards: [] },
    { role: 'user', kind: 'report', source: 1, text: '127.0.0.1:4000', cards: [] },
    { role: 'assistant', text: '보고를 확인했습니다.', cards: [] },
  ] })
  return { openWeb, webAction, webBounds, send: (failure?: 'connection') =>
    act(() => emit({ url: 'http://localhost:3000/', back: false, forward: false, loading: false, failure })) }
}

test('웹과 파일을 교체하고 웹을 닫으면 초안으로 돌아갑니다', async () => {
  const bridge = prepareWeb(1500)
  try {
    const { user } = await openDocument('본문', '초안')
    const links = within(screen.getByRole('log')).getAllByRole('link')
    expect(links).toHaveLength(3)
    links[1].focus()
    await user.keyboard('{Enter}')
    expect(bridge.openWeb).toHaveBeenCalledWith('https://a.com/')
    expect(screen.queryByLabelText('파일 닫기')).toBeNull()
    expect(screen.getByLabelText('메시지')).toBeVisible()
    await user.click(screen.getByText('code.ts'))
    expect(bridge.webAction).toHaveBeenCalledWith('close')
    expect(screen.queryByLabelText('웹 닫기')).toBeNull()
    await user.click(links[0])
    await user.click(screen.getByLabelText('웹 닫기'))
    expect(screen.getByLabelText('메시지')).toHaveValue('초안')
    expect(screen.getByLabelText('메시지')).toHaveFocus()
  } finally {
    cleanup()
    vi.unstubAllGlobals()
  }
})

test('좁은 화면에서 전환, 연결 실패, 재시도와 대화상자 가림을 처리합니다', async () => {
  const bridge = prepareWeb(820)
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-web-slot') ? new DOMRect(320, 100, 400, 300) : new DOMRect()
  })
  const modal = document.createElement('dialog')
  try {
    const user = setup(async () => Response.json([]), 'subscription', true)
    await user.click(screen.getByRole('link', { name: 'localhost:3000' }))
    const main = within(screen.getByRole('main'))
    expect(screen.getByLabelText('메시지')).not.toBeVisible()
    await user.click(main.getByRole('button', { name: '대화' }))
    expect(bridge.webBounds).toHaveBeenLastCalledWith(null)
    await user.click(main.getByRole('button', { name: '웹' }))
    bridge.send('connection')
    expect(screen.getByText(/서버를 켠 뒤/)).toBeVisible()
    await user.click(screen.getByText('다시 시도'))
    expect(bridge.webAction).toHaveBeenCalledWith('reload')
    bridge.send()
    const area = { x: 320, y: 100, width: 400, height: 300 }
    expect(bridge.webBounds).toHaveBeenLastCalledWith(area)
    document.body.append(modal)
    modal.showModal()
    await waitFor(() => expect(bridge.webBounds).toHaveBeenLastCalledWith(null))
    modal.remove()
    await waitFor(() => expect(bridge.webBounds).toHaveBeenLastCalledWith(area))
    await user.click(screen.getByLabelText('설정'))
    expect(bridge.webBounds).toHaveBeenLastCalledWith(null)
    await user.click(screen.getByLabelText('대화'))
    expect(bridge.webBounds).toHaveBeenLastCalledWith(area)
    act(() => newConversation())
    expect(screen.queryByLabelText('웹 닫기')).toBeNull()
  } finally {
    modal.remove()
    rect.mockRestore()
    cleanup()
    vi.unstubAllGlobals()
  }
})
