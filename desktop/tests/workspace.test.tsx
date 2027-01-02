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
import { chooseContextSettings, readContextSettings, useContextSettings } from '../src/renderer/src/contextSettings'
import { describeRun, MergeAlert, shouldCompact, workReport } from '../src/renderer/src/Chat'
import { Workspace } from '../src/renderer/src/App'
import { changeInterval } from '../src/renderer/src/WorkspaceFiles'
import { createApi } from '../src/renderer/src/api'
import { drafts, closeTab, openConversation, activeConversation, deleteConversation, newConversation, removeProject, updateConversation, useChat } from '../src/renderer/src/chatStore'
import { order } from './workOrderFixture'
import { initial } from './libraryFixture'
import { chatGuidance, selectGuides, useLibrary } from '../src/renderer/src/library'
import { useUI } from '../src/renderer/src/store'

useLibrary.setState({ items: initial })
const readerFails = vi.hoisted(() => vi.fn(() => false))
vi.mock('../src/renderer/src/Changes', () => ({
  FileReader: ({ content }: { content: string }) => {
    if (readerFails()) throw new Error('미리보기 오류')
    return <pre>{content}</pre>
  },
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

function panelTab(name: string) {
  return within(screen.getByRole('tablist', { name: '작업 패널' })).getByRole('tab', { name })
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
  drafts.clear()
  useContextSettings.setState(useContextSettings.getInitialState())
  localStorage.removeItem('banjang-context')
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
  if (!chat) {
    fireEvent.click(screen.getByRole('button', { name: '전체 작업' }))
    fireEvent.click(screen.getByRole('button', { name: '실행 목록' }))
  }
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
  const trigger = within(screen.getByRole('main')).getByRole('button', { name: '시작하기 새 실행' })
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
  expect(await screen.findByText('폴더 없이 일반 대화 중, 작업을 맡기려면 폴더를 고르세요')).toBeVisible()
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
  await waitFor(() => expect(sent).toHaveBeenNthCalledWith(2, '/api/chat', { ...chatGuidance('/work/sample'),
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
      ? Response.json({ reply: '제안입니다', tasks: [{ id: 'fix', title: '목록 수정', branch: 'fix/list_view', task: order('원본') }] })
      : Response.json({ id: run.id, state: 'created' })
  })
  const input = screen.getByLabelText('메시지')
  expect(input).toBeEnabled()
  expect(screen.queryByRole('button', { name: /물어보고 시작|바로 시작/ })).toBeNull()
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
  await user.type(input, '{Enter}')
  expect(await screen.findByText('제안입니다')).toBeVisible()
  expect(drafts.has(currentChat().id)).toBe(false)
  expect(window.banjang.notify).toHaveBeenCalledOnce()
  expect(window.banjang.notify).toHaveBeenCalledWith({
    chat_id: currentChat().id, title: '맡길 작업을 확인해 주세요', body: '계획',
  })
  expect(screen.getByText('내용을 확인하고 시작해 주세요. 바꾸고 싶은 점은 대화로 말씀해 주세요.')).toBeVisible()
  const agent = { kind: 'claude', model: 'sonnet' }
  expect(sent).toHaveBeenCalledWith('/api/chat', { ...chatGuidance('/work/sample'),
    chat_id: currentChat().id,
    repo: '/work/sample',
    lead: agent,
    messages: [{ role: 'user', text: '계획' }],
  })
  expect(screen.queryByText(allLabel)).toBeNull()
  expect(chatArea().getByTitle('/work/sample')).toBeDisabled()
  expect(chatArea().queryByRole('button', { name: /^테스트 실행/ })).toBeNull()
  expect(sent).toHaveBeenCalledTimes(1)
  expect(within(screen.getByRole('article')).getByText('시작')).toBeEnabled()
  expect(screen.queryByRole('button', { name: /순서표 (고르기|바꾸기)/ })).toBeNull()
  await user.click(screen.getByText('글로 고치기'))
  const instruction = screen.getByLabelText('fix 지시문')
  fireEvent.change(instruction, {target:{value:order('수정본')}})
  await user.click(within(screen.getByRole('article')).getByRole('button', { name: '시작' }))
  expect(await screen.findByRole('button', { name: '목록 수정 실행 열기' })).toHaveAttribute('title', order('수정본'))
  expect(screen.queryByLabelText('fix 지시문')).toBeNull()
  expect(sent).toHaveBeenCalledWith('/api/runs', { instructions: selectGuides('/work/sample','worker'),
    repo: '/work/sample',
    agent,
    task: order('수정본'),
    title: '목록 수정',
    branch: 'fix/list_view',
  })
  await user.click(screen.getByRole('button', { name: '목록 수정 실행 열기' }))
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
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
  expect(screen.queryByText('성공')).toBeNull()
  expect(currentChat().messages).toEqual([])
  expect(currentChat().repo).toBe('/work/sample')
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
  expect(useChat.getState().conversations).toHaveLength(2)
  const previous = screen.getByRole('button', { name: '열기 대화 반장 요청' })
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
  expect(useChat.getState()).toEqual({ projects: [original.repo], projectAgents: {}, conversations: [original], activeId: original.id, openIds: [original.id] })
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
      return Response.json({ reply: '제안', tasks: [{ id: 'one', task: order('작업') }] })
    return attempts++ === 0
      ? Response.json({ error: { message: '실행 실패' } }, { status: 409 })
      : Response.json({ id: 'abc', state: 'created' })
  })
  await user.click(screen.getAllByRole('button', { name: '폴더 고르기 (선택)' })[0])
  await confirmProject(user)
  await chatArea().findByTitle('/work/sample')
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  const card = within(await screen.findByRole('article'))
  await waitFor(() => expect(card.getByText('시작')).toBeEnabled())
  await user.click(card.getByText('시작'))
  expect(await card.findByRole('alert')).toHaveTextContent('실행 실패')
  await user.click(card.getByText('시작'))
  expect(await card.findByRole('button', { name: 'one 실행 열기' })).toBeEnabled()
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
  expect(list.getByText('구현 중')).toBeVisible()
  expect(list.queryByText('진행 중')).toBeNull()
  await user.click(card.getByRole('button', { name: 'one 실행 열기' }))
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
      { id: 'two', task: '수정본', instructions: selectGuides('/work/sample','worker'), agent: { kind: 'codex' } },
      { id: 'three', task: '셋째', instructions: selectGuides('/work/sample','worker'), agent: { kind: 'claude', model: 'sonnet' } },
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
  expect(await two.findByRole('button', { name: 'two 실행 열기' })).toBeEnabled()
  expect(await two.findByText('승인 대기')).toHaveClass('text-waiting')
  expect(three.getByText('실패')).toHaveClass('text-failure')
  expect(screen.getByRole('button', { name: 'one 실행 열기' })).toBeVisible()
  expect(currentChat().messages[1].cards[0].runId).toBe('old')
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
  expect(screen.queryByLabelText('one 지시문')).toBeNull()
  expect(screen.getByRole('button', { name: 'one 실행 열기' })).toBeVisible()
  expect(currentChat().messages[1].cards[0].runId).toBe('old')
  expect(all).toBeEnabled()
  const card = within(screen.getByRole('article', { name: 'three' }))
  expect(card.getByText('시작')).toBeEnabled()
})

test('화면 선택 아이콘으로 실행과 대화를 오간다', async () => {
  const user = openChat(async () => Response.json({}))
  const rail = within(screen.getByRole('navigation', { name: '화면 선택' }))
  const chat = rail.getByRole('button', { name: '대화' })
  const runs = rail.getByRole('button', { name: '전체 작업' })
  expect(chat).toHaveAttribute('aria-pressed', 'true')
  await user.click(runs)
  await user.click(await screen.findByRole('button', { name: /예외 처리/ }))
  await user.click(screen.getByRole('button', { name: '진행과 기록 보기' }))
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
  await user.click(screen.getByLabelText('전체 작업'))
  await user.click(screen.getByLabelText('실행 목록'))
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
    const empty = '아직 맡긴 작업이 없습니다.'
    expect(await screen.findByText(empty)).toBeVisible()
    await user.click(screen.getByRole('button', { name: '작업 패널 닫기' }))
    expect(screen.queryByText(empty)).toBeNull()
    await user.click(screen.getByRole('button', { name: '작업 패널 열기' }))
    expect(screen.getByText(empty)).toBeVisible()
    vi.stubGlobal('innerWidth', 1024)
    fireEvent(window, new Event('resize'))
    expect(screen.getByText(empty)).toBeVisible()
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
  expect(panelTab('일꾼')).toHaveAttribute('aria-selected', 'true')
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

test('순서표 경로가 저장된 대화에서도 테스트 명령 버튼 없이 폴더만으로 카드를 시작한다', async () => {
  seedCards()
  await useChat.persist.rehydrate()
  expect(currentChat().path).toBe('/test.yaml')
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    sent(path, JSON.parse(String(init.body)))
    return Response.json({ id: run.id, state: 'created' })
  })
  expect(chatArea().queryByRole('button', { name: /^테스트 실행/ })).toBeNull()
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
  expect(await chatArea().findByTitle('/work/sample')).toBeVisible()
  await waitFor(() => expect(screen.getByText(allLabel)).toBeEnabled())
  expect(screen.getByRole('button', { name: 'one 실행 열기' })).toBeVisible()
  expect(currentChat().messages[1].cards[0].runId).toBe('old')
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
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  const first = () => list.getAllByRole('button', { name: /^열기 대화/ })[0]
  expect(first()).toHaveAccessibleName('열기 대화 반장 새 대화')
  finish(Response.json({ reply: '늦은 응답', tasks: [] }))
  await waitFor(() => expect(first()).toHaveAccessibleName('열기 대화 반장 기존 질문'))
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
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  expect(await list.findByText('진행 중')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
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
  expect(button('열기 대화 반장 Test')).toBeVisible()
  expect(screen.queryByRole('button', { name: '열기 대화 반장 ' + title })).toBeNull()
  await user.clear(search)
  await user.click(button('삭제하기 대화 Test'))
  expect(screen.getByText(/실행 기록과 진행 중인 실행/)).toBeVisible()
  await user.click(button('취소'))
  expect(currentChat().title).toBe('Test')
  await user.click(button('삭제하기 대화 Test'))
  await user.click(button('삭제'))
  expect(button('열기 대화 반장 ' + title)).toHaveAttribute('aria-current', 'true')
  await user.click(button('삭제하기 대화 ' + title))
  await user.click(button('삭제'))
  expect(button('열기 대화 반장 새 대화')).toHaveAttribute('aria-current', 'true')
  await openPanel(user)
  await user.click(button('전체 작업'))
  await user.click(button('실행 목록'))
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

test('작업 제목을 카드에 표시하고 개별 시작와 대화 복원에 유지한다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const task = { id: 'fix', title: '입력 검증 추가', branch: 'feature/input_check', task: order('입력 검증을 추가해 주세요.') }
  const starts = vi.fn()
  const reply = async (path: string, init: RequestInit) => {
    if (path === '/api/chat') return Response.json({ reply: '계획', tasks: [task] })
    expect(path).toBe('/api/runs')
    starts(JSON.parse(String(init.body)))
    return Response.json({ id: run.id })
  }
  const user = openChat(reply)
  vi.mocked(window.banjang.notify).mockRejectedValueOnce(new Error('전송 실패'))
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  await user.click(await screen.findByRole('button', { name: '시작' }))
  await screen.findByRole('button', { name: task.title + ' 실행 열기' })
  expect(window.banjang.notify).toHaveBeenCalledOnce()
  expect(window.banjang.notify).toHaveBeenCalledWith({
    chat_id: currentChat().id, title: '맡길 작업을 확인해 주세요', body: '요청',
  })
  expect(currentChat().messages[1].text).toBe('계획')
  expect(screen.getByRole('button', { name: task.title + ' 실행 열기' })).toBeVisible()
  expect(starts).toHaveBeenCalledWith({ instructions: selectGuides('/work/sample','worker'),
    repo: '/work/sample',
    title: task.title, branch: task.branch, task: task.task, agent: { kind: 'claude', model: 'sonnet' },
  })
  cleanup()
  await useChat.persist.rehydrate()
  openChat(reply)
  expect(await screen.findByRole('button', { name: task.title + ' 실행 열기' })).toBeVisible()
  expect(currentChat().messages[1].cards[0].branch).toBe(task.branch)
})

test('모두 시작 실패 후 다시 맡기고 복원해도 중복 실행하지 않는다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const tasks = [{ id: 'fix', task: order('수정') }, { id: 'check', title: '입력 확인', branch: 'test/input', task: order('확인') }]
  const plans = vi.fn()
  const reply = async (path: string, init: RequestInit) => {
    if (path === '/api/chat')
      return Response.json({ reply: '계획', tasks })
    expect(path).toBe('/api/plans')
    plans(JSON.parse(String(init.body)))
    if (plans.mock.calls.length === 1)
      return Response.json({ error: { message: '접수 실패' } }, { status: 422 })
    return Response.json({ runs: [{ id: 'fix', run_id: run.id }, { id: 'check', run_id: 'other' }] })
  }
  const user = openChat(reply)
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  await user.click(await screen.findByText(allLabel))
  expect(await screen.findByRole('alert')).toHaveTextContent('접수 실패')
  expect(plans).toHaveBeenCalledWith({
    repo: '/work/sample',
    tasks: tasks.map(task => ({ ...task, instructions: selectGuides('/work/sample','worker'), agent: { kind: 'claude', model: 'sonnet' } })),
  })
  await user.click(screen.getByText('다시 맡기기'))
  const started = await chatArea().findAllByRole('button', { name: / 실행 열기$/ })
  expect(started).toHaveLength(tasks.length)
  for (const button of started) {
    expect(button).toBeEnabled()
    expect(within(button.closest('article')!).queryByText('시작')).toBeNull()
  }
  cleanup()
  await useChat.persist.rehydrate()
  openChat(reply)
  await within(screen.getByRole('article', { name: 'fix' })).findByText('구현 중', { selector: 'span.badge' })
  expect(screen.queryByLabelText('fix 지시문')).toBeNull()
  expect(screen.getByRole('article', { name: '입력 확인' })).toBeVisible()
  expect(plans).toHaveBeenCalledTimes(2)
})

const reportInstruction = '아래 결과를 요약해 주세요. 추가 작업은 제안하지 마세요.'

test('저장된 보고에서만 지시문을 숨기고 사용자 문장은 그대로 표시한다', () => {
  updateConversation(currentChat().id, { messages: [
    { role: 'user', text: reportInstruction, cards: [] },
    { role: 'assistant', text: '작업 시작', cards: [] },
    { role: 'user', kind: 'report', source: 1, cards: [],
      text: ['작업 보고', reportInstruction, '**이전 결과**'].join('\n\n') },
    { role: 'assistant', text: '요약 완료', cards: [] },
  ] })
  setup(async () => Response.json([]), 'subscription', true)
  const log = within(screen.getByRole('log'))
  expect(log.getByText(reportInstruction)).toBeVisible()
  expect(log.getByText('이전 결과').tagName).toBe('STRONG')
  expect(screen.getByRole('log').textContent?.split(reportInstruction)).toHaveLength(2)
})

test('보고는 짧은 결과를 보존하고 긴 작업마다 생략 표시까지 합쳐 8000자 안에 담는다', () => {
  const long = '🔧'.repeat(4100)
  const report = workReport(['첫째' + long, '둘째 완료', '셋째' + long, '넷째' + long, '다섯째' + long])
  expect(Array.from(report).length).toBeLessThanOrEqual(8000)
  expect(Array.from(report).length).toBeGreaterThan(7996)
  const parts = report.split('\n\n').slice(2)
  expect(parts).toHaveLength(5)
  expect(parts[1]).toBe('둘째 완료')
  for (const [index, name] of ['첫째', '둘째', '셋째', '넷째', '다섯째'].entries()) {
    expect(parts[index].startsWith(name)).toBe(true)
    if (index !== 1) expect(parts[index]).toMatch(/🔧…\(뒷부분 생략\)$/u)
  }
  const single = workReport([long]).split('\n\n').at(-1)!
  expect(Array.from(single)).toHaveLength(4000)
  expect(single).toMatch(/🔧…\(뒷부분 생략\)$/u)
})

test('모든 승인 대기를 한 번 보고하고 초안을 유지하며 요약 재시도와 승인 및 거절을 처리한다', async () => {
  const notify = vi.fn()
  vi.stubGlobal('banjang', { notify })
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const calls = vi.fn()
  const decisions = vi.fn()
  const states = new Map<string, string>()
  const tasks = [{ id: 'one', task: order('첫째') }, { id: 'two', task: order('둘째') }]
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
  const input = screen.getByLabelText('메시지')
  await user.type(input, '시작{Enter}')
  await user.click(await screen.findByText(allLabel))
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
  expect(report.text).toContain(reportInstruction)
  expect(screen.getByRole('log')).not.toHaveTextContent(reportInstruction)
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
  expect(screen.getByRole('log')).not.toHaveTextContent(reportInstruction)
  expect(calls).toHaveBeenCalledTimes(3)
})

test('기본 일꾼 선택을 대화마다 복원한다', async () => {
  const user = openChat(async () => Response.json({ reply: '확인', tasks: [] }))
  await user.click(screen.getByRole('button', { name: /^AI 설정/ }))
  await user.click(screen.getByRole('button', { name: /일꾼 AI/ }))
  await user.click(screen.getByRole('radio', { name: 'Codex' }))
  const apply = screen.getByRole('button', { name: '적용' })
  await waitFor(() => expect(apply).toBeEnabled())
  await user.click(apply)
  await user.click(within(screen.getByRole('dialog', { name: 'AI 설정' })).getByText('닫기'))
  await user.type(screen.getByLabelText('메시지'), '첫 대화{Enter}')
  await screen.findByText('확인')
  const first = currentChat().id
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
  const second = currentChat().id
  cleanup()
  updateConversation(second, { worker: { kind: 'claude', model: 'opus' } })
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject({ id: second, worker: { model: 'opus' } })
  expect(useChat.getState().conversations.find(({ id }) => id === first))
    .toMatchObject({ worker: { kind: 'codex' } })
})

async function sendChatMessage(user: ReturnType<typeof userEvent.setup>, message: string) {
  await user.type(screen.getByLabelText('메시지'), message)
  await waitFor(() => expect(screen.getByRole('button', { name: '전송' })).toBeEnabled())
  await user.keyboard('{Enter}')
}

test('빈 대화에서도 패널 탭을 순환하고 실행 화면에서 전체를 최신순으로 연다', async () => {
  const older = { ...run, id: 'old', task: '이전 실행', created_at: '2026-12-09T00:00:00Z' }
  const user = setup(async (path) => {
    if (path === '/api/runs') return Response.json([older, run])
    if (path === '/api/chat') return Response.json({ reply: '답변 완료', tasks: [] })
    return Response.json({ run: older, state: 'implementing', attempt: 1, events: [] })
  }, 'subscription', true)
  const open = screen.queryByRole('button', { name: '작업 패널 열기' })
  if (open) await user.click(open)
  const panel = within(screen.getByRole('complementary', { name: '작업' }))
  const all = panelTab('일꾼')
  expect(all).toHaveAttribute('aria-selected', 'true')
  expect(await panel.findByText('아직 맡긴 작업이 없습니다.')).toBeVisible()
  all.focus()
  await user.keyboard('{ArrowLeft}')
  expect(panelTab('웹')).toHaveFocus()
  await user.keyboard('{ArrowRight}')
  expect(all).toHaveFocus()
  await sendChatMessage(user, '질문')
  await screen.findByText('답변 완료')
  expect(panel.getByText('아직 맡긴 작업이 없습니다.')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '새 대화' }))
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
  await openPanel(user)
  expect(panelTab('일꾼')).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByLabelText('전체 작업'))
  await user.click(screen.getByLabelText('실행 목록'))
  expect((await panel.findAllByRole('button', { name: /실행 보기$/ }))[0]).toHaveAccessibleName('예외 처리 실행 보기')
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
  expect(chip).toHaveClass('text-waiting')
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
  const button = await screen.findByRole('button', { name: 'claude 구독' })
  expect(usage).not.toHaveBeenCalled()
  await user.click(button)
  const panel = within(screen.getByRole('dialog', { name: '구독 사용량' }))
  expect(await panel.findByText('Claude')).toBeVisible()
  expect(panel.queryByText('Codex')).toBeNull()
  expect(await panel.findByText('20% 남음')).toHaveClass('text-waiting')
  expect(panel.getByText('21% 남음')).not.toHaveClass('text-waiting')
  expect(panel.getAllByRole('progressbar')).toHaveLength(2)
  await user.keyboard('{Escape}')
  expect(button).toHaveFocus()
  expect(button).toHaveAttribute('aria-expanded', 'false')
  await user.click(screen.getByLabelText('codex 구독'))
  const other = within(screen.getByRole('dialog', { name: '구독 사용량' }))
  expect(other.getByText('Codex')).toBeVisible()
  expect(other.getByText('확인 불가')).toBeVisible()
  expect(usage).toHaveBeenCalledTimes(1)
  await user.click(await screen.findByRole('button', { name: '새로고침' }))
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/usage?refresh=1'), expect.anything())
  await user.click(document.body)
  expect(screen.queryByRole('dialog', { name: '구독 사용량' })).toBeNull()
})

