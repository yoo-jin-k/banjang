import { expect, test } from 'vitest'
import { readerColor } from '../src/renderer/src/readerColor'

test.each([
  ['#fff', '#ffffff'],
  ['#ffffff', '#ffffff'],
  ['  #aB3 ', '#aaBB33'],
  [' #121213 ', '#121213'],
])('편집기 배경 %s을 여섯 자리로 전달합니다', (value, expected) => {
  expect(readerColor(value)).toBe(expected)
})

test.each(['', '   ', 'rgb(255, 255, 255)', '#ffff', '#ffffffff', '#gggggg', 'ffffff'])(
  '지원하지 않는 배경 "%s"는 기본 테마에 맡깁니다', value => {
    expect(readerColor(value)).toBeUndefined()
  })
