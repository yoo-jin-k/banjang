// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { initial } from './libraryFixture'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { order } from './workOrderFixture'
import { Workspace } from '../src/renderer/src/App'
import { WorkOrderCard } from '../src/renderer/src/WorkOrderCard'
import { LibraryScreen } from '../src/renderer/src/LibraryScreen'
import { AppliedInstructions } from '../src/renderer/src/AppliedInstructions'
import { createApi, type Detail } from '../src/renderer/src/api'
import { drafts, newConversation, useChat } from '../src/renderer/src/chatStore'
import {
  problem,
  loadLibrary,
  migrate,
  saveLibrary,
  selectGuides,
  useLibrary,
  type Guide,
} from '../src/renderer/src/library'

const repo = '/work/sample'
const worker: Guide = {
  id: 'w',
  name: '확인',
  body: '테스트해 주세요.',
  kind: 'guide',
  enabled: true,
  overrides: {},
  repo,
  lead: false,
  worker: true,
}
const lead: Guide = {
  ...worker,
  id: 'l',
  name: '설명',
  body: '설명해 주세요.',
  repo: '',
  lead: true,
  worker: false,
}
const button = (name: string) => screen.getByRole('button', { name })

const readLibrary = () => useLibrary.getState().items
beforeEach(() => {
  useLibrary.setState({ ...useLibrary.getInitialState(), items: initial, defaults: initial })
  vi.stubGlobal('banjang', {
    library: {
      save: vi.fn().mockResolvedValue('saved'),
      load: vi.fn(async (value: string) => ({
        ...migrate(JSON.parse(value), initial),
        defaults: initial,
        revision: 'first',
      })),
      list: vi.fn(async () => [{ name: 'backup', time: 1, guide: 1, template: 0, skill: 0 }]),
      preview: vi.fn(async () => [worker, { ...initial[0], body: '수정' }]),
      importFile: vi.fn().mockRejectedValue(Error('잘못된 파일')),
    },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  drafts.clear()
  useLibrary.setState(useLibrary.getInitialState())
  useChat.setState(useChat.getInitialState(), true)
})

test('처음에만 예시를 만들고 잘못된 값과 중복을 따로 거릅니다', async () => {
  expect(readLibrary()).toHaveLength(23)
  expect(selectGuides(repo, 'worker')).toHaveLength(8)
  localStorage.setItem(
    'banjang-library',
    JSON.stringify([null, lead, {}, lead, { ...worker, body: ' ' }, worker]),
  )
  await loadLibrary()
  expect(readLibrary()).toEqual([lead, worker])
  await saveLibrary(readLibrary())
  expect(selectGuides(repo, 'worker')).toEqual([
    { kind: 'guide', name: worker.name, body: worker.body },
  ])
  expect(selectGuides('/other', 'worker')).toEqual([])
  expect(selectGuides('/other', 'lead')[0].name).toBe(lead.name)
  expect(problem({ ...worker, body: '가'.repeat(1001) }, [])).toBeTruthy()
  expect(problem({ ...worker, worker: false }, [])).toBeTruthy()
  expect(problem({ ...worker, name: lead.name }, [lead])).toBeTruthy()
  await saveLibrary([])
  expect(readLibrary()).toEqual([])
  vi.mocked(window.banjang.library.save).mockRejectedValueOnce(Error('쓰기 실패'))
  await saveLibrary([lead])
  expect(useLibrary.getState().warning).toContain('저장하지 못했어요')
  expect(useLibrary.getState().items).toEqual([])
})

test('설정 범위는 같은 이름만 상위 폴더를 붙이고 전체 경로를 보존합니다', async () => {
  useChat.setState({ projects: [repo, '/work/other'] })
  await saveLibrary([{ ...worker, repo: '/archive/sample' }])
  render(<LibraryScreen narrow visible />)
  for (const [name, path] of [
    ['work/sample', repo],
    ['archive/sample', '/archive/sample'],
    ['other', '/work/other'],
  ]) {
    const option = screen.getByRole('option', { name })
    expect(option).toHaveAttribute('title', path)
    expect(option).toHaveAttribute('value', path)
  }
})

test('계획서 보기에서는 목록과 하위 제목을 구분하고 태그를 글자로 표시합니다', async () => {
  const task = order('수정').replace('- 목록', '- <b>목록</b>\n- 화면')
  const agent = useChat.getState().conversations[0].worker
  render(
    <WorkOrderCard
      card={{ id: 'fix', agent, task, planned: true }}
      locked={false}
      change={vi.fn()}
    />,
  )
  expect(screen.getByRole('heading', { name: '완료 기준' })).toBeVisible()
  expect(screen.getByText('목록이 보여요').tagName).toBe('LI')
  await userEvent.click(button('계획서 모두 보기'))
  expect(screen.getByRole('heading', { name: '수정할 파일', level: 4 })).toBeVisible()
  const item = screen.getByText('<b>목록</b>')
  expect(item.tagName).toBe('LI')
  expect(item.nextElementSibling).toHaveTextContent('화면')
})

test('지침을 만들고 켜고 고치고 삭제하며 좁은 화면에서 초점을 돌려줍니다', async () => {
  const user = userEvent.setup()
  render(<LibraryScreen narrow visible />)
  await user.click(button('새 지침'))
  await user.click(button('저장'))
  expect(screen.getByRole('alert')).toHaveTextContent('이름')
  await user.type(screen.getByLabelText('이름'), '검토')
  await user.type(screen.getByLabelText(/AI에게 전할 내용/), '확인')
  await user.click(button('저장'))
  const toggle = screen.getByRole('switch', { name: '검토' })
  expect(toggle).toBeChecked()
  expect(readLibrary().at(-1)?.enabled).toBe(true)
  await user.click(toggle)
  expect(toggle).not.toBeChecked()
  await user.click(toggle)
  expect(selectGuides(repo, 'worker').at(-1)?.body).toBe('확인')
  await user.click(screen.getByRole('button', { name: /검토/ }))
  await user.type(screen.getByLabelText('이름'), '하기')
  await user.click(button('편집 닫기'))
  await user.click(button('계속 쓰기'))
  await user.click(button('저장'))
  await user.click(screen.getByRole('button', { name: /검토하기/ }))
  await user.click(button('편집 닫기'))
  expect(screen.getByRole('button', { name: /검토하기/ })).toHaveFocus()
  await user.click(screen.getByRole('button', { name: /검토하기/ }))
  await user.click(button('삭제'))
  await user.click(button('삭제하기'))
  expect(readLibrary().some((x) => x.name === '검토하기')).toBe(false)
})

test('탭 이동 전 편집 내용을 확인합니다', async () => {
  const user = userEvent.setup()
  render(<LibraryScreen narrow={false} visible />)
  await user.click(button('새 지침'))
  await user.type(screen.getByLabelText('이름'), '초안')
  await user.click(screen.getByRole('tab', { name: '템플릿' }))
  expect(screen.getByText('저장하지 않은 내용이 있어요.')).toBeVisible()
  await user.click(button('버리기'))
  expect(screen.getByRole('tab', { name: '템플릿' })).toHaveFocus()
  await user.keyboard('{ArrowLeft}')
  expect(button('새 지침')).toBeVisible()
})

test('기록에 보관한 지침만 펼칩니다', async () => {
  const detail = {
    events: [{ payload: { workflow: { instructions: [null, {}, worker] } } }],
  } as unknown as Detail
  render(<AppliedInstructions detail={detail} />)
  await userEvent.click(screen.getByText('적용한 지침 1개'))
  expect(screen.getByText(worker.body)).toBeVisible()
})

function workspace(mode: 'direct' | 'card' | 'plan' | 'chat', interview?: unknown) {
  newConversation(repo, undefined, false, mode === 'direct' ? 'worker' : undefined)
  useLibrary.setState({ items: [...readLibrary(), worker, lead] })
  const calls = vi.fn()
  const context = { used: 80, window: 100, source: 'reported' }
  const tasks = [
    { id: 'fix', task: order('수정') },
    { id: 'check', task: order('확인') },
  ]
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    if (path.endsWith('/status'))
      return Response.json({
        agents: ['claude', 'codex'].map((agent) => ({ agent, method: 'subscription' })),
      })
    if (init.method !== 'POST') {
      if (path.endsWith('/runs')) return Response.json([])
      if (path.includes('/workspace/'))
        return Response.json({ files: [], changes: [], branch: 'main' })
      return Response.json({ configured: true })
    }
    calls(path, JSON.parse(String(init.body)))
    if (path.endsWith('/compact')) return Response.json({ summary: '요약', context })
    if (path.endsWith('/chat'))
      return Response.json({
        reply: '답변',
        interview,
        context,
        tasks: mode === 'chat' ? [] : mode === 'plan' ? tasks : tasks.slice(0, 1),
      })
    return Response.json({ error: { message: '접수 실패' } }, { status: 422 })
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Workspace api={createApi({ port: 1234, token: 'test' })} />
    </QueryClientProvider>,
  )
  return {
    user: userEvent.setup(),
    calls,
    input: screen.getByLabelText('메시지') as HTMLTextAreaElement,
  }
}

test.each(['direct', 'card', 'plan', 'chat'] as const)(
  '%s 요청에 대상 지침만 보냅니다',
  async (mode) => {
    const { user, input, calls } = workspace(mode)
    await user.type(input, '요청')
    await waitFor(() => expect(button('전송')).toBeEnabled())
    await user.click(button('전송'))
    await waitFor(() => expect(calls).toHaveBeenCalled())
    if (mode !== 'direct')
      expect(calls).toHaveBeenCalledWith(
        '/api/chat',
        expect.objectContaining({ instructions: selectGuides(repo, 'lead') }),
      )
    if (mode === 'chat') {
      await user.click(await screen.findByRole('button', { name: '컨텍스트 80%' }))
      await user.click(screen.getByText('압축하기'))
      await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
      expect(calls.mock.calls[1][0]).toBe('/api/chat/compact')
      for (const key of ['instructions', 'templates', 'skills'])
        expect(calls.mock.calls[1][1]).not.toHaveProperty(key)
      return
    }
    const expected = expect.objectContaining({ instructions: selectGuides(repo, 'worker') })
    if (mode === 'plan') {
      await user.click(await screen.findByText('모두 시작 (한 번에 2개씩)'))
      await user.click(await screen.findByText('다시 맡기기'))
      await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
      for (const [path, body] of calls.mock.calls.slice(1)) {
        expect(path).toBe('/api/plans')
        expect(body.tasks).toEqual([expected, expected])
      }
    } else {
      if (mode === 'card') await user.click(await screen.findByRole('button', { name: '시작' }))
      await waitFor(() => expect(calls).toHaveBeenCalledWith('/api/runs', expected))
    }
  },
)

test.each(['direct', 'chat'] as const)(
  '%s 템플릿은 초안을 보존하고 빈칸을 선택합니다',
  async (mode) => {
    const { user, input, calls } = workspace(mode)
    await user.type(input, '초안')
    await user.click(button('템플릿'))
    await user.keyboard('{ArrowDown}{Escape}')
    expect(button('템플릿')).toHaveFocus()
    await user.click(button('템플릿'))
    await user.keyboard('{Enter}')
    const selection = () => input.value.slice(input.selectionStart, input.selectionEnd)
    expect(input.value).toMatch(/^초안\n\n\[\[기능 이름/)
    expect(selection()).toBe('[[기능 이름]]')
    expect(screen.getByText('아직 채우지 않은 빈칸이 있어요.')).toBeVisible()
    fireEvent.keyDown(input, { key: 'Tab', isComposing: true })
    expect(selection()).toBe('[[기능 이름]]')
    await user.tab()
    expect(selection()).toBe('[[쓰는 사람과 이유]]')
    for (let i = 0; i < 7; i++) await user.tab()
    expect(input).not.toHaveFocus()
    const full = '가'.repeat(mode === 'direct' ? 4000 : 8000)
    fireEvent.change(input, { target: { value: full } })
    await user.click(button('템플릿'))
    await user.keyboard('{Enter}')
    expect(input.value).toBe(full)
    expect(screen.getByText(/템플릿을 넣으면/)).toBeVisible()
    expect(calls).not.toHaveBeenCalled()
    await user.click(button('템플릿'))
    await user.click(screen.getByText('지침함에서 템플릿 관리하기'))
    expect(button('새 템플릿')).toBeVisible()
    await user.click(button('대화'))
    expect(input.value).toBe(full)
  },
)

test('템플릿 편집 중 화면을 바꾸면 내용이 남고 저장한 템플릿을 복원합니다', async () => {
  await saveLibrary([])
  const user = userEvent.setup()
  const screenFor = (visible: boolean) => <LibraryScreen narrow={false} visible={visible} />
  const view = render(screenFor(true))
  await user.click(screen.getByRole('tab', { name: '템플릿' }))
  await user.click(button('새 템플릿'))
  await user.type(screen.getByLabelText('이름'), '정리')
  await user.type(screen.getByLabelText('언제 쓰나요'), '정리할 때')
  const input = screen.getByLabelText(/^내용/)
  fireEvent.change(input, { target: { value: '[[주제]] 정리하기' } })
  expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(false)
  view.rerender(screenFor(false))
  view.rerender(screenFor(true))
  expect(screen.getByLabelText(/^내용/)).toHaveValue('[[주제]] 정리하기')
  await user.click(button('저장'))
  expect(readLibrary()).toEqual([
    expect.objectContaining({
      kind: 'template',
      enabled: true,
      name: '정리',
      body: '[[주제]] 정리하기',
    }),
  ])
})

test('프로젝트와 항목 전환 전에 초안을 보호하고 프로젝트만 다른 설정을 되돌립니다', async () => {
  newConversation(repo)
  const user = userEvent.setup()
  render(<LibraryScreen narrow={false} visible />)
  await user.click(button('새 지침'))
  await user.type(screen.getByLabelText('이름'), '초안')
  await user.click(screen.getByRole('button', { name: /시킨 것만 고치기/ }))
  await user.click(button('계속 쓰기'))
  expect(screen.getByLabelText('이름')).toHaveValue('초안')
  await user.selectOptions(screen.getByLabelText('설정 범위'), repo)
  await user.click(button('버리기'))
  const toggle = screen.getByRole('switch', { name: '시킨 것만 고치기' })
  await user.click(toggle)
  expect(toggle).not.toBeChecked()
  await user.click(button('전체 설정 따르기'))
  expect(toggle).toBeChecked()
  await user.click(screen.getByRole('button', { name: /시킨 것만 고치기/ }))
  expect(screen.getByLabelText('설정 범위')).toHaveValue('')
})

test('추천 답을 기존 초안 뒤에 모두 넣고 길면 초안을 유지합니다', async () => {
  const { user, input, calls } = workspace('chat', {
    understood: '요청 이해',
    todo: ['할 일 하나'],
    assumptions: ['가정 하나'],
    questions: [
      { text: '첫 질문', suggestion: '첫 답' },
      { text: '두 번째 질문', suggestion: '두 번째 답' },
    ],
  })
  await user.type(input, '요청')
  await waitFor(() => expect(button('전송')).toBeEnabled())
  await user.click(button('전송'))
  await screen.findByText('이렇게 이해했어요')
  expect(screen.getByText('가정 하나')).toBeVisible()
  await user.type(input, '초안')
  await user.click(button('추천 답 넣기'))
  expect(input).toHaveValue('초안\n\n첫 질문\n첫 답\n\n두 번째 질문\n두 번째 답')
  const full = '가'.repeat(8000)
  fireEvent.change(input, { target: { value: full } })
  await user.click(button('추천 답 넣기'))
  expect(screen.getByRole('alert')).toHaveTextContent('8000자')
  expect(input).toHaveValue(full)
  expect(calls).toHaveBeenCalledTimes(1)
})

test.each(['card', 'plan'] as const)(
  '%s 시작과 재시도 전에 빈 완료 기준을 막습니다',
  async (mode) => {
    const { user, input, calls } = workspace(mode)
    await user.type(input, '요청')
    await waitFor(() => expect(button('전송')).toBeEnabled())
    await user.click(button('전송'))
    const expand = (await screen.findAllByText('계획서 모두 보기'))[0]
    await user.click(expand)
    expect(screen.getByRole('heading', { name: '문서화' })).toBeVisible()
    await user.click(screen.getAllByText('글로 고치기')[0])
    const editor = screen.getByLabelText('fix 지시문')
    expect(editor).toHaveValue(order('수정'))
    fireEvent.change(editor, { target: { value: order('수정').replace('목록이 보여요', '') } })
    await user.click(button('다 고쳤어요'))
    await user.click(button(mode === 'plan' ? '모두 시작 (한 번에 2개씩)' : '시작'))
    await screen.findByText('빈칸이 있어요: 완료 기준')
    if (mode === 'plan') {
      await user.click(button('다시 맡기기'))
      await screen.findByText('빈칸이 있어요: 완료 기준')
    }
    expect(calls).toHaveBeenCalledTimes(1)
  },
)

test.each(['direct', 'card'] as const)(
  '%s 스킬 키보드 선택과 초점 복귀, 시작 시점의 본문을 확인합니다',
  async (mode) => {
    const { user, input, calls } = workspace(mode)
    await user.type(input, '요청')
    await waitFor(() => expect(button('전송')).toBeEnabled())
    if (mode === 'card') await user.click(button('전송'))
    const trigger = await screen.findByRole('button', {
      name: mode === 'direct' ? '스킬' : '스킬 바꾸기',
    })
    await user.click(trigger)
    expect(screen.getByRole('checkbox', { name: '클린 코드' })).toHaveFocus()
    await user.keyboard(' ')
    await user.click(screen.getByRole('checkbox', { name: '화면 만들기' }))
    await user.click(screen.getByRole('checkbox', { name: '데이터 구조' }))
    expect(screen.getByRole('checkbox', { name: '서버 기능' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    await act(async () => {
      await saveLibrary(
        readLibrary()
          .filter((x) => x.name !== '화면 만들기')
          .map((x) =>
            x.name === '클린 코드'
              ? { ...x, body: '최신 내용' }
              : x.name === '데이터 구조'
                ? { ...x, enabled: false }
                : x,
          ),
      )
    })
    expect(screen.getByText(/보낼 수 없는 스킬/)).toHaveTextContent('화면 만들기, 데이터 구조')
    await user.click(button(mode === 'direct' ? '전송' : '시작'))
    await waitFor(() => expect(calls.mock.calls.at(-1)?.[0]).toBe('/api/runs'))
    const body = calls.mock.calls.at(-1)![1]
    expect(body).not.toHaveProperty('skills')
    expect(body.instructions.filter((x: { kind: string }) => x.kind === 'skill')).toEqual([
      { kind: 'skill', name: '클린 코드', body: '최신 내용' },
    ])
  },
)

test('저장 실패 후 편집 글과 오류를 유지합니다', async () => {
  vi.mocked(window.banjang.library.save).mockRejectedValueOnce(Error('권한 부족'))
  useLibrary.setState({ defaults: null })
  render(<LibraryScreen narrow visible />)
  expect(screen.queryByText('기본 내용 다시 넣기')).toBeNull()
  const user = userEvent.setup()
  await user.click(button('새 지침'))
  await user.type(screen.getByLabelText('이름'), '초안')
  await user.type(screen.getByLabelText(/AI에게 전할 내용/), '남길 글')
  await user.click(button('저장'))
  expect(await screen.findByRole('alert')).toHaveTextContent('권한 부족')
  expect(screen.getByLabelText(/AI에게 전할 내용/)).toHaveValue('남길 글')
  expect(readLibrary()).toEqual(initial)
})

test('가져오기 실패와 되돌리기 비교는 확인 전까지 저장하지 않습니다', async () => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false
      },
    },
  })
  const user = userEvent.setup()
  render(<LibraryScreen visible narrow />)
  await user.click(button('백업과 복구'))
  await user.click(button('가져오기'))
  expect(await screen.findByText('잘못된 파일')).toBeVisible()
  await user.click(button('예전 내용으로 되돌리기'))
  await user.click(await screen.findByRole('button', { name: /지침 1개/ }))
  for (const [title, name] of [
    ['돌아오는 항목', worker.name],
    ['사라지는 항목', initial[1].name],
    ['내용이 바뀌는 항목', initial[0].name],
  ])
    expect(screen.getByText(title).parentElement).toHaveTextContent(name)
  expect(window.banjang.library.save).not.toHaveBeenCalled()
  await user.click(button('확인하고 바꾸기'))
  expect(readLibrary()).toHaveLength(2)
  expect(readLibrary()[0]).toEqual(worker)
})
test('지침함을 읽는 동안 요청을 막고 실패하면 안내합니다', async () => {
  const { user, input, calls } = workspace('chat')
  act(() => {
    useLibrary.setState({ loading: true })
  })
  await user.type(input, '요청')
  expect(button('전송')).toBeDisabled()
  await user.keyboard('{Enter}')
  expect(calls).not.toHaveBeenCalled()
  act(() => {
    useLibrary.setState({ loading: false, failed: true, items: [] })
  })
  expect(screen.getByText(/지침 없이 보내요/)).toBeVisible()
  await waitFor(() => expect(button('전송')).toBeEnabled())
})

test('연속으로 켜고 끄면 직전 저장 결과에 이어서 적용합니다', async () => {
  let finish!: (revision: string) => void
  vi.mocked(window.banjang.library.save).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  render(<LibraryScreen narrow visible />)
  const toggle = screen.getByRole('switch', { name: initial[0].name })
  fireEvent.click(toggle)
  fireEvent.click(toggle)
  await waitFor(() => expect(window.banjang.library.save).toHaveBeenCalledTimes(1))
  expect(toggle).toBeChecked()
  await act(async () => {
    finish('revision-1')
  })
  await waitFor(() =>
    expect(window.banjang.library.save).toHaveBeenLastCalledWith(initial, 'revision-1'),
  )
  expect(toggle).toBeChecked()
})