test('재연결 중에는 사용량을 요청하지 않는다', async () => {
  useUI.setState({ online: false })
  const user = setup(async () => Response.json([]))
  await user.click(await screen.findByRole('button', { name: 'claude 구독' }))
  expect(screen.getByText('엔진에 연결되면 사용량을 확인할 수 있습니다.')).toBeVisible()
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/usage'), expect.anything())
})

test('사용량 응답을 기다리는 동안 새로고침을 비활성화한다', async () => {
  useUI.setState({ online: true })
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  const user = setup(async path => path === '/api/usage' ? pending : Response.json([]))
  await user.click(await screen.findByRole('button', { name: 'claude 구독' }))
  const panel = within(screen.getByRole('dialog', { name: '구독 사용량' }))
  expect(panel.getByRole('button', { name: '조회 중…' })).toBeDisabled()
  resolve(Response.json({ error: { message: '사용량 요청 실패' } }, { status: 503 }))
  expect(await panel.findByRole('alert')).toHaveTextContent('사용량 요청 실패')
  expect(panel.getByRole('button', { name: '새로고침' })).toBeEnabled()
})

test('순서가 있는 카드는 모두 실행과 재시도에 선행 관계를 보내고 보고 전에 승인한다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const tasks = [
    { id: 'one', task: order('먼저'), branch: 'docs/readme', depends_on: [] },
    { id: 'two', task: order('다음'), depends_on: ['one'] },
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
  const expected = tasks.map((task) => ({ ...task, instructions: selectGuides('/work/sample','worker'), agent: { kind: 'claude', model: 'sonnet' } }))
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

async function openProjectSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '설정' }))
  await user.click(screen.getByRole('tab', { name: '프로젝트' }))
  return within(screen.getByRole('tabpanel', { name: '프로젝트' }))
}

test('등록된 프로젝트가 없으면 빈 목록을 안내한다', async () => {
  const user = openChat(async () => Response.json({}))
  const panel = await openProjectSettings(user)
  expect(panel.getByText('등록된 프로젝트가 없습니다.')).toBeVisible()
})

