export type PatchLine = { number?: number; text: string; sign: string }

// 헤더와 본문이 같은 기호로 시작할 수 있어 각 구간의 남은 줄 수로 구분합니다.
export function patchLines(source: string): PatchLine[] | null {
  const lines = source.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  let before = 0, after = 0, left = 0, right = 0
  const result: PatchLine[] = []
  for (const text of lines) {
    if (text === '\\ No newline at end of file') {
      result.push({ text, sign: '' })
      continue
    }
    if (!left && !right) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
      if (!match) {
        if (result.length || text.startsWith('@@') || /^diff --(cc|combined) /.test(text)) return null
        continue
      }
      before = Number(match[1])
      left = Number(match[2] ?? 1)
      after = Number(match[3])
      right = Number(match[4] ?? 1)
      result.push({ text, sign: '' })
      continue
    }
    const sign = text[0]
    if (![' ', '+', '-'].includes(sign)) return null
    result.push({ number: sign === '-' ? before : after, sign, text: text.slice(1) })
    if (sign !== '+') {
      before++
      left--
    }
    if (sign !== '-') {
      after++
      right--
    }
    if (left < 0 || right < 0) return null
  }
  return left || right || !result.length ? null : result
}
