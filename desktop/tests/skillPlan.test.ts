// @vitest-environment jsdom
import { afterEach, expect, test } from 'vitest'
import { order } from './workOrderFixture'
import { parseOrder } from '../src/renderer/src/workOrder'
import { requestHistory } from '../src/renderer/src/requestHistory'
import {
  activeConversation,
  useChat,
  updateConversation,
  type Turn,
} from '../src/renderer/src/chatStore'
import { shouldCompact } from '../src/renderer/src/Chat'
import {
  readContextSettings,
  chooseContextSettings,
  useContextSettings,
} from '../src/renderer/src/contextSettings'
import {
  changeSetting,
  enabled,
  migrate,
  restoreDefaults,
  problem,
  checkedInstructions,
  chatGuidance,
  useLibrary,
  workerSkills,
} from '../src/renderer/src/library'
import { initial } from './libraryFixture'

useLibrary.setState({ items: initial, defaults: initial })
const current = () => activeConversation(useChat.getState())
const repo = '/sample'
const interview = {
  understood: '이해',
  todo: ['할 일'],
  questions: [{ text: '어디', suggestion: '여기' }],
  assumptions: ['가정'],
}
const card = {
  id: 'one',
  agent: current().worker,
  task: order('첫 작업'),
  planned: true,
  skills: ['클린 코드'],
}

afterEach(() => {
  useChat.setState(useChat.getInitialState(), true)
  useLibrary.setState({ items: initial })
  useContextSettings.setState(useContextSettings.getInitialState())
  localStorage.clear()
})

test('전체 기본값과 전용 항목, 프로젝트별 선택과 따르기를 복원합니다', () => {
  for (const item of initial) {
    expect(
      problem(
        item,
        initial.filter((x) => x !== item),
      ),
    ).toBe('')
    expect(enabled(item, repo)).toBe(true)
    expect(item.repo).toBe('')
    const off = changeSetting(item, repo, false)
    expect(enabled(off, repo)).toBe(false)
    expect(enabled(off, '/else')).toBe(true)
    const only = { ...item, repo }
    expect(enabled(only, '/else')).toBe(false)
    expect(enabled(only, repo)).toBe(true)
    const on = changeSetting({ ...item, enabled: false }, repo, true)
    expect(enabled(on, repo)).toBe(true)
    expect(enabled(changeSetting(on, repo, undefined), repo)).toBe(false)
  }
  const items = initial.map((x) => (x.name === '클린 코드' ? changeSetting(x, repo, false) : x))
  useLibrary.setState({ items })
  expect(migrate(items, initial).items).toEqual(items)
  expect(workerSkills(repo).some((x) => x.name === '클린 코드')).toBe(false)
  expect(chatGuidance('')).not.toHaveProperty('skills')
  expect(chatGuidance('')).not.toHaveProperty('templates')
  expect(chatGuidance(repo)).toMatchObject({
    skills: workerSkills(repo).map(({ name, when }) => ({ name, when })),
  })
})

test('옛 저장값은 초기화하고 새 형식의 잘못된 값만 거릅니다', () => {
  localStorage.setItem(
    'banjang-library',
    JSON.stringify([{ kind: 'template', id: 'a', name: '옛 양식', body: '내용' }]),
  )
  expect(migrate(JSON.parse(localStorage.getItem('banjang-library')!), initial).items).toEqual(
    initial,
  )
  const skill = initial.find((x) => x.kind === 'skill')!
  localStorage.setItem(
    'banjang-library',
    JSON.stringify([
      { ...skill, category: '오류' },
      { ...skill, when: ' ' },
      { ...skill, overrides: { '/a': 1 } },
      { ...skill, when: 'a'.repeat(201) },
      { ...skill, body: 'a'.repeat(3001) },
      skill,
    ]),
  )
  expect(migrate(JSON.parse(localStorage.getItem('banjang-library')!), initial).items).toEqual([
    skill,
  ])
  const changed = { ...skill, body: '수정한 내용' }
  const restored = restoreDefaults([changed])
  expect(restored).toHaveLength(initial.length)
  expect(restored[0]).toEqual(changed)
  expect(restoreDefaults(restored)).toEqual(restored)
})

test('지침과 스킬 합계의 경계값을 확인합니다', () => {
  const instruction = { kind: 'guide' as const, name: '규칙', body: '가'.repeat(1000) }
  const items = Array.from({ length: 30 }, () => instruction)
  expect(checkedInstructions(items).instructions).toEqual(items)
  expect(() => checkedInstructions([...items, instruction])).toThrow('30개')
  expect(() =>
    checkedInstructions([
      ...items.slice(1),
      { ...instruction, kind: 'skill', body: instruction.body + '더' },
    ]),
  ).toThrow('30000자')
})