test('프로젝트 탭을 열 때만 조회하고 같은 이름의 폴더를 경로로 구분한다', async () => {
  const projects = ['/work/sample', '/other/sample', '/skip', '/plain']
  useChat.setState({ projects })
  const lookup = vi.fn(async (url: URL) => {
    const repo = url.searchParams.get('repo')
    if (repo === '/plain')
      return Response.json({ error: { message: 'Git 저장소 폴더를 골라 주세요.' } }, { status: 400 })
    return Response.json({
      ...unsetTests, repo, configured: repo !== '/work/sample',
      command: repo === '/other/sample' ? 'npm test' : null,
    })
  })
  const user = openChat(async () => Response.json({}), lookup)
  await user.click(screen.getByRole('button', { name: '설정' }))
  expect(lookup).not.toHaveBeenCalled()
  await user.click(screen.getByRole('tab', { name: '프로젝트' }))
  const panel = within(screen.getByRole('tabpanel', { name: '프로젝트' }))
  const card = (name: string) => within(panel.getByRole('region', { name }))
  expect(panel.getAllByRole('heading', { name: 'sample' })).toHaveLength(2)
  expect(await card('/work/sample').findByText('아직 정하지 않음')).toBeVisible()
  expect(await card('/other/sample').findByText('npm test')).toBeVisible()
  expect(await card('/skip').findByText('테스트 없이 진행')).toBeVisible()
  expect(await card('/plain').findByText('Git 저장소가 아닌 폴더입니다.')).toBeVisible()
  expect(card('/plain').queryByRole('button')).toBeNull()
  expect(lookup).toHaveBeenCalledTimes(projects.length)
  expect(panel.getByRole('button', { name: '/other/sample 테스트 명령 바꾸기' })).toBeVisible()
})

test('프로젝트 설정 조회에 실패하면 다시 시도한다', async () => {
  updateConversation(currentChat().id, { repo: unsetTests.repo })
  let attempts = 0
  const user = openChat(async () => Response.json({}), async () => ++attempts === 1
    ? Response.json({ error: { message: '조회 실패' } }, { status: 500 })
    : Response.json(unsetTests))
  const panel = await openProjectSettings(user)
  expect(await panel.findByRole('alert')).toHaveTextContent('조회 실패')
  await user.click(panel.getByRole('button', { name: '/work/sample 다시 시도' }))
  expect(await panel.findByText('아직 정하지 않음')).toBeVisible()
  expect(attempts).toBe(2)
})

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
  const panel = await openProjectSettings(user)
  const trigger = await panel.findByRole('button', { name: '/work/sample 테스트 명령 정하기' })
  await user.click(trigger)
  expect(screen.getByText(/저장소에서 찾은 제안/)).toBeVisible()
  expect(screen.getByRole('textbox', { name: '테스트 명령' })).toHaveValue('npm test')
  expect(screen.getByLabelText('준비 명령 (선택)')).toHaveValue('npm ci')
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(trigger).toHaveFocus()
  expect(saves).not.toHaveBeenCalled()
  await user.click(trigger)
  await user.click(screen.getByText('저장'))
  expect(await screen.findByRole('alert')).toHaveTextContent('셸 연산자')
  await user.click(screen.getByText('저장'))
  expect(await panel.findByText('npm test')).toBeVisible()
  await user.click(panel.getByRole('button', { name: '/work/sample 테스트 명령 바꾸기' }))
  expect(saves).toHaveBeenCalledWith({ repo: unsetTests.repo, command: 'npm test', setup: 'npm ci' })
  await user.click(screen.getByText('테스트 없이 진행'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(panel.getByText('테스트 없이 진행')).toBeVisible()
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
  const panel = await openProjectSettings(user)
  expect(await panel.findByText('아직 정하지 않음')).toBeVisible()
  expect(panel.getByText('테스트 설정 확인 중…')).toBeVisible()
  resolve(Response.json({ ...unsetTests, repo: '/old', configured: true, command: 'old test' }))
  expect(await panel.findByText('old test')).toBeVisible()
  await user.click(panel.getByRole('button', { name: '/work/sample 테스트 명령 정하기' }))
  expect(screen.getByRole('textbox', { name: '테스트 명령' })).toHaveValue('npm test')
})

test.each(['모두', '개별'])('%s 시작에서 미설정 거절 후 직접 다시 맡긴다', async mode => {
  const batch = mode === '모두'
  const tasks = [{ id: 'fix', task: order('수정'), branch: 'fix/login_timeout' }]
  if (batch) tasks.push({ id: 'check', task: order('확인'), branch: 'test/login_timeout' })
  updateConversation(currentChat().id, { repo: unsetTests.repo })
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    if (path === '/api/chat')
      return Response.json({ reply: '계획', tasks })
    const body = JSON.parse(String(init.body))
    expect(batch ? body.tasks[0].branch : body.branch).toBe('fix/login_timeout')
    sent(path)
    if (sent.mock.calls.length === 1)
      return Response.json({ error: { message: '테스트 명령을 먼저 정해 주세요.' } }, { status: 409 })
    return Response.json(batch ? { runs: tasks.map(({ id }) => ({ id, run_id: id })) } : { id: run.id })
  }, async (_, init) => Response.json(init.method === 'GET' ? unsetTests : {
    ...unsetTests, configured: true, command: 'npm test', setup: 'npm ci',
  }))
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  await user.click(await screen.findByText(batch ? allLabel : '시작'))
  await user.click(await screen.findByText('테스트 설정 열기'))
  await user.click(screen.getByText('저장'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await user.click(screen.getByText('테스트 설정 열기'))
  expect(screen.queryByText(/저장소에서 찾은 제안/)).toBeNull()
  expect(screen.getByRole('textbox', { name: '테스트 명령' })).toHaveValue('npm test')
  await user.click(within(screen.getByRole('dialog')).getByText('취소'))
  expect(sent).toHaveBeenCalledTimes(1)
  await user.click(screen.getByText('다시 맡기기'))
  const started = await chatArea().findAllByRole('button', { name: / 실행 열기$/ })
  expect(started).toHaveLength(tasks.length)
  for (const button of started) {
    expect(button).toBeEnabled()
    expect(within(button.closest('article')!).queryByText('시작')).toBeNull()
  }
  expect(sent.mock.calls).toEqual(Array(2).fill([batch ? '/api/plans' : '/api/runs']))
})

test('프로젝트 추가를 취소하거나 중복 선택해도 빈 대화와 프로젝트 순서를 유지한다', async () => {
  const first = currentChat().id
  const preferences = { lead: { kind: 'codex' as const }, worker: { kind: 'claude' as const, model: 'opus' } }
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
  expect(list.queryByRole('button', { name: '열기 대화 반장 기존 작업' })).toBeNull()
  const search = screen.getByRole('searchbox', { name: '프로젝트와 대화 검색' })
  await user.type(search, '기존')
  expect(list.getByRole('button', { name: '열기 대화 반장 기존 작업' })).toBeVisible()
  expect(list.queryByTitle('/work/sample')).toBeNull()
  await user.clear(search)
  await user.type(search, 'sample')
  expect(list.getByRole('button', { name: '열기 대화 반장 기존 작업' })).toBeVisible()
  await user.clear(search)
  await user.click(list.getByRole('button', { name: 'sample (/other) 새 대화' }))
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
  expect(currentChat()).toMatchObject({ ...preferences, repo: '/other/sample', path: '', messages: [] })
  expect(list.getAllByRole('button', { name: /^열기 대화/ })).toHaveLength(3)
  expect(list.queryByRole('button', { name: /목록에서 빼기/ })).toBeNull()
  cleanup()
  updateConversation(first, {}, true)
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

test('대화와 실행 화면에서 각각 해당 작업만 보이고 상세에서 돌아와도 초안을 유지한다', async () => {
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
  expect(panel.queryByRole('searchbox')).toBeNull()
  expect(panel.queryByRole('button', { name: '예외 처리 실행 보기' })).toBeNull()
  await user.click(screen.getByLabelText('전체 작업'))
  await user.click(screen.getByLabelText('실행 목록'))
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
    if (path.endsWith('/runs')) return Response.json([...runs].reverse())
    if (path.includes('/workspace/')) return Response.json({ files: [], changes: [], branch: 'main' })
    const index = Number(path.split('/').at(-1))
    reads(index)
    return Response.json({ run: runs[index], state: 'succeeded', attempt: 1,
      events: [{ type: 'step_finished', payload: { summary: '요약 ' + index } }] })
  }, 'subscription', true)
  await user.click(screen.getByLabelText('전체 작업'))
  await user.click(screen.getByLabelText('실행 목록'))
  const panel = await openPanel(user)
  await waitFor(() => expect(panel.getByLabelText('작업 1 실행 보기').title).toContain('요약 1'))
  expect(reads).toHaveBeenCalledTimes(20)
  expect(reads).not.toHaveBeenCalledWith(0)
  await user.click(panel.getByRole('button', { name: '더 보기' }))
  await waitFor(() => expect(panel.getByLabelText('작업 0 실행 보기').title).toContain('요약 0'))
  panelTab('일꾼').focus()
  await user.keyboard('{ArrowRight}')
  expect(panelTab('파일')).toHaveFocus()
  await user.keyboard('{ArrowRight}')
  expect(panelTab('변경')).toHaveFocus()
  await user.keyboard('{ArrowRight}')
  expect(panelTab('검사')).toHaveFocus()
  await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}')
  expect(panelTab('일꾼')).toHaveFocus()
  expect(panel.getByLabelText('작업 20 실행 보기').title).toContain('요약 20')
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
  await user.click(panelTab('검사'))
  expect((await panel.findByText('테스트')).parentElement).toHaveTextContent('통과')
  expect(panel.getByText('테스트').parentElement).toHaveTextContent('2회')
  expect(panel.getByText('1회 실패, 첫 시도 실패').parentElement).toHaveClass('text-failure')
  expect(panel.getByText('검토').parentElement).toHaveTextContent('실패')
  await user.click(panel.getByText('입력 검사 누락'))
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
    await user.click(panelTab('검사'))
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
  const lookup = vi.fn(async () => Response.json(unsetTests))
  const user = setup(async path => path.endsWith('/runs') ? Response.json([old, run])
    : Response.json({ run: old, state: 'awaiting_approval', attempt: 1, events }), 'subscription', true, lookup)
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  expect(await list.findByText('승인 대기')).toBeVisible()
  const panel = await openPanel(user)
  await user.click(panelTab('검사'))
  await user.click((await panel.findAllByText('병합 전 테스트 실패: 종료 코드 1'))[0])
  expect(panel.getAllByRole('button').every(button => button.hasAttribute('aria-expanded'))).toBe(true)
  expect(lookup).not.toHaveBeenCalled()
  expect(panel.getAllByText('병합 전 테스트 실패: 종료 코드 1')[0]).toHaveAttribute('aria-expanded', 'true')
  expect(panel.getByText('병합').parentElement).toHaveTextContent('아직 안 함')
  expect(panel.getByText('승인').parentElement).toHaveTextContent('진행 중')
  expect(panel.getByRole('heading', { name: run.task })).toBeVisible()
})

