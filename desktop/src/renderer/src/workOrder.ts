const headings = [
  '요구사항과 의도',
  '작업 목록',
  '수정 범위',
  '하면 안 되는 것',
  '코드 작성 방식',
  '완료 기준',
  '테스트',
  '문서화',
  '보고',
]
const children: Record<number, string[]> = {
  4: ['수정할 파일', '참고만 할 파일'],
  8: ['TC 파일 위치', '확인할 상황', '실행 방법'],
}

function empty(text: string, required: boolean) {
  return (
    !text.trim() ||
    text
      .trim()
      .split(/\n/)
      .some((line) => {
        if (!line.trim()) return false
        const value = line
          .trim()
          .replace(/^(?:[-*]|\d+\.)(?:\s*\[[ xX]\])?\s*/, '')
          .trim()
        return !value || (required && value === '없음')
      })
  )
}

export function parseOrder(task: string) {
  const [title, ...lines] = task.split(/\r?\n/)
  const parts = new Map<string, string[]>()
  let body: string[] = []
  for (const line of lines) {
    if (line.startsWith('## ')) {
      body = []
      parts.set(line.slice(3).trim(), body)
    } else body.push(line)
  }
  const sections = headings.map((name, i) => {
    const number = i + 2
    const text =
      parts
        .get(number + '. ' + name)
        ?.join('\n')
        .trim() ?? ''
    const [main, ...subs] = text.split(/^### /m)
    const fields = subs.map((sub) => {
      const [label, ...rest] = sub.split('\n')
      return { label: label.trim(), value: rest.join('\n').trim() }
    })
    const missing =
      children[number]?.find((label) => !fields.some((x) => x.label === label)) ||
      fields.find((x) => empty(x.value, false))?.label
    const blankReason = number === 2 && /^(요구사항|필요한 이유):[ \t]*$/m.test(main)
    const invalid =
      blankReason || !text || (!children[number] && empty(main, number === 3 || number === 7))
    return { number, name, text, issue: number === 10 ? '' : invalid ? name : missing || '' }
  })
  const issue = sections.find((s) => s.issue)?.issue
  const requirement = /^요구사항:([^\n]*)/m.exec(sections[0].text)?.[1].trim() ?? ''
  return { title, sections, requirement, error: issue ? '빈칸이 있어요: ' + issue : '' }
}

type OrderBlock = { kind: 'heading' | 'text'; text: string } | { kind: 'list'; items: string[] }

export function orderBlocks(text: string) {
  const blocks: OrderBlock[] = []
  for (const line of text.split('\n')) {
    const previous = blocks.at(-1)
    if (line.startsWith('### ')) {
      blocks.push({ kind: 'heading', text: line.slice(4) })
    } else if (line.startsWith('- ')) {
      const item = line.replace(/^- (?:\[ \] )?/, '')
      if (previous?.kind === 'list') previous.items.push(item)
      else blocks.push({ kind: 'list', items: [item] })
    } else if (previous?.kind === 'text') {
      previous.text += '\n' + line
    } else {
      blocks.push({ kind: 'text', text: line })
    }
  }
  return blocks
}
