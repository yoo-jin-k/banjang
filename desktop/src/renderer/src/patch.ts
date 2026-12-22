// 서버가 제공한 변경 구간만 복원해 전체 파일로 오해하지 않도록 줄 범위를 함께 표시합니다.
export function sections(diff: string) {
  return diff.split(/^diff --git /m).flatMap((file) => {
    const name =
      file.match(/^\+\+\+ b\/(.+)$/m)?.[1] ??
      file.match(/^--- a\/(.+)$/m)?.[1] ??
      file.split('\n')[0]
    const hunks = file.split(/^@@ /m).slice(1)
    if (!hunks.length) return []
    const left: string[] = [],
      right: string[] = []
    for (const hunk of hunks) {
      const [range, ...lines] = hunk.split('\n')
      left.push('@@ ' + range)
      right.push('@@ ' + range)
      for (const line of lines) {
        if (line.startsWith(' ') || line.startsWith('-')) left.push(line.slice(1))
        if (line.startsWith(' ') || line.startsWith('+')) right.push(line.slice(1))
      }
    }
    return [{ name, left: left.join('\n'), right: right.join('\n') }]
  })
}
