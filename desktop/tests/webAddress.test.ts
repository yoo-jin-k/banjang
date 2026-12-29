import { expect, test } from 'vitest'
import { messageLinks, webAddress } from '../src/webAddress'

test('조사와 인용 부호를 남기고 주소 안의 괄호와 쿼리를 보존합니다', () => {
  const text = '"http://localhost:3000에서" **https://a.com** (https://a.com/b)\n' +
    '[보기](https://a.com/x(y))와 `127.0.0.1:8080/a?q=1`, localhost:5173.'
  const links = messageLinks(text)
  expect(links.map(link => link.href)).toEqual([
    'http://localhost:3000/', 'https://a.com/', 'https://a.com/b',
    'https://a.com/x(y)', 'http://127.0.0.1:8080/a?q=1', 'http://localhost:5173/',
  ])
  for (const { index, label } of links) expect(text.slice(index, index + label.length)).toBe(label)
})

test.each([
  ['https://a.com/문의', 'https://a.com/문의'],
  ['https://ko.wikipedia.org/wiki/회의', 'https://ko.wikipedia.org/wiki/회의'],
  ['http://localhost:3000에서', 'http://localhost:3000'],
  ['https://a.com/b를', 'https://a.com/b'],
])('%s에서 한글 경로를 보존하고 한글 뒤가 아닌 조사만 제외합니다', (text, label) => {
  expect(messageLinks(text)).toEqual([{ index: 0, label, href: new URL(label).href }])
})

test.each(['javascript:localhost:3000', 'ftp://localhost:3000', 'file:///localhost:3000',
  'http://user:pass@localhost:3000', 'https://me@example.org', 'localhost:70000',
  'data:text/html,hello', 'app://banjang', 'https://localhost:80000', 'https://a.com\\@b.com'])(
  '%s 주소는 링크와 웹 이동에서 제외합니다', value => {
    expect(messageLinks(value)).toEqual([])
    expect(webAddress(value, 4321)).toBeUndefined()
  })

test('엔진과 같은 포트는 별칭과 IPv6에서도 차단합니다', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', '127.1', 'alias.test']) {
    expect(webAddress('http://' + host + ':4321/api', 4321)).toBeUndefined()
    expect(webAddress('https://' + host + ':4322', 4321)).toBeTruthy()
  }
  expect(webAddress(null, 4321)).toBeUndefined()
})
