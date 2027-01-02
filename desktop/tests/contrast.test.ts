import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'

const css = readFileSync(resolve('src/renderer/src/style.css'), 'utf8')

function luminance(css: string, token: string) {
  const hex = css.match(new RegExp(`--color-${token}:\\s*#([a-f0-9]{6});`, 'i'))?.[1]
  if (!hex) throw new Error(`색상 토큰을 읽을 수 없습니다. ${token}`)
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

test.each(['@theme', 'html[data-theme="dark"]'])('%s 본문과 상태 글자의 배경 대비가 4.5 대 1 이상입니다', (selector) => {
  const tokens = css.split(selector + ' {')[1].split('}')[0]
  const colors = ['ink', 'muted', 'primary', 'running', 'success', 'failure', 'waiting', 'stopped']
  for (const background of ['baseplate', 'panel', 'raised']) {
    for (const color of colors) {
      const ratio = (luminance(tokens, background) + 0.05) / (luminance(tokens, color) + 0.05)
      expect(Math.max(ratio, 1 / ratio), `${color} / ${background}`).toBeGreaterThanOrEqual(4.5)
    }
  }
})

test('다크 화면은 지정한 배경과 상태 색을 사용합니다', () => {
  const tokens = css.split('html[data-theme="dark"] {')[1].split('}')[0]
  for (const [key, value] of Object.entries({
    baseplate: '1B1B1C', panel: '121213', raised: '272729', line: '2E2E31',
    ink: 'E6E6E7', muted: '939397', primary: 'D0D0D3', running: '82AEF0',
    success: '79BF92', failure: 'E08585', waiting: 'E3B341', stopped: 'A3A3A8',
  })) expect(tokens).toContain('--color-' + key + ': #' + value + ';')
})
