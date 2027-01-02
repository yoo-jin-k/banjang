// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { ConversationText } from '../src/renderer/src/ConversationText'

afterEach(cleanup)

test('답변의 서식과 줄바꿈을 유지하고 태그와 외부 그림은 글자로 표시한다', () => {
  const text = [
    '**완료**',
    '다음 줄 <id> <날짜>',
    '',
    '- `예약`',
    '- ![설명](https://example.org/photo.png)',
    '',
    '<img src="https://example.org/image.png">',
  ].join('\n')
  const { container } = render(<ConversationText text={text} openWeb={vi.fn()} />)
  expect(screen.getByText('완료').tagName).toBe('STRONG')
  expect(container.querySelector('p')?.textContent).toBe('완료\n다음 줄 <id> <날짜>')
  expect(screen.getByText('예약').tagName).toBe('CODE')
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(container).toHaveTextContent('그림: 설명')
  expect(container.querySelector('img')).toBeNull()
  expect(container).toHaveTextContent('<img src="https://example.org/image.png">')
})

test('본문과 코드의 주소에서 조사와 문장 부호를 떼고 검증한 링크만 앱에서 연다', async () => {
  const openWeb = vi.fn()
  const user = userEvent.setup()
  const text = [
    'https://example.org/page에서, localhost:3000으로.',
    '`127.0.0.1:4100` [확인](https://example.org/path) [위험](javascript:alert(1))',
    '```',
    'http://localhost:5000/test를',
    '```',
  ].join('\n')
  const { container } = render(<ConversationText text={text} openWeb={openWeb} />)
  expect(screen.getAllByRole('link')).toHaveLength(5)
  expect(container).toHaveTextContent('https://example.org/page에서, localhost:3000으로.')
  expect(screen.queryByRole('link', { name: '위험' })).toBeNull()
  for (const [name, url] of [
    ['https://example.org/page', 'https://example.org/page'],
    ['localhost:3000', 'http://localhost:3000/'],
    ['127.0.0.1:4100', 'http://127.0.0.1:4100/'],
    ['확인', 'https://example.org/path'],
    ['http://localhost:5000/test', 'http://localhost:5000/test'],
  ]) {
    await user.click(screen.getByRole('link', { name }))
    expect(openWeb).toHaveBeenLastCalledWith(url)
  }
})

test('사용자 입력은 문법을 그대로 두고 일꾼 요약에는 두 줄 제한을 둔다', () => {
  const text = '**원문** `내용`'
  const { container, rerender } = render(<ConversationText plain text={text} openWeb={vi.fn()} />)
  expect(container.textContent).toBe(text)
  rerender(<ConversationText compact text={'# 제목\n\n**요약** https://example.org'} />)
  expect(container.firstElementChild).toHaveClass('line-clamp-2')
  expect(screen.getByText('요약').tagName).toBe('STRONG')
  expect(screen.queryByRole('link')).toBeNull()
})
