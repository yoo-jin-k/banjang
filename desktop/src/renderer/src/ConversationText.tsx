import { memo, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Element, ElementContent, Root } from 'hast'
import { messageLinks, webAddress } from '../../webAddress'

type Props = {
  text: string
  plain?: boolean
  compact?: boolean
  openWeb?: (url: string) => void
}

function messageParts(text: string) {
  const parts: (string | { href: string; label: string })[] = []
  let start = 0
  for (const { index, href, label } of messageLinks(text)) {
    if (start < index) parts.push(text.slice(start, index))
    parts.push({ href, label })
    start = index + label.length
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}

function linkedText(text: string): ElementContent[] {
  return messageParts(text).map(part => typeof part === 'string'
    ? { type: 'text', value: part }
    : { type: 'element', tagName: 'a', properties: { href: part.href }, children: [{ type: 'text', value: part.label }] })
}

function conversationLinks() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value)
    function visit(parent: Root | Element) {
      parent.children = parent.children.flatMap((node): ElementContent[] => {
        if (node.type === 'doctype') return []
        if (node.type === 'text') return linkedText(node.value)
        if (node.type !== 'element') return [node]
        if (node.tagName !== 'a') {
          visit(node)
          return [node]
        }
        // 자동 링크에는 한국어 조사까지 들어갈 수 있어 원래 표시 문구에서 주소를 다시 찾습니다.
        const offset = node.position?.start.offset
        if (offset !== undefined && source[offset] === '[') return [node]
        const [label] = node.children
        return label?.type === 'text' ? linkedText(label.value) : node.children
      })
    }
    visit(tree)
  }
}

export const ConversationText = memo(function ConversationText({ text, plain, compact, openWeb }: Props) {
  function link(href: unknown, children: ReactNode, key?: number) {
    const url = webAddress(href)
    if (!url || !openWeb || compact) return children
    return <a key={key} href={url} title={url} className="text-running underline underline-offset-2"
      onClick={event => {
        event.preventDefault()
        openWeb(url)
      }}>{children}</a>
  }

  if (plain) return <p className="whitespace-pre-wrap break-words">
    {messageParts(text).map((part, index) => typeof part === 'string' ? part : link(part.href, part.label, index))}
  </p>

  return <div className={compact ? 'conversation-text line-clamp-2 mt-2 break-all' : 'conversation-text'}>
    <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[conversationLinks]} components={{
      a: ({ href, children }) => link(href, children),
      img: ({ alt }) => <>그림: {alt}</>,
      table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
    }}>{text}</Markdown>
  </div>
})