test('계획서의 필수 제목과 내용, 하위 제목, 빈 목록을 확인합니다', () => {
  const text = card.task
  const result = parseOrder(text)
  expect(result.title).toBe('첫 작업')
  expect(result.error).toBe('')
  expect(result.sections).toHaveLength(9)
  for (const { number, name, text: body } of result.sections.slice(0, 8)) {
    expect(parseOrder(text.replace('## ' + number + '. ' + name, '')).error).toBeTruthy()
    expect(parseOrder(text.replace(body, '')).error).toBeTruthy()
  }
  for (const label of [
    '수정할 파일',
    '참고만 할 파일',
    'TC 파일 위치',
    '확인할 상황',
    '실행 방법',
  ]) {
    expect(parseOrder(text.replace('### ' + label, '')).error).toContain(label)
    expect(
      parseOrder(text.replace(new RegExp('### ' + label + '\\n[^\\n]+'), '### ' + label)).error,
    ).toContain(label)
  }
  expect(parseOrder(text.replace('목록이 보여요', '없음')).error).toBe('빈칸이 있어요: 완료 기준')
  expect(parseOrder(text.replace('목록 만들기', '없음')).error).toContain('작업 목록')
  expect(parseOrder(text.replace('목록이 보여요', '')).error).toContain('완료 기준')
})

test('작업 요약에는 요구사항만 사용하고 비어 있으면 이유나 제목을 대신 쓰지 않습니다', () => {
  expect(parseOrder(card.task).requirement).toBe('목록 표시')
  expect(parseOrder(card.task.replace('목록 표시', '')).requirement).toBe('')
  expect(parseOrder(card.task.replace('요구사항: 목록 표시', '')).requirement).toBe('')
})

test('이모지가 포함된 4000자 계획서와 앞선 대화를 함께 복원합니다', async () => {
  const task = card.task + '🙂'.repeat(4000 - [...card.task].length)
  const messages: Turn[] = [
    { role: 'user', text: '질문', cards: [] },
    { role: 'assistant', text: '답변', cards: [{ ...card, task }] },
  ]
  updateConversation(current().id, { messages })
  await useChat.persist.rehydrate()
  expect(current().messages).toMatchObject(messages)
  const raw = JSON.parse(localStorage.getItem('banjang-chats')!)
  raw.state.conversations[0].messages[1].cards[0].task += '가'
  localStorage.setItem('banjang-chats', JSON.stringify(raw))
  await useChat.persist.rehydrate()
  expect(current().messages).toHaveLength(0)
})

test('대화를 복원할 때 망가진 인터뷰와 스킬만 제외합니다', async () => {
  const messages: Turn[] = [
    { role: 'user', text: '질문', cards: [] },
    { role: 'assistant', text: '답변', cards: [card], interview },
  ]
  updateConversation(current().id, { messages })
  await useChat.persist.rehydrate()
  expect(current().messages).toMatchObject(messages)
  const raw = JSON.parse(localStorage.getItem('banjang-chats')!)
  const turn = raw.state.conversations[0].messages[1]
  turn.interview.questions = [null]
  turn.cards[0].skills = ['이름', 1]
  localStorage.setItem('banjang-chats', JSON.stringify(raw))
  await useChat.persist.rehydrate()
  expect(current().messages[1]).toMatchObject({
    text: '답변',
    interview: null,
    cards: [{ skills: [], planned: true }],
  })
})

test('최근 계획을 고르게 나누고 인터뷰를 포함한 실제 요청 길이로 압축합니다', () => {
  const chat = { ...current(), context: { used: 0, window: 100, source: 'reported' as const } }
  const question: Turn = { role: 'user', text: '요청', cards: [] }
  const answer: Turn = { role: 'assistant', text: '답변', interview, cards: [card] }
  const latest: Turn = {
    ...answer,
    cards: ['가', '나', '다'].map((id) => ({ ...card, id, task: id.repeat(4000) })),
  }
  const turns = [question, answer, question, latest, question]
  const { messages } = requestHistory(chat, turns)
  expect(messages[1].text).toContain('추천 답: 여기')
  expect(messages[1].text).not.toContain('첫 작업')
  const text = messages[3].text
  expect(text.startsWith('답변')).toBe(true)
  expect(text.length).toBeLessThanOrEqual(8000)
  for (const ch of ['가', '나', '다']) expect(text).toContain(ch.repeat(2500))
  expect(latest.text).toBe('답변')
  chooseContextSettings({ percent: 0 })
  expect(shouldCompact(chat, turns)).toBe(true)
  expect(shouldCompact(chat, turns.slice(0, 3))).toBe(false)
})

test.each([0, 40, 95, -5, 100, 42])('압축 기준 %i를 복원합니다', (percent) => {
  localStorage.setItem('banjang-context', JSON.stringify({ percent }))
  expect(readContextSettings().percent).toBe([0, 40, 95].includes(percent) ? percent : 80)
})