test('설정에서 돌아오면 메시지 초안과 열린 작업 패널이 남습니다', async () => {
  const user = setup(async path => Response.json(path.endsWith('/login') ? { state: 'idle' } : []), 'subscription', true)
  await user.type(screen.getByLabelText('메시지'), '작성 중')
  await openPanel(user)
  await user.click(screen.getByRole('button', { name: '설정' }))
  expect(screen.queryByRole('complementary', { name: '작업' })).toBeNull()
  await user.click(screen.getByRole('tab', { name: '화면' }))
  for (const [key, names] of [
    ['ArrowRight', ['프로젝트', 'AI 연결', '화면']],
    ['ArrowLeft', ['AI 연결', '프로젝트', '화면']],
  ] as const) {
    for (const name of names) {
      await user.keyboard('{' + key + '}')
      const tab = screen.getByRole('tab', { name })
      expect(tab).toHaveFocus()
      expect(tab).toHaveAttribute('aria-selected', 'true')
    }
  }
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
  await user.click(screen.getByText('AI 연결 설정'))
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
  await user.click(screen.getByText('AI 연결 설정'))
  await waitFor(() => expect(screen.getByText('로그인하기')).toBeEnabled())
  await user.click(screen.getByText('로그인하기'))
  await screen.findByText('브라우저에서 로그인해 주세요.')
  await user.click(screen.getByRole('button', { name: '대화로 돌아가기' }))
  await user.click(await screen.findByRole('button', { name: 'codex 구독' }))
  await user.click(screen.getByText('AI 연결 설정'))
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
  await user.click(screen.getByText('AI 연결 설정'))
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
  await user.click(panelTab('파일'))
  const folder = await panel.findByRole('button', { name: 'src' })
  expect(folder).toHaveAttribute('aria-expanded', 'false')
  expect(panel.queryByText('화면.ts')).toBeNull()
  await user.click(folder)
  expect(panel.getByText('화면.ts')).toBeVisible()
  await user.type(panel.getByLabelText('파일 검색'), '화면')
  expect(panel.queryByText('other.txt')).toBeNull()
  await user.click(panel.getByText('화면.ts'))
  expect(await panel.findByText('파일 본문')).toBeVisible()
  expect(screen.getByText('src/화면.ts')).toBeVisible()
  expect(screen.queryByRole('button', { name: '대화로 돌아가기' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '파일 닫기' }))
  expect(screen.getByLabelText('메시지')).toHaveFocus()
  expect(screen.queryByText('파일 본문')).toBeNull()
  expect(screen.getByLabelText('메시지')).toHaveValue('작성 중')
  expect(requests).not.toHaveBeenCalledWith('/api/workspace/changes')
})

test.each(['다시 시도', '다른 파일'])('미리보기 오류 후 목록과 탭을 유지하고 %s로 복구합니다', async (action) => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  let content = '첫 번째 본문'
  const user = setup(async path => {
    if (!path.startsWith('/api/workspace/')) return Response.json([])
    return Response.json(path.endsWith('/files')
      ? { files: ['booking.ts', 'other.ts'], branch: 'main', truncated: false }
      : { content, branch: 'main', reason: null })
  }, 'subscription', true)
  const panel = await openPanel(user)
  await user.click(panelTab('파일'))
  readerFails.mockReturnValue(true)
  try {
    await user.click(await panel.findByRole('button', { name: 'booking.ts' }))
    expect(await panel.findByText('파일을 표시하지 못했습니다.')).toBeVisible()
    expect(panelTab('파일')).toBeVisible()
    expect(panelTab('변경')).toBeVisible()
    expect(panel.getByRole('button', { name: 'other.ts' })).toBeVisible()
  } finally {
    readerFails.mockReset()
  }
  if (action === '다른 파일') content = '두 번째 본문'
  await user.click(panel.getByRole('button', { name: action === '다른 파일' ? 'other.ts' : '다시 시도' }))
  expect(await panel.findByText(content)).toBeVisible()
  expect(panel.queryByText('파일을 표시하지 못했습니다.')).toBeNull()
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
  await user.click(panelTab('변경'))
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
  await user.click(panelTab('변경'))
  await user.click(await panel.findByText('다시 시도'))
  expect(await panel.findByText('파일 1개')).toHaveTextContent('파일 1개 +40 -5')
  expect(await panel.findByText('수정한 줄')).toBeVisible()
  expect(panel.getByText('one').closest('button')).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByLabelText('메시지')).toBeVisible()
  expect(screen.queryByRole('button', { name: '대화로 돌아가기' })).toBeNull()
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
  await user.click(panelTab('변경'))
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
    messages: [{ role: 'user', text: '첫 작업', cards: [] }],
  }, true)
  await useChat.persist.rehydrate()
  newConversation('/work/sample')
  expect(currentChat()).toMatchObject({ ...defaults, messages: [] })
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

