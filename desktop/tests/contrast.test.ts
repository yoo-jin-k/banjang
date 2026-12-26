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
