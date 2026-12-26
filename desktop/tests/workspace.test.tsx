// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { within, fireEvent, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider, QueryClient } from '@tanstack/react-query'
import { afterEach, test, vi, expect } from 'vitest'
import { restoreTheme } from '../src/renderer/src/theme'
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
  return within(screen.getByRole('region', { name: '총괄 대화' }))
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
    return Response.json({ run, state: 'implementing', attempt: 1, events: [] })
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
  const resume = await screen.findByRole('button', { name: '이어서 실행하기' })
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

test('작업자를 전환하고 직접 입력을 검사한 뒤 취소하면 실행하지 않는다', async () => {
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

test.each(['', 'sample-1.2:test'])('로그인된 작업자와 모델 %s을 전송한다', async (model) => {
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
      chooseWorkflow: async () => '/plans/test.yaml',
      chooseFolder: async () => '/work/sample',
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

test('폴더만으로 대화하고 순서표를 골라 편집한 카드를 실행한 뒤 상세로 이동한다', async () => {
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    sent(path, JSON.parse(String(init.body)))
    return path.endsWith('/chat')
      ? Response.json({ reply: '제안입니다', tasks: [{ id: 'fix', title: '목록 수정', branch: 'fix/list_view', task: '원본' }] })
      : Response.json({ id: run.id, state: 'created' })
  })
  const input = screen.getByLabelText('메시지')
  expect(input).toBeEnabled()
  await user.type(input, '계획')
  expect(input).toHaveValue('계획')
  const send = screen.getByRole('button', { name: '전송' })
  await waitFor(() => expect(send).toBeEnabled())
  expect(sent).not.toHaveBeenCalled()
  await user.click(screen.getAllByRole('button', { name: '폴더 고르기 (선택)' })[0])
  await chatArea().findByTitle('/work/sample')
  await waitFor(() => expect(send).toBeEnabled())
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  expect(input).toHaveValue('계획')
  expect(sent).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: /자동 맡기기/ }))
  await user.type(input, '{Enter}')
  expect(await screen.findByText('제안입니다')).toBeVisible()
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
  expect(within(screen.getByRole('article')).getByText('실행')).toBeEnabled()
  await user.click(screen.getByText('순서표 고르기'))
  await screen.findByText('순서표 바꾸기')
  const instruction = screen.getByLabelText('fix 지시문')
  await user.clear(instruction)
  await user.type(instruction, '수정본')
  await user.click(within(screen.getByRole('article')).getByRole('button', { name: '실행' }))
  expect(await screen.findByText('실행됨')).toBeDisabled()
  expect(sent).toHaveBeenCalledWith('/api/runs', {
    workflow_path: '/plans/test.yaml',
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
  await chatArea().findByTitle('/work/sample')
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('응답 실패')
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
  expect(currentChat()).toMatchObject({ ...saved, repo: '', title: '질문' })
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
  await chatArea().findByTitle('/work/sample')
  await user.click(screen.getByRole('button', { name: /자동 맡기기/ }))
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  const card = within(await screen.findByRole('article'))
  await user.click(screen.getByText('순서표 고르기'))
  await waitFor(() => expect(card.getByText('실행')).toBeEnabled())
  await user.click(card.getByText('실행'))
  expect(await card.findByRole('alert')).toHaveTextContent('실행 실패')
  await user.click(card.getByText('실행'))
  expect(await card.findByText('실행됨')).toBeDisabled()
})

const allLabel = '모두 실행 (동시 2개)'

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
  await user.click(two.getByRole('button', { name: /작업자 AI/ }))
  await user.click(screen.getByRole('radio', { name: 'Codex' }))
  const apply = screen.getByRole('button', { name: '적용' })
  await waitFor(() => expect(apply).toBeEnabled())
  await user.click(apply)
  await user.click(all)
  await waitFor(() => expect(all).toBeDisabled())
  expect(input).toBeDisabled()
  expect(three.getByText('시작 중…')).toBeDisabled()
  expect(screen.getByRole('button', { name: /순서표 바꾸기/ })).toBeDisabled()
  expect(sent).toHaveBeenCalledWith({
    workflow_path: '/test.yaml',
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
  expect(await two.findByText('실행됨')).toBeDisabled()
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
  expect(screen.getByText('실행됨')).toBeDisabled()
  expect(screen.getByText('old')).toBeVisible()
  expect(all).toBeEnabled()
  const card = within(screen.getByRole('article', { name: 'three' }))
  expect(card.getByText('실행')).toBeEnabled()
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

test('입력창의 총괄 선택 칩으로 선택 창을 연다', async () => {
  const user = openChat(async () => Response.json({}))
  await user.click(screen.getByRole('button', { name: /총괄 AI/ }))
  expect(await screen.findByRole('dialog', { name: '총괄 AI 선택' })).toBeVisible()
})

test('폴더를 바꾸면 순서표를 비우고 취소하면 기존 선택을 유지한다', async () => {
  updateConversation(currentChat().id, { repo: '/old', path: '/test.yaml' })
  const user = openChat(async () => Response.json({}))
  const choose = vi.spyOn(window.banjang, 'chooseFolder').mockResolvedValueOnce(null)
  await user.click(chatArea().getByTitle('/old'))
  await waitFor(() => expect(chatArea().getByTitle('/old')).toBeEnabled())
  expect(currentChat()).toMatchObject({ repo: '/old', path: '/test.yaml' })
  choose.mockRestore()
  await user.click(chatArea().getByTitle('/old'))
  await chatArea().findByTitle('/work/sample')
  expect(currentChat().path).toBe('')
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
  await screen.findByText('총괄이 생각하는 중…')
  await user.type(input, '다음 요청{Enter}')
  expect(send).toBeDisabled()
  expect(sent).toHaveBeenCalledTimes(1)
  finish(Response.json({ reply: '답변', tasks: [] }))
  await screen.findByText('답변')
  expect(input).toHaveValue('다음 요청')
})

test('총괄 구독 로그인이 필요하면 초안만 작성할 수 있다', async () => {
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
  await screen.findByText('구독으로 로그인한 총괄 AI를 선택하세요.')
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
  await screen.findByText('총괄이 생각하는 중…')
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
  await waitFor(() => expect(card.getByText('실행')).toBeEnabled())
  await user.click(card.getByText('실행'))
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
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  await screen.findByText('실행됨')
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
  expect(screen.getByRole('button', { name: '자동 맡기기' })).toHaveAttribute('aria-pressed', 'true')
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent('접수 실패')
  expect(plans).toHaveBeenCalledWith({
    repo: '/work/sample',
    tasks: [{ id: 'fix', task: '수정', agent: { kind: 'claude', model: 'sonnet' } }],
  })
  await user.click(screen.getByText('다시 맡기기'))
  expect(await screen.findByText('실행됨')).toBeDisabled()
  cleanup()
  await useChat.persist.rehydrate()
  openChat(reply)
  await screen.findByText('구현 중', { selector: 'article span.badge' })
  expect(screen.getByLabelText('fix 지시문')).toBeDisabled()
  expect(plans).toHaveBeenCalledTimes(2)
})

test('모든 승인 대기를 한 번 보고하고 초안을 유지하며 요약 재시도와 승인 및 거절을 처리한다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample', path: '/test.yaml' })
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
      expect(body.workflow_path).toBe('/test.yaml')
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
  expect(calls.mock.calls[2]).toEqual(calls.mock.calls[1])
  expect(screen.getAllByText('변경 보기')).toHaveLength(2)
  await user.click(screen.getAllByRole('button', { name: '승인' })[0])
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('병합하지 못했습니다. 작업 결과는 보존했습니다.')
  expect(alert).toHaveTextContent('병합 충돌: a')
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

test('기본 작업자와 자동 맡기기 선택을 대화마다 복원한다', async () => {
  const user = openChat(async () => Response.json({ reply: '확인', tasks: [] }))
  await user.click(screen.getByRole('button', { name: /작업자 \// }))
  await user.click(screen.getByRole('radio', { name: 'Codex' }))
  const apply = screen.getByRole('button', { name: '적용' })
  await waitFor(() => expect(apply).toBeEnabled())
  await user.click(apply)
  await user.click(screen.getByRole('button', { name: '자동 맡기기' }))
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

test('총괄 응답 대기 중에는 압축과 초기화를 막는다', async () => {
  const user = openChat(() => new Promise(() => {}))
  await sendChatMessage(user, '질문')
  await screen.findByText('총괄이 생각하는 중…')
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
  for (const card of [first, second]) expect(card.queryByText('실행')).toBeNull()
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
  expect(screen.getByText('이어서 실행하기')).toBeDisabled()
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
  updateConversation(currentChat().id, { repo: '/old' })
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>((done) => { resolve = done })
  const user = openChat(async () => Response.json({}), async (url) =>
    url.searchParams.get('repo') === '/old' ? pending : Response.json(unsetTests),
  )
  await user.click(chatArea().getByTitle('/old'))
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
  if (!auto) await user.click(within(await screen.findByRole('article')).getByText('실행'))
  await user.click(await screen.findByText('테스트 설정 열기'))
  await user.click(screen.getByText('저장'))
  await screen.findByText('테스트: npm test')
  expect(sent).toHaveBeenCalledTimes(1)
  await user.click(screen.getByText('다시 맡기기'))
  expect(await screen.findByText('실행됨')).toBeDisabled()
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
  await user.selectOptions(dialog.getByLabelText('총괄 AI'), 'codex')
  await user.selectOptions(dialog.getByLabelText('작업자 AI'), 'opus')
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
  await user.click(screen.getByRole('button', { name: '대화로 돌아가기' }))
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
    await user.selectOptions(dialog.getByLabelText('총괄 AI'), 'haiku')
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
  expect(dialog.getByLabelText('총괄 AI')).toHaveValue('sonnet')
  await user.selectOptions(dialog.getByLabelText('총괄 AI'), 'opus')
  await user.selectOptions(dialog.getByLabelText('작업자 AI'), 'codex')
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

test('로그인 확인 중에도 프로젝트 추가 후 Enter를 누르면 폴더 선택창이 다시 열리지 않습니다', async () => {
  const user = openChat(async () => Response.json({}), undefined, new Promise<Response>(() => undefined))
  const choose = vi.spyOn(window.banjang, 'chooseFolder')
  const dialog = await addProject(user)
  await waitFor(() => expect(dialog.getByText('추가')).toBeEnabled())
  await user.click(dialog.getByText('추가'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByText('총괄의 로그인을 확인하고 있습니다.')).toBeVisible()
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