test('로그인 상태는 폴더 버튼 뒤에 표시하고 확인 후 시작 도움말을 남기지 않습니다', async () => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  openChat(async () => Response.json({}), undefined, pending)
  const chat = chatArea()
  const help = '일꾼에게 맡기기 전에 확인해요'
  const status = await chat.findByText('반장 로그인을 확인하고 있습니다.')
  const folder = chat.getByRole('button', { name: '폴더 고르기 (선택)' })
  expect(status.previousElementSibling).toBe(folder)
  expect(status).toHaveAttribute('role', 'status')
  expect(chat.queryByText(help)).toBeNull()

  finish(Response.json({
    billing_mode: 'subscription',
    agents: [{ agent: currentChat().lead.kind, method: 'subscription', detail: '' }],
  }))
  await waitFor(() => expect(status).not.toBeInTheDocument())
  expect(chat.queryByText(help)).toBeNull()
  expect(folder).toBeVisible()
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
  await user.click(panelTab('파일'))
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
  await user.click(panelTab('변경'))
  await user.click(await changes.findByText('one.MD'))
  await waitFor(() => expect(screen.getByText(/^# 설명/).tagName).toBe('PRE'))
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
  expect(screen.getByLabelText('파일 닫기')).toBeVisible()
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
  await user.click((await openPanel(user)).getByText('새로고침'))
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

test('창 너비와 목록을 바꿔도 패널 안에 파일을 유지합니다', async () => {
  vi.stubGlobal('innerWidth', 1432)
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
    vi.stubGlobal('innerWidth', 760)
    fireEvent(window, new Event('resize'))
    expect(close).toBeVisible()
    await user.click(screen.getByLabelText('접기 프로젝트 목록'))
    expect(close).toBeVisible()
    await user.click(screen.getByLabelText('펼치기 프로젝트 목록'))
    expect(close).toBeVisible()
    await user.click(close)
    const panel = await openPanel(user)
    await user.click(panel.getByText('code.ts'))
    expect(await panel.findByText('본문')).toBeVisible()
    await user.click(screen.getByLabelText('작업 패널 닫기'))
    expect(message).toBeVisible()
    expect(message).toHaveFocus()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('좁은 화면에서 대화와 파일 전환 후에도 초안과 원문 보기와 요청을 유지합니다', async () => {
  const { user } = await openDocument('내용', '쓰던 글')
  const message = screen.getByLabelText('메시지')
  expect(panelTab('파일')).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByText('원문'))
  await user.click(await screen.findByText('이 문서 고쳐 줘'))
  const input = screen.getByLabelText('어떻게 고칠까요?')
  await user.type(input, '정리')
  await user.click(screen.getByLabelText('작업 패널 닫기'))
  expect(message).toBeVisible()
  expect(message).toHaveValue('쓰던 글')
  expect(input).not.toBeVisible()
  await openPanel(user)
  expect(input).toBeVisible()
  expect(input).toHaveValue('정리')
  expect(screen.getByText('원문')).toHaveAttribute('aria-pressed', 'true')
  await user.click(screen.getByText('대화에 넣기'))
  expect(message).toHaveFocus()
  expect((message as HTMLTextAreaElement).value).toContain('정리')
  await openPanel(user)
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
    await user.click(panelTab('파일'))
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
  const button = () => screen.getByLabelText('열기 대화 반장 새 대화')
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
  expect(screen.getByLabelText('열기 대화 반장 ' + title)).toHaveFocus()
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
  expect(screen.getByLabelText('열기 대화 반장 직접 지정')).toBeVisible()
  await user.clear(search)
  await user.click(screen.getByLabelText('이름 바꾸기 대화 직접 지정'))
  await user.clear(screen.getByLabelText('대화 이름'))
  await user.keyboard('{Enter}')
  expect(screen.getByLabelText('열기 대화 반장 자동 제목')).toHaveFocus()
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
  const name = screen.getByText('반장', { selector: '.window-bar strong' })
  expect(name).toBeVisible()
  const logo = within(screen.getByLabelText('대화 목록')).getByAltText('')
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
  await user.click(chat.getByRole('button', { name: /^AI 설정/ }))
  const dialog = screen.getByRole('dialog', { name: 'AI 설정' })
  expect(within(dialog).getByText('😀123456789', { selector: 'strong' })).toBeVisible()
  await user.click(within(dialog).getByText('닫기'))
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

test.each([true, undefined])('옛 대화의 auto 값이 %s여도 내용을 복원하고 시작을 기다립니다', async auto => {
  const saved = {
    ...currentChat(), repo: '/work/sample', path: '/test.yaml', title: '이전 질문',
    worker: { kind: 'codex' }, reviewer: { kind: 'claude', model: 'opus' },
    messages: [{ role: 'user', text: '이전 질문', cards: [] }, { role: 'assistant', text: '이전 답변', cards: [] }],
  }
  const state = { ...useChat.getState(), conversations: [{ ...saved, auto }] }
  localStorage.setItem('banjang-chats', JSON.stringify({ state, version: 0 }))
  await useChat.persist.rehydrate()
  expect(currentChat()).toMatchObject(saved)
  expect(currentChat()).not.toHaveProperty('auto')
  const sent = vi.fn(async (path: string) => path === '/api/chat'
    ? Response.json({ reply: '제안', tasks: [{ id: 'one', task: order('점검') }, { id: 'two', task: order('수정') }] })
    : Response.json({ runs: [] }))
  const user = openChat(sent)
  expect(await chatArea().findByText('이전 답변')).toBeVisible()
  await sendChatMessage(user, '점검해 줘')
  expect(await screen.findByText(allLabel)).toBeEnabled()
  expect(screen.getByText('내용을 확인하고 시작해 주세요. 바꾸고 싶은 점은 대화로 말씀해 주세요.')).toBeVisible()
  expect(sent.mock.calls.map(([path]) => path)).toEqual(['/api/chat'])
  expect(window.banjang.notify).toHaveBeenCalledWith({
    chat_id: saved.id, title: '맡길 작업을 확인해 주세요', body: '이전 질문',
  })
  act(() => newConversation('/new'))
  expect(currentChat()).not.toHaveProperty('auto')
})

test('첫 대화에서는 작업 하나도 확인을 기다리고 계획을 자동 전송하지 않습니다', async () => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const sent = vi.fn(async (path: string) => path === '/api/chat'
    ? Response.json({ reply: '제안', tasks: [{ id: 'one', task: order('점검') }] })
    : Response.json({ runs: [] }))
  const user = openChat(sent)
  expect(screen.queryByRole('button', { name: /물어보고 시작|바로 시작/ })).toBeNull()
  await sendChatMessage(user, '점검해 줘')
  expect(await screen.findByText('내용을 확인하고 시작해 주세요. 바꾸고 싶은 점은 대화로 말씀해 주세요.')).toBeVisible()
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
  await user.click(card.getByRole('button', { name: 'one 실행 열기' }))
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
  await card.findByText(({ created: '대기', merging: '병합 전 테스트 및 병합 중', awaiting_approval: '승인 대기', succeeded: '완료' } as Record<string, string>)[state], { selector: '.badge' })
  expect(card.getByRole('button', { name: 'one 실행 열기' })).toBeVisible()
  expect(card.queryAllByRole('button', { name: '승인' })).toHaveLength(state === 'awaiting_approval' ? 1 : 0)
  if (['merging', 'awaiting_approval'].includes(state)) expect(card.getByText('변경 보기')).toBeVisible()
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
  closeTab(id)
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
  expect(screen.getByRole('tab', { name: '기존 질문', selected: true })).toBeVisible()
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

test.each(['개별', '모두', '재시도'])('%s 시작과 재접수에서 검토 설정을 전송하고 카드에 보존합니다', async mode => {
  const reviewer = { kind: 'codex' } as const
  const tasks = [{ id: 'a', task: order('첫 작업') }, { id: 'b', task: order('둘째 작업') }]
  updateConversation(currentChat().id, { repo: '/work/sample', reviewer })
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    if (path === '/api/chat') return Response.json({ reply: '제안', tasks })
    const body = JSON.parse(String(init.body))
    sent(path, (body.tasks ?? [body]).map((item: { reviewer: unknown }) => item.reviewer))
    if (mode === '재시도' && sent.mock.calls.length === 1)
      return Response.json({ error: { message: '접수 거절' } }, { status: 409 })
    return Response.json(mode === '개별' ? { id: run.id }
      : { runs: tasks.map(({ id }) => ({ id, run_id: id })) })
  })
  await user.type(screen.getByLabelText('메시지'), '요청{Enter}')
  if (mode === '재시도') {
    await user.click(await screen.findByText(allLabel))
    const retry = await screen.findByText('다시 맡기기')
    expect(sent).toHaveBeenCalledWith('/api/plans', [reviewer, reviewer])
    act(() => updateConversation(currentChat().id, { reviewer: { ...reviewer, model: 'custom' } }))
    await user.click(retry)
  } else {
    expect(await screen.findAllByText('검토: Codex 기본 모델')).toHaveLength(2)
    await user.click(mode === '모두' ? screen.getByText(allLabel) : screen.getAllByText('시작')[0])
  }
  await chatArea().findAllByRole('button', { name: / 실행 열기$/ })
  const chosen = mode === '재시도' ? { ...reviewer, model: 'custom' } : reviewer
  if (mode === '개별') expect(sent).toHaveBeenCalledWith('/api/runs', [chosen])
  else expect(sent).toHaveBeenLastCalledWith('/api/plans', [chosen, chosen])
  act(() => updateConversation(currentChat().id, { reviewer: null }))
  const started = currentChat().messages.flatMap(turn => turn.cards).filter(card => card.runId)
  expect(started.map(card => card.reviewer)).toEqual(Array(mode === '개별' ? 1 : 2).fill(chosen))
  expect(chatArea().queryByText(/검토: Codex/)).toBeNull()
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
  expect(report).toContain('가'.repeat(1500))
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
    expect(panelTab('웹')).toHaveAttribute('aria-selected', 'true')
    await user.click(panelTab('파일'))
    await user.click(await screen.findByText('code.ts'))
    expect(bridge.webAction).not.toHaveBeenCalledWith('close')
    expect(screen.getByLabelText('웹 닫기')).not.toBeVisible()
    await user.click(panelTab('웹'))
    expect(bridge.openWeb).toHaveBeenCalledTimes(1)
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
    expect(panelTab('웹')).toHaveAttribute('aria-selected', 'true')
    await user.click(screen.getByLabelText('작업 패널 닫기'))
    expect(bridge.webBounds).toHaveBeenLastCalledWith(null)
    await openPanel(user)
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

test('대화별로 시작한 일꾼만 순서대로 표시하고 검색과 키보드로 끝난 실행을 연다', async () => {
  const agent = currentChat().worker
  const card = (id: string, title: string) => ({ id, runId: id, task: title + ' 작업', title, agent })
  const done = card('done', '메뉴 화면')
  updateConversation(currentChat().id, {
    repo: '/work/sample',
    messages: [
      { role: 'user', text: '카페', cards: [] },
      { role: 'assistant', text: '분담', cards: [
        card('wait', '예약'), done, { id: 'later', task: '미시작', agent },
      ] },
      { role: 'user', text: '추가', cards: [] },
      { role: 'assistant', text: '추가 분담', cards: [
        done, { id: 'missing', task: '재고\n설명', agent, runId: 'missing' },
        card('failed', '결제'), card('limit', '홍보'), card('reject', '배송'),
      ] },
    ],
  })
  newConversation('')
  updateConversation(currentChat().id, {
    messages: [
      { role: 'user', text: '창고', cards: [] },
      { role: 'assistant', text: '분담', cards: [
        card('pause', '포장'), { ...card('next', '출고'), depends_on: ['pause'] },
      ] },
    ],
  })
  const rows = [
    { ...run, id: 'wait', status: 'awaiting_approval' },
    { ...run, id: 'pause', stopped: true },
    { ...run, id: 'next', status: 'created' },
    ...Object.entries({ done: 'succeeded', failed: 'failed', limit: 'usage_limited', reject: 'rejected' })
      .map(([id, status]) => ({ ...run, id, status, task: id + ' 작업', finished_at: run.created_at })),
  ]
  const requests: string[] = []
  const user = setup(async path => {
    requests.push(path)
    if (path === '/api/runs') return Response.json(rows)
    const row = rows.find(item => path === '/api/runs/' + item.id)
    if (!row) return new Promise<Response>(() => {})
    return Response.json({ run: row, state: row.status === 'running' ? 'implementing' : row.status, attempt: 1, events: [] })
  }, 'subscription', true)
  const list = within(screen.getByRole('region', { name: '대화 목록' }))
  const cafe = within(list.getByRole('group', { name: '반장 카페' }))
  const store = within(list.getByRole('group', { name: '반장 창고' }))
  expect(await cafe.findByRole('button', { name: '일꾼 예약 승인 대기' })).toBeVisible()
  expect(cafe.getByRole('button', { name: '일꾼 재고 확인 중' })).toBeVisible()
  expect(requests).not.toContain('/api/runs/missing')
  expect(cafe.getByRole('button', { name: '열기 대화 반장 카페' })).not.toHaveTextContent('승인 대기')
  expect(cafe.queryByText('포장')).toBeNull()
  expect(cafe.queryByText('미시작')).toBeNull()
  expect(store.queryByText('예약')).toBeNull()
  expect(store.getByRole('button', { name: '일꾼 포장 멈춤' })).toBeVisible()
  expect(store.getByRole('button', { name: '일꾼 출고 대기' })).toBeVisible()
  expect(cafe.queryByText('메뉴 화면')).toBeNull()
  act(() => { saveNames({ lead: '팀장', worker: '팀원' }) })
  expect(cafe.getByRole('button', { name: '열기 대화 팀장 카페' })).toBeVisible()
  const toggle = cafe.getByRole('button', { name: '끝난 팀원 4명 보기' })
  await user.click(toggle)
  expect(cafe.getAllByRole('button', { name: /^팀원 / }).map(b => b.title)).toEqual([
    '예약', '메뉴 화면', '재고', '결제', '홍보', '배송',
  ])
  for (const name of ['결제 실패', '홍보 사용량 제한', '배송 거절됨'])
    expect(cafe.getByRole('button', { name: '팀원 ' + name })).toBeVisible()
  await user.click(cafe.getByRole('button', { name: '끝난 팀원 4명 접기' }))
  expect(cafe.queryByText('메뉴 화면')).toBeNull()
  const search = screen.getByRole('searchbox')
  await user.type(search, '메뉴')
  expect(list.queryByText('창고')).toBeNull()
  const selected = cafe.getByRole('button', { name: '팀원 메뉴 화면 완료' })
  cafe.getByRole('button', { name: '팀원 예약 승인 대기' }).focus()
  await user.tab()
  expect(selected).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(await screen.findByRole('heading', { name: 'done 작업' })).toBeVisible()
  await user.clear(search)
  expect(selected).toHaveAttribute('aria-current', 'true')
  expect(selected).toBeVisible()
  expect(cafe.queryByText('결제')).toBeNull()
  await user.click(cafe.getByRole('button', { name: '팀원 예약 승인 대기' }))
  expect(cafe.queryByText('메뉴 화면')).toBeNull()
})

test('대화 탭 순서와 선택을 복원하고 닫을 때 오른쪽부터 선택합니다', async () => {
  const first = currentChat().id
  newConversation('/second')
  const second = currentChat().id
  newConversation('/third')
  const third = currentChat().id
  openConversation(second)
  await useChat.persist.rehydrate()
  expect(useChat.getState()).toMatchObject({ activeId: second, openIds: [first, second, third] })
  closeTab(second)
  expect(currentChat().id).toBe(third)
  closeTab(third)
  closeTab(first)
  expect(useChat.getState().openIds).toEqual([first])
  expect(useChat.getState().conversations).toHaveLength(3)
  openConversation(second)
  drafts.set(second, '초안')
  deleteConversation(second)
  expect(drafts.has(second)).toBe(false)
  expect(useChat.getState()).toMatchObject({ activeId: first, openIds: [first] })
})

test('탭 정보가 없거나 손상되어도 대화를 보존하고 활성 탭만 엽니다', async () => {
  const first = currentChat().id
  newConversation('/second')
  const state = useChat.getState()
  const id = state.activeId
  for (const openIds of [undefined, '잘못된 값', [], [first], [id, first, first], [id, 'deleted']]) {
    localStorage.setItem('banjang-chats', JSON.stringify({ state: { ...state, openIds }, version: 0 }))
    await useChat.persist.rehydrate()
    expect(useChat.getState()).toEqual({ ...state, openIds: [id] })
  }
})

test('키보드로 대화 탭을 이동하고 닫아도 목록과 각 대화의 초안이 남습니다', async () => {
  const user = setup(async () => Response.json([]), 'subscription', true)
  const tabs = within(screen.getByRole('tablist', { name: '열린 대화' }))
  const input = () => screen.getByLabelText('메시지')
  const first = currentChat().id
  await user.type(input(), '첫 초안')
  await user.click(screen.getByLabelText('새 대화 탭'))
  await user.click(screen.getByRole('menuitem', { name: '반장' }))
  const second = currentChat().id
  expect(second).not.toBe(first)
  await user.type(input(), '둘째 초안')
  expect(localStorage.getItem('banjang-chats')).not.toContain('초안')
  tabs.getAllByRole('tab')[1].focus()
  await user.keyboard('{ArrowLeft}')
  expect(tabs.getAllByRole('tab')[0]).toHaveFocus()
  expect(input()).toHaveValue('첫 초안')
  await user.keyboard('{ArrowRight}')
  expect(input()).toHaveValue('둘째 초안')
  await user.keyboard('{Delete}{Delete}')
  expect(tabs.getAllByRole('tab')).toHaveLength(1)
  expect(tabs.queryByRole('button')).toBeNull()
  await user.click(document.getElementById('conversation-' + second)!)
  expect(input()).toHaveValue('둘째 초안')
  await user.click(screen.getByLabelText('설정'))
  expect(tabs.queryByRole('tab', { selected: true })).toBeNull()
  await user.click(tabs.getAllByRole('tab')[0])
  expect(input()).toHaveValue('첫 초안')
})

test('다른 대화의 승인 안내에서 닫힌 탭을 열고 승인할 수 있습니다', async () => {
  seedCards()
  const first = currentChat().id
  newConversation('/other')
  closeTab(first)
  const old = { ...run, id: 'old' }
  const user = setup(async path => Response.json(path === '/api/runs' ? [old] :
    { run: old, state: 'awaiting_approval', events: [], attempt: 1 }), 'subscription', true)
  expect(await screen.findByText('반장이 승인을 기다리고 있습니다')).toBeVisible()
  act(() => { saveNames({ lead: '리더', worker: '팀원' }) })
  expect(screen.getByText('리더가 승인을 기다리고 있습니다')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '보기' }))
  expect(screen.getByRole('tab', { name: '요청 승인 대기', selected: true })).toBeVisible()
  expect(screen.queryByText(/승인을 기다리고 있습니다/)).toBeNull()
  expect(screen.getByRole('button', { name: '팀원 첫 작업 승인 대기' })).toBeVisible()
  expect(await screen.findByRole('button', { name: '승인' })).toBeEnabled()
})

test('승인 대기가 여러 건이면 마지막으로 승인을 요청한 작업의 대화부터 안내합니다', async () => {
  const agent = { kind: 'claude' as const, model: 'sonnet' }
  for (const id of ['earlier', 'later']) {
    updateConversation(currentChat().id, { messages: [
      { role: 'user', text: id, cards: [] },
      { role: 'assistant', text: '처리', cards: [{ id, task: '처리', agent, runId: id }] },
    ] })
    newConversation()
  }
  const rows = ['earlier', 'later'].map(id => ({ ...run, id }))
  const user = setup(async path => {
    if (path === '/api/runs') return Response.json(rows)
    const row = rows.find(item => path.endsWith('/' + item.id))!
    return Response.json({ run: row, state: 'awaiting_approval', attempt: 1, events: [{
      type: 'state_changed', payload: { to: 'awaiting_approval' }, seq: 1,
      created_at: row.id === 'later' ? '2026-12-11T12:00:00Z' : run.created_at,
    }] })
  }, 'subscription', true)
  await chatArea().findByText('외 1개')
  expect(chatArea().getByText('later')).toBeVisible()
  await user.click(chatArea().getByText('보기'))
  expect(currentChat().title).toBe('later')
  expect(chatArea().getByText('earlier')).toBeVisible()
  expect(chatArea().queryByText('외 1개')).toBeNull()
})

test('크게 보기에서 작게 보기와 대화 탭으로 돌아와도 초안을 유지합니다', async () => {
  vi.stubGlobal('innerWidth', 1280)
  try {
    const user = setup(async () => Response.json([]), 'subscription', true)
    const message = screen.getByLabelText('메시지')
    await user.type(message, '쓰던 초안')
    for (const tab of [false, true]) {
      await user.click(screen.getByLabelText('크게 보기'))
      expect(message).not.toBeVisible()
      await user.click(tab ? within(screen.getByLabelText('열린 대화')).getByRole('tab') : screen.getByLabelText('작게 보기'))
      expect(message).toBeVisible()
      expect(message).toHaveValue('쓰던 초안')
    }
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each([409, 503, 200])('펼친 일꾼의 변경 조회 %i와 대화 전환을 처리합니다', async status => {
  seedCards()
  const worker = { ...run, id: 'old', repo: '/work/sample', task: '첫 작업' }
  const requests = vi.fn()
  const user = setup(async path => {
    if (path.endsWith('/runs')) return Response.json([worker])
    if (path.endsWith('/changes')) {
      requests()
      return status === 200 ? Response.json({ branch: 'feature/a', truncated: false, changes: [
        { path: 'one.ts', additions: 2, deletions: 1, status: 'modified' },
      ] }) : Response.json({ error: { message: '조회 실패' } }, { status })
    }
    if (path.endsWith('/diff')) return Response.json({ branch: 'feature/a', content: '@@ -1 +1 @@\n-a\n+b' })
    return Response.json({ run: worker, state: 'implementing', attempt: 1, events: [
      mergeEvents[0], { type: 'step_started', created_at: new Date(Date.now() - 72000).toISOString(), payload: {} },
    ] })
  }, 'subscription', true)
  expect(requests).not.toHaveBeenCalled()
  const panel = await openPanel(user)
  await panel.findByText(/1분/)
  await waitFor(() => expect(requests).toHaveBeenCalledTimes(1))
  if (status === 200) {
    expect(await panel.findByText('one.ts')).toBeVisible()
    await user.click(panel.getByText('변경 보기'))
    expect(panelTab('변경')).toHaveTextContent('변경 1')
    expect(panel.getByLabelText('보는 곳')).toHaveValue('old')
    expect(await panel.findByText('one.ts')).toBeVisible()
    expect(requests).toHaveBeenCalledTimes(1)
    await user.click(panelTab('일꾼'))
  } else if (status === 409) {
    await waitFor(() => expect(panel.queryByText('변경 보기')).toBeNull())
    expect(panel.queryByText(/변경 조회 실패/)).toBeNull()
  } else expect(await panel.findByText(/변경 조회 실패/)).toBeVisible()
  act(() => newConversation())
  expect(await panel.findByText('아직 맡긴 작업이 없습니다.')).toBeVisible()
  expect(panel.queryByText('첫 작업')).toBeNull()
})

test('변경을 갱신해도 선택한 경로를 유지하고 사라지면 처음으로 돌아갑니다', async () => {
  updateConversation(currentChat().id, { repo: run.repo })
  let paths = ['one', 'two']
  const user = setup(async path => {
    if (path.endsWith('/changes')) return Response.json({ branch: 'main', truncated: false,
      changes: paths.map(path => ({ path, status: 'modified', additions: 1, deletions: 1 })) })
    if (path.endsWith('/diff')) return Response.json({ content: '변경 원문' })
    return Response.json([])
  }, 'subscription', true)
  const panel = await openPanel(user)
  await user.click(panelTab('변경'))
  expect((await panel.findByText('one')).closest('button')).toHaveAttribute('aria-pressed', 'true')
  await user.click(panel.getByText('two'))
  paths = ['three', 'two']
  await user.click(panel.getByText('새로고침'))
  await panel.findByText('three')
  expect(panel.getByText('two').closest('button')).toHaveAttribute('aria-pressed', 'true')
  paths = ['three']
  await user.click(panel.getByText('새로고침'))
  await waitFor(() => expect(panel.getByText('three').closest('button')).toHaveAttribute('aria-pressed', 'true'))
})

test('승인 대기부터 끝난 일꾼까지 정렬하고 대기와 완료 행은 한 줄로 남깁니다', async () => {
  const repo = '/work/sample'
  const tasks = [
    ['done', '완료 작업', 'succeeded'], ['wait', '후속 작업', 'created'],
    ['stop', '중단 작업', 'testing'], ['work', '먼저 만든 작업', 'implementing'],
    ['review', '승인 작업', 'awaiting_approval'], ['next', '나중에 만든 작업', 'testing'],
  ]
  const runs = tasks.map(([id, task, state], i) => ({
    ...run, repo, id, task, state, stopped: id === 'stop',
    created_at: new Date(Date.UTC(2026, 1, i + 1)).toISOString(),
    status: id === 'done' ? state : 'running', finished_at: id === 'done' ? run.created_at : null,
  }))
  updateConversation(currentChat().id, { repo, messages: [
    { role: 'user', text: '요청', cards: [] },
    { role: 'assistant', text: '계획', cards: [...runs].reverse().map(({ id, task }) => ({
      id, task, title: task, runId: id, agent: { kind: 'claude' as const },
      depends_on: id === 'wait' ? ['review'] : [],
    })) },
  ] })
  const user = setup(async path => {
    if (path.endsWith('/runs')) return Response.json(runs)
    if (path.endsWith('/diff')) return Response.json({ diff: '' })
    const item = runs.find(run => path.endsWith('/' + run.id))!
    return Response.json({ run: item, state: item.state, attempt: 1,
      events: [{ type: 'step_finished', payload: { summary: item.id + ' 결과' } }] })
  }, 'subscription', true)
  const panel = await openPanel(user)
  await panel.findByText('승인 작업 다음에 시작')
  await waitFor(() => expect(panel.getAllByRole('button', { name: /실행 보기$/ }).map(button => button.textContent))
    .toEqual(['승인 작업', '먼저 만든 작업', '나중에 만든 작업', '중단 작업', '후속 작업', '완료 작업']))
  expect(panel.getByText('완료')).toBeVisible()
  expect(panel.queryByText('done 결과')).toBeNull()
  expect(panel.queryByText('wait 결과')).toBeNull()
  expect(panel.getByText('stop 결과')).toBeVisible()
  expect(panel.getAllByText('작업 멈추기')).toHaveLength(2)
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/workspace/changes'), expect.anything())
})

test('전체 작업에서 목록 조회를 재시도하고 빈 목록에서도 새 순서표를 고릅니다', async () => {
  const chooseWorkflow = vi.fn().mockResolvedValue('/plans/start.yaml')
  Object.defineProperty(window, 'banjang', { configurable: true, value: { chooseWorkflow } })
  let attempts = 0
  const user = setup(async () => attempts++ ? Response.json([]) :
    Response.json({ error: { message: '전체 조회 실패' } }, { status: 500 }), 'subscription', true)
  await user.click(screen.getByLabelText('전체 작업'))
  expect(await screen.findByRole('alert')).toHaveTextContent('전체 조회 실패')
  await user.click(screen.getByText('다시 시도하기'))
  expect(await screen.findByText('아직 맡긴 작업이 없습니다')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '새 실행' }))
  expect(await screen.findByRole('dialog', { name: '새 실행' })).toBeVisible()
  expect(chooseWorkflow).toHaveBeenCalledOnce()
})

test('전체 작업의 끝난 줄은 펼친 20개만 읽고 더 보기와 끝남 필터에서도 캐시를 공유합니다', async () => {
  const runs = Array.from({ length: 21 }, (_, i) => ({ ...run, status: 'succeeded', id: String(i),
    task: '완료 항목 ' + i, finished_at: run.created_at }))
  const reads = vi.fn()
  const user = setup(async path => {
    if (path.endsWith('/runs')) return Response.json(runs)
    const item = runs[Number(path.split('/').at(-1))]
    reads(item.id)
    return Response.json({ run: item, state: 'succeeded', attempt: 1, events: [] })
  }, 'subscription', true)
  await user.click(screen.getByLabelText('전체 작업'))
  const fold = await screen.findByRole('button', { name: '끝난 일꾼 21명 보기' })
  expect(reads).not.toHaveBeenCalled()
  await user.click(fold)
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(20))
  await user.click(within(screen.getByRole('main')).getByText('더 보기'))
  expect(await screen.findByText('완료 항목 20')).toBeVisible()
  await user.click(screen.getByRole('tab', { name: /끝남 21/ }))
  expect(screen.getByText('완료 항목 0')).toBeVisible()
  expect(reads).toHaveBeenCalledTimes(21)
})

test('전체 작업에서 상세를 유지하며 필터를 이동하고 닫으면 줄로 초점을 돌려줍니다', async () => {
  const user = openChat(async () => Response.json({}))
  await openPanel(user)
  await user.click(screen.getByLabelText('접기 프로젝트 목록'))
  await user.click(screen.getByLabelText('전체 작업'))
  expect(screen.queryByLabelText('작업 패널 열기')).toBeNull()
  expect(screen.queryByRole('tablist', { name: '작업 패널' })).toBeNull()
  expect(screen.queryByLabelText('펼치기 프로젝트 목록')).toBeNull()
  expect(await screen.findByText('대화에 없는 작업')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '반장별로 묶기' }))
  expect(screen.queryByText('대화에 없는 작업')).toBeNull()
  const worker = await screen.findByRole('button', { name: /예외 처리/ })
  await user.click(worker)
  await user.keyboard('{Escape}')
  expect(worker).toHaveFocus()
  await user.click(worker)
  await user.click(screen.getByRole('tab', { name: /전체 1/ }))
  await user.keyboard('{ArrowRight}')
  expect(screen.getByRole('tab', { name: /승인 대기 0/ })).toHaveFocus()
  expect(screen.getByText('해당 상태의 작업이 없습니다')).toBeVisible()
  expect(screen.getByLabelText('작업 상세')).toBeVisible()
  await user.keyboard('{ArrowLeft}')
  await user.click(screen.getByLabelText('상세 닫기'))
  expect(screen.getByRole('button', { name: /예외 처리/ })).toHaveFocus()
  await user.click(screen.getByRole('button', { name: /예외 처리/ }))
  await user.click(screen.getByText('진행과 기록 보기'))
  expect(await screen.findByRole('tablist', { name: '실행 상세' })).toBeVisible()
  await user.click(screen.getByText('전체 작업으로'))
  await user.click(within(screen.getByRole('tablist', { name: '열린 대화' })).getByRole('tab'))
  expect(screen.getByLabelText('펼치기 프로젝트 목록')).toBeVisible()
  expect(screen.getByRole('tablist', { name: '작업 패널' })).toBeVisible()
})

test.each(['approve','reject','revise','resume','stop','discard'])('전체 작업의 %s 요청은 기존 결정을 통해 한 번만 보냅니다', async action => {
  const stopped = action === 'resume' || action === 'discard'
  const waiting = !stopped && action !== 'stop'
  const item = { ...run, stopped }
  const sent = vi.fn()
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  const user = setup(async (path, init) => {
    if (init.method === 'POST') {
      sent(path, init.body)
      return Response.json({ id: run.id, state: 'implementing' })
    }
    if (path.endsWith('/runs')) return Response.json([item])
    if (path.includes('/workspace/')) return Response.json({ changes: [], truncated: false })
    if (path.endsWith('/diff')) return pending
    return Response.json({ run: item, state: waiting ? 'awaiting_approval' : 'implementing', attempt: 1,
      events: [{ type: 'step_finished', payload: { summary: '최근 작업 요약' } }] })
  }, 'subscription', true)
  await user.click(screen.getByLabelText('전체 작업'))
  await user.click(await screen.findByRole('button', { name: /예외 처리/ }))
  const detail = within(screen.getByLabelText('작업 상세'))
  await detail.findByText('최근 작업 요약')
  if (waiting) {
    const approve = detail.getByLabelText('승인하고 병합하기')
    expect(approve).toBeDisabled()
    resolve(Response.json({ diff: 'diff' }))
    await waitFor(() => expect(approve).toBeEnabled())
    if (action === 'approve') await user.click(approve)
    if (action === 'reject') {
      await user.click(detail.getByText('거절'))
      expect(detail.getByText('거절하기')).toBeDisabled()
      await user.type(detail.getByLabelText('거절 사유'), '다시 검토')
      await user.click(detail.getByText('거절하기'))
    }
    if (action === 'revise') {
      await user.click(detail.getByText('고칠 점 말하기'))
      await user.type(detail.getByRole('textbox'), '다시 검토')
      await user.click(detail.getByText('다시 맡기기'))
    }
  } else if (action === 'discard') {
    await user.click(detail.getByText('버리기'))
    await user.click(within(detail.getByRole('dialog')).getByText('버리기'))
  } else await user.click(detail.getByText(stopped ? '이어서 하기' : '작업 멈추기'))
  await waitFor(() => expect(sent).toHaveBeenCalledOnce())
  expect(sent.mock.calls[0][0]).toBe('/api/runs/abc/' + action)
  if (action === 'reject') expect(JSON.parse(sent.mock.calls[0][1])).toEqual({ reason: '다시 검토' })
  if (action === 'revise') expect(JSON.parse(sent.mock.calls[0][1])).toEqual({ feedback: '다시 검토' })
})

test('전체 작업에서 작업 폴더 조회 409는 정리 안내로 표시합니다', async () => {
  const user = setup(async path => {
    if (path.endsWith('/runs')) return Response.json([run])
    if (path.includes('/workspace/')) return Response.json({ error: { message: '정리됨' } }, { status: 409 })
    return Response.json({ run, state: 'implementing', attempt: 1, events: [mergeEvents[0]] })
  }, 'subscription', true)
  await user.click(screen.getByLabelText('전체 작업'))
  await user.click(await screen.findByRole('button', { name: /예외 처리/ }))
  expect(await screen.findByText('작업 폴더가 정리되어 변경 내용을 볼 수 없습니다.')).toBeVisible()
  expect(screen.queryByText(/409/)).toBeNull()
})

test('상세에서 선택한 실행만 변경을 읽고 파일을 바꾸면 해당 코드와 선행 작업을 표시합니다', async () => {
  const changes = vi.fn()
  const parent = { ...run, id: 'parent', task: '예약 확인' }
  let patch = 0
  const user = setup(async path => {
    if (path.endsWith('/runs')) return Response.json([run, parent])
    if (path.endsWith('/workspace/changes')) {
      changes()
      return Response.json({ branch: 'work', truncated: false, changes: ['one.ts','two.ts'].map(name => ({
        path: name, status: 'modified', old_path: null, additions: 3, deletions: 1,
      })) })
    }
    if (path.endsWith('/workspace/diff')) return Response.json({
      branch: 'work', reason: null, content: patch++ ? 'second change' : 'first change',
    })
    return Response.json({ run: path.endsWith('/parent') ? parent : run, state: 'reviewing', attempt: 1,
      events: [mergeEvents[0], { type: 'dependencies_set', payload: { depends_on: [{ id: 'p', run_id: 'parent' }] } },
        { type: 'state_changed', payload: { from: 'testing', to: 'reviewing', reason: '성공' } }] })
  }, 'subscription', true)
  await user.click(screen.getByLabelText('전체 작업'))
  const worker = await screen.findByRole('button', { name: /예외 처리/ })
  expect(await within(worker).findByLabelText('5단계 중 3단계 검토')).toBeVisible()
  expect(changes).not.toHaveBeenCalled()
  await user.click(worker)
  const detail = within(screen.getByLabelText('작업 상세'))
  expect(await detail.findByText('first change')).toBeVisible()
  expect(detail.getByText('예약 확인')).toBeVisible()
  expect(detail.getByText('통과')).toBeVisible()
  expect(detail.getByText('+6')).toBeVisible()
  expect(detail.getByText('-2')).toBeVisible()
  await user.click(detail.getByText('two.ts'))
  expect(await detail.findByText('second change')).toBeVisible()
  expect(changes).toHaveBeenCalledOnce()
})

test('기존 대화와 알 수 없는 종류는 반장으로 열고 빈 대화는 종류별로 재사용합니다', async () => {
  const lead = currentChat()
  for (const kind of [undefined, 'unknown']) {
    const state = { ...useChat.getState(), conversations: [{ ...lead, kind }] }
    localStorage.setItem('banjang-chats', JSON.stringify({ state, version: 0 }))
    await useChat.persist.rehydrate()
    expect(currentChat().kind).toBeUndefined()
  }
  newConversation('', undefined, false, 'worker')
  const worker = currentChat().id
  expect(worker).not.toBe(lead.id)
  newConversation()
  expect(currentChat().id).toBe(lead.id)
  newConversation('', undefined, false, 'worker')
  expect(currentChat().id).toBe(worker)
  newConversation('/new')
  expect(currentChat().kind).toBeUndefined()
})

test.each(['새 대화', '새 대화 탭', 'sample 새 대화'])('%s 메뉴에서 초점과 키보드로 일꾼을 선택합니다', async label => {
  updateConversation(currentChat().id, { repo: '/work/sample' })
  const user = openChat(async () => Response.json({}))
  const trigger = screen.getByRole('button', { name: label })
  await user.click(trigger)
  expect(screen.getByRole('menu')).toHaveAttribute('data-floating')
  const [lead, worker] = screen.getAllByRole('menuitem')
  expect(lead).toHaveFocus()
  await user.keyboard('{ArrowUp}')
  expect(worker).toHaveFocus()
  await user.keyboard('{ArrowDown}')
  expect(lead).toHaveFocus()
  await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus()
  await user.click(trigger)
  await user.click(document.body)
  expect(screen.queryByRole('menu')).toBeNull()
  expect(trigger).toHaveFocus()
  await user.click(trigger)
  await user.keyboard('{ArrowDown}{Enter}')
  expect(currentChat()).toMatchObject({ kind: 'worker', repo: '/work/sample' })
  expect(screen.getByPlaceholderText('시킬 일을 적어 주세요')).toHaveAttribute('maxlength', '4000')
  expect(screen.getByRole('tab', { name: '일꾼 새 대화' })).toHaveAttribute('title', '일꾼 새 대화')
})

test('폴더 없는 일꾼은 예시를 초안으로만 넣고 담당과 검토만 설정합니다', async () => {
  useNames.setState({ worker: '도우미' })
  newConversation('', undefined, false, 'worker')
  const post = vi.fn(async () => Response.json({}))
  const user = openChat(post)
  expect(screen.getByText(/도우미가 바로 시작합니다/)).toBeVisible()
  await user.click(screen.getByText('오타 수정'))
  expect(screen.getByLabelText('메시지')).toHaveValue('README에서 오타만 찾아 고쳐 주세요.')
  expect(screen.getByText('일을 시키려면 프로젝트 폴더를 고르세요')).toBeVisible()
  expect(screen.getByLabelText('전송')).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'AI 설정' }))
  const settings = within(screen.getByRole('dialog'))
  expect(settings.queryByText('반장')).toBeNull()
  expect(settings.getByText('도우미')).toBeVisible()
  expect(settings.getByText('검토')).toBeVisible()
  expect(post).not.toHaveBeenCalled()
})

test.each([false, true])('담당 또는 검토의 구독 로그인이 필요하면 전송을 막습니다 (검토 %s)', async review => {
  newConversation('/work/sample', undefined, false, 'worker')
  if (review) updateConversation(currentChat().id, { worker: { kind: 'codex' }, reviewer: currentChat().lead })
  const user = setup(async () => Response.json([]), 'unknown', true)
  await user.type(screen.getByLabelText('메시지'), '수정{Enter}')
  expect(await screen.findByText(/구독으로 로그인한 .* AI를 선택하세요/)).toBeVisible()
  expect(screen.getByLabelText('전송')).toBeDisabled()
  expect(currentChat().messages).toHaveLength(0)
})

test('빠른 중복 전송과 재접속에도 한 번만 맡기고 승인 대기와 완료를 반장에게 보고하지 않습니다', async () => {
  newConversation('/work/sample', undefined, false, 'worker')
  updateConversation(currentChat().id, { reviewer: { kind: 'codex' } })
  const post = vi.fn()
  let done = false
  const mount = () => setup(async (path, init) => {
    if (init.method === 'POST') {
      post(path, JSON.parse(String(init.body)))
      return Response.json({ id: run.id })
    }
    const status = done ? 'succeeded' : 'awaiting_approval'
    const item = { ...run, repo: '/work/sample', status, finished_at: done ? run.created_at : null }
    return Response.json(path === '/api/runs' ? [item] : {
      run: item, state: status, attempt: 1, events: [
        { seq: 1, type: 'step_finished', payload: { step: 'implementing', summary: '제목 수정 완료' } },
      ],
    })
  }, 'subscription', true)
  const user = mount()
  fireEvent.change(screen.getByLabelText('메시지'), { target: { value: '제목 수정\n한 줄만' } })
  const send = screen.getByLabelText('전송')
  await waitFor(() => expect(send).toBeEnabled())
  await user.dblClick(send)
  expect(await within(screen.getByRole('region', { name: '일꾼 대화' })).findByText('제목 수정 완료')).toBeVisible()
  expect(post).toHaveBeenCalledWith('/api/runs', expect.objectContaining({
    repo: '/work/sample', task: '제목 수정\n한 줄만', title: '제목 수정', reviewer: { kind: 'codex' },
  }))
  expect(currentChat().messages).toHaveLength(2)
  expect(screen.queryByLabelText('메시지')).toBeNull()
  const row = within(screen.getByRole('group', { name: '일꾼 제목 수정' }))
  expect(row.getByRole('button', { name: '열기 대화 일꾼 제목 수정 승인 대기' })).toBeVisible()
  expect(row.getAllByText('제목 수정')).toHaveLength(1)
  await user.click(screen.getByText('새 일꾼'))
  expect(currentChat()).toMatchObject({ repo: '/work/sample', messages: [], kind: 'worker' })
  expect(await screen.findByText('일꾼이 승인을 기다리고 있습니다')).toBeVisible()
  await user.click(screen.getByLabelText('열기 대화 일꾼 제목 수정 승인 대기'))
  await user.click(screen.getByLabelText('전체 작업'))
  expect(await screen.findByText('반장 없이 맡긴 작업')).toBeVisible()
  expect(screen.getByText('반장 0명, 일꾼 1명')).toBeVisible()
  cleanup()
  done = true
  await useChat.persist.rehydrate()
  mount()
  expect(await within(screen.getByRole('region', { name: '일꾼 대화' })).findByText('제목 수정 완료')).toBeVisible()
  expect(currentChat().messages).toHaveLength(2)
  expect(post).toHaveBeenCalledTimes(1)
})

test.each([409, 500])('직접 실행 실패 뒤 필요한 설정을 저장하고 수동으로만 다시 맡깁니다 (%s)', async status => {
  newConversation(unsetTests.repo, undefined, false, 'worker')
  const post = vi.fn()
  const user = openChat(async path => {
    post(path)
    if (post.mock.calls.length === 1) return Response.json({
      error: { message: status === 409 ? '테스트 명령을 먼저 정해 주세요.' : '실행 실패' },
    }, { status })
    return Response.json({ id: run.id })
  }, async (_, init) => Response.json(init.method === 'GET' ? unsetTests : {
    ...unsetTests, configured: true, command: 'npm test', setup: 'npm ci',
  }))
  await user.type(screen.getByLabelText('메시지'), '수정{Enter}')
  if (status === 409) {
    await user.click(await screen.findByText('테스트 설정 열기'))
    await user.click(screen.getByText('저장'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  } else expect(await screen.findByText(/실행 실패.*접수 결과/)).toBeVisible()
  expect(post).toHaveBeenCalledTimes(1)
  await user.click(screen.getByText('다시 맡기기'))
  expect(await screen.findByLabelText('수정 실행 열기')).toBeVisible()
  expect(post.mock.calls).toEqual([['/api/runs'], ['/api/runs']])
})

test('접수 중 다시 열어도 자동 실행하지 않고 문서 의견을 보존합니다', async () => {
  newConversation(run.repo, undefined, false, 'worker')
  updateConversation(currentChat().id, { messages: [
    { role: 'user', text: '수정', cards: [] },
    { role: 'assistant', text: '수정', dispatch: 'starting',
      cards: [{ id: 'work', task: '수정', agent: currentChat().worker }] },
  ] })
  await useChat.persist.rehydrate()
  const { user } = await openDocument('본문')
  expect(screen.getByText(/접수 결과를 확인할 수 없습니다/)).toBeVisible()
  await user.click(screen.getByText('이 문서 고쳐 줘'))
  const feedback = screen.getByLabelText('어떻게 고칠까요?')
  await user.type(feedback, '맞춤법 확인')
  await user.click(screen.getByText('대화에 넣기'))
  expect(screen.getByText(/입력창이 없어/)).toBeVisible()
  expect(feedback).toHaveValue('맞춤법 확인')
  expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})

test('직접 만든 일꾼은 한 줄에서 이름을 바꾸고 삭제할 수 있습니다', async () => {
  newConversation('/work/sample', undefined, false, 'worker')
  const id = currentChat().id
  const user = openChat(async () => Response.json({}))
  const group = within(screen.getByRole('group', { name: '일꾼 새 대화' }))
  expect(screen.queryByRole('button', { name: /^컨텍스트/ })).toBeNull()
  await user.click(group.getByLabelText('이름 바꾸기 대화 새 대화'))
  fireEvent.change(screen.getByLabelText('대화 이름'), { target: { value: '문구 수정' } })
  await user.keyboard('{Enter}')
  expect(screen.getByRole('tab', { name: '일꾼 문구 수정' })).toBeVisible()
  expect(currentChat()).toMatchObject({ id, kind: 'worker', customTitle: '문구 수정' })
  await user.click(group.getByLabelText('삭제하기 대화 문구 수정'))
  await user.click(group.getByText('삭제'))
  expect(useChat.getState().conversations.some(item => item.id === id)).toBe(false)
})

test('담당 로그인만 유효해도 실행하고 응답이 끊기면 확인 전까지 재시작하지 않습니다', async () => {
  newConversation('/work/sample', undefined, false, 'worker')
  updateConversation(currentChat().id, { worker: { kind: 'codex' } })
  const post = vi.fn()
  const mount = () => setup(async (path, init) => {
    if (init.method === 'POST') {
      post(path)
      throw new Error('연결 끊김')
    }
    return Response.json([])
  }, 'unknown', true)
  const user = mount()
  await user.type(screen.getByLabelText('메시지'), '오타 수정')
  await waitFor(() => expect(screen.getByLabelText('전송')).toBeEnabled())
  await user.keyboard('{Enter}{Enter}')
  expect(await screen.findByText(/접수 결과를 확인할 수 없습니다/)).toBeVisible()
  cleanup()
  await useChat.persist.rehydrate()
  mount()
  expect(await screen.findByText(/접수 결과를 확인할 수 없습니다/)).toBeVisible()
  expect(post.mock.calls).toEqual([['/api/runs']])
})

test('자동 압축 설정은 손상된 항목만 기본값으로 복원합니다', () => {
  expect(readContextSettings()).toEqual({ auto: true, percent: 80 })
  localStorage.setItem('banjang-context', '{')
  expect(readContextSettings()).toEqual({ auto: true, percent: 80 })
  for (const percent of [-5, 100, 52, 55.5, '60']) {
    localStorage.setItem('banjang-context', JSON.stringify({ auto: false, percent }))
    expect(readContextSettings()).toEqual({ auto: false, percent: 80 })
  }
  localStorage.setItem('banjang-context', '{"auto":1,"percent":95}')
  expect(readContextSettings()).toEqual({ auto: true, percent: 95 })
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error() })
  try {
    chooseContextSettings({ auto: false, percent: 50 })
    expect(useContextSettings.getState()).toEqual({ auto: false, percent: 50 })
  } finally {
    save.mockRestore()
  }
})

const fullContext = { used: 60, window: 100, source: 'reported' as const }
function longHistory(length = 6001) {
  return [
    { role: 'user' as const, text: '앞', cards: [] },
    { role: 'assistant' as const, text: '가'.repeat(length - 1), cards: [] },
  ]
}

test('자동을 꺼도 압축 기준을 바꾸면 노란색 안내가 바로 바뀌고 설정이 저장됩니다', async () => {
  updateConversation(currentChat().id, { context: fullContext })
  const user = setup(async path => Response.json(path.endsWith('/login') ? { state: 'idle' } : []), 'subscription', true)
  const chip = () => screen.getByRole('button', { name: '컨텍스트 60%' })
  expect(chip()).not.toHaveClass('text-waiting')
  await user.click(screen.getByRole('button', { name: '설정' }))
  await user.click(screen.getByRole('tab', { name: 'AI 연결' }))
  const toggle = screen.getByRole('checkbox', { name: '자동으로 압축하기' })
  expect(toggle).toBeChecked()
  await user.click(toggle)
  const range = screen.getByRole('slider', { name: '압축 기준' })
  expect(range).toBeEnabled()
  fireEvent.change(range, { target: { value: '60' } })
  expect(range).toHaveAttribute('aria-valuetext', '60%')
  expect(readContextSettings()).toEqual({ auto: false, percent: 60 })
  await user.click(screen.getByText('대화로 돌아가기'))
  expect(chip()).toHaveClass('text-waiting')
  expect(chip().title).toContain('압축을 권장합니다')
})

test.each([
  { used: 5999, window: 10000, auto: true, length: 6001 },
  { used: 60, window: 100, auto: false, length: 6001 },
  { used: 60, window: null, auto: true, length: 6001 },
  { used: null, window: 100, auto: true, length: 6001 },
  { used: 60, window: 100, auto: true, length: 6000 },
])('자동 압축 조건을 충족하지 않으면 바로 보냅니다 %j', async ({ used, window, auto, length }) => {
  chooseContextSettings({ auto, percent: 60 })
  updateConversation(currentChat().id, { messages: longHistory(length), context: { ...fullContext, used, window } })
  const post = vi.fn(async () => Response.json({ reply: '바로 답변', tasks: [] }))
  const user = openChat(post)
  await sendChatMessage(user, '추가')
  await screen.findByText('바로 답변')
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith('/api/chat', expect.anything())
})

test('같은 긴 기록도 일꾼 대화에서는 압축하지 않습니다', () => {
  chooseContextSettings({ percent: 60 })
  const chat = { ...currentChat(), context: fullContext, messages: longHistory() }
  const turns = [...chat.messages, { role: 'user' as const, text: '추가', cards: [] }]
  expect(shouldCompact(chat, turns)).toBe(true)
  expect(shouldCompact({ ...chat, kind: 'worker' }, turns)).toBe(false)
})

test('정확히 기준에 도달하면 앞 대화만 압축하고 답변 재시도에서 요약을 재사용합니다', async () => {
  chooseContextSettings({ percent: 60 })
  const messages = longHistory()
  updateConversation(currentChat().id, { messages, context: fullContext })
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    sent(path, JSON.parse(String(init.body)).messages)
    if (path.endsWith('/compact')) return Response.json({ summary: '앞 요약', context: fullContext })
    if (sent.mock.calls.length === 2) return Response.json({}, { status: 500 })
    return Response.json({ reply: '재시도 성공', tasks: [] })
  })
  await sendChatMessage(user, '추가')
  await user.click(await screen.findByRole('button', { name: '다시 시도' }))
  await screen.findByText('재시도 성공')
  const chat = ['/api/chat', [{ role: 'user', text: '지난 대화 요약: 앞 요약' }, { role: 'user', text: '추가' }]]
  expect(sent.mock.calls).toEqual([
    ['/api/chat/compact', [...messages.map(({ role, text }) => ({ role, text })), { role: 'user', text: '여기까지 요약해 주세요.' }]],
    chat, chat,
  ])
  expect(currentChat().contextStart).toBe(2)
  expect(currentChat().messages).toHaveLength(4)
  expect(screen.getByText('여기까지 압축됨')).toBeVisible()
})

test.each([500, 200])('자동 압축 오류나 빈 요약은 원래 기록으로 한 번만 보냅니다 (%s)', async status => {
  chooseContextSettings({ percent: 60 })
  const messages = longHistory()
  const replyContext = { ...fullContext, used: 1 }
  updateConversation(currentChat().id, { messages, context: fullContext })
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    if (path.endsWith('/compact')) return Response.json({ summary: '  ' }, { status })
    sent(path, JSON.parse(String(init.body)).messages)
    return Response.json({ reply: '원래 답변', tasks: [], context: replyContext })
  })
  await sendChatMessage(user, '추가')
  await screen.findByText('원래 답변')
  expect(sent.mock.calls).toEqual([['/api/chat', [
    ...messages.map(({ role, text }) => ({ role, text })), { role: 'user', text: '추가' },
  ]]])
  expect(currentChat()).toMatchObject({ contextStart: 0, context: replyContext })
  expect(currentChat().summary).toBeUndefined()
  await user.click(screen.getByText('컨텍스트 1%'))
  const notice = screen.getByText('자동 압축을 하지 못해 원래 대화로 보냈습니다.')
  await user.click(screen.getByText('초기화'))
  await user.click(screen.getByText('컨텍스트'))
  expect(screen.queryByText(notice.textContent!)).toBeNull()
})

test('자동 압축 중 다른 대화에 대기 표시가 섞이지 않고 삭제 후 답변을 요청하지 않습니다', async () => {
  chooseContextSettings({ percent: 60 })
  const id = currentChat().id
  updateConversation(id, { messages: longHistory(), context: fullContext })
  let finish!: (value: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const post = vi.fn(() => pending)
  const user = openChat(post)
  await sendChatMessage(user, '추가')
  const label = '앞 대화를 요약하고 있습니다.'
  await waitFor(() => expect(screen.getAllByText(label)).toHaveLength(2))
  act(() => { newConversation() })
  expect(screen.queryByText(label)).toBeNull()
  await act(async () => {
    deleteConversation(id)
    finish(Response.json({ summary: '삭제된 대화', context: fullContext }))
    await pending
  })
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith('/api/chat/compact', expect.anything())
})

test('압축 도중 변경된 요약과 모델은 늦게 도착한 결과로 덮지 않습니다', async () => {
  chooseContextSettings({ percent: 60 })
  const id = currentChat().id
  updateConversation(id, { messages: longHistory(), context: fullContext })
  const sent = vi.fn()
  const user = openChat(async (path, init) => {
    if (path.endsWith('/compact')) {
      updateConversation(id, { contextStart: 2, summary: '새 요약', lead: { kind: 'codex' } })
      return Response.json({ summary: '늦은 요약', context: fullContext })
    }
    sent(JSON.parse(String(init.body)))
    return Response.json({ reply: '변경 후 답변', tasks: [], context: fullContext })
  })
  await sendChatMessage(user, '추가')
  await screen.findByText('변경 후 답변')
  expect(currentChat().summary).toBe('새 요약')
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({
    lead: { kind: 'codex' },
    messages: [{ role: 'user', text: '지난 대화 요약: 새 요약' }, { role: 'user', text: '추가' }],
  }))
})
