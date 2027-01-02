import { activeConversation, useChat } from './chatStore'
import { createElement, memo, useEffect, useRef, useState } from 'react'
import Markdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Button } from './components/ui/button'

function block(tag: string) {
  return ({ node, ...props }: ExtraProps & React.HTMLAttributes<HTMLElement>) =>
    createElement(tag, { ...props, 'data-line': node?.position?.start.line })
}

const components: Components = {
  h1: block('h1'), h2: block('h2'), h3: block('h3'),
  h4: block('h4'), h5: block('h5'), h6: block('h6'),
  p: block('p'), pre: block('pre'), blockquote: block('blockquote'),
  ul: block('ul'), ol: block('ol'), li: block('li'),
  table: block('table'), tr: block('tr'), th: block('th'), td: block('td'),
  a: ({ href, children }) => <u title={href}>{children}</u>,
  img: ({ alt }) => <span>그림: {alt}</span>,
}

const Body = memo(function Body({ content }: { content: string }) {
  return <Markdown skipHtml remarkPlugins={[remarkGfm]} components={components}>{content}</Markdown>
})

type Quote = { text: string; line?: string }

function readQuote(body: HTMLElement): Quote | null {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return null
  const { startContainer, endContainer } = selection.getRangeAt(0)
  if (!body.contains(startContainer) || !body.contains(endContainer)) return null
  const start = startContainer instanceof Element ? startContainer : startContainer.parentElement
  const line = start?.closest<HTMLElement>('[data-line]')?.dataset.line
  const chars = Array.from(selection.toString())
  const text = chars.length > 2000 ? chars.slice(0, 2000).join('') + '…' : chars.join('')
  return text.trim() ? { text, line } : null
}

function message(path: string, quote: Quote | null, request: string) {
  const file = '`' + path + '`'
  const tail = '\n\n요청: ' + request.trim()
  if (!quote) return file + ' 문서를 고쳐 주세요.' + tail
  const line = quote.line ? ` (${quote.line}번째 줄 근처)` : ''
  return file + ' 문서에서 아래 부분을 고쳐 주세요.' + line + '\n\n' +
    quote.text.replace(/^/gm, '> ') + tail
}

export default function DocumentPreview({ path, content, blocked, insert, children }: {
  path: string
  content: string
  blocked: string
  insert: (message: string) => boolean
  children: React.ReactNode
}) {
  const body = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [source, setSource] = useState(false)
  const [quote, setQuote] = useState<Quote | null>(null)
  const [request, setRequest] = useState<string | null>(null)
  const assigned = useChat(state => {
    const chat = activeConversation(state)
    return chat.kind === 'worker' && chat.messages.length > 0
  })
  const [overflow, setOverflow] = useState(false)
  const long = content.length > 200000
  const rendered = !long && !source
  const selected = rendered ? quote : null
  const editing = request !== null && !blocked

  useEffect(() => {
    if (!rendered || editing || blocked) return
    const update = () => setQuote(body.current && readQuote(body.current))
    document.addEventListener('selectionchange', update)
    return () => document.removeEventListener('selectionchange', update)
  }, [rendered, editing, blocked])

  function cancel() {
    setRequest(null)
    setOverflow(false)
    setQuote(body.current && readQuote(body.current))
    trigger.current?.focus()
  }

  function switchView(raw: boolean) {
    if (source === raw) return
    setSource(raw)
    setQuote(null)
    setOverflow(false)
  }

  return <>
    <div className="max-h-[70%] shrink-0 overflow-y-auto bg-panel py-2 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {long ? <p>문서가 길어 원문으로 표시합니다.</p> : <>
          <Button size="sm" variant="outline" aria-pressed={rendered}
            onClick={() => switchView(false)}>완성 모습</Button>
          <Button size="sm" variant="outline" aria-pressed={source}
            onClick={() => switchView(true)}>원문</Button>
        </>}
        <Button size="sm" ref={trigger} disabled={!!blocked} aria-expanded={editing}
          onMouseDown={event => event.preventDefault()}
          onClick={() => setRequest(request ?? '')}>
          {selected ? '여기 고쳐 줘' : '이 문서 고쳐 줘'}
        </Button>
        {rendered && <span className="text-muted">고칠 부분을 드래그해 보세요.</span>}
      </div>
      {blocked && <p>{blocked}</p>}
      {editing && <div className="rounded-xl border p-3 space-y-2" onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape') cancel()
      }}>
        {selected && <blockquote className="line-clamp-3 whitespace-pre-wrap text-muted">{selected.text}</blockquote>}
        <label className="block">어떻게 고칠까요?
          <textarea autoFocus rows={2} maxLength={2000} value={request}
            className="block w-full rounded-lg border bg-panel p-2"
            onChange={event => { setRequest(event.target.value); setOverflow(false) }} />
        </label>
        {overflow && <p role="alert">{assigned ? '입력창이 없어 의견을 넣지 못했습니다. 새 대화를 열어 주세요.'
          : '대화 입력창에 쓰던 글이 길어 넣을 수 없습니다.'}</p>}
        <div className="flex gap-2">
          <Button size="sm" disabled={!request.trim()} onClick={() => {
            if (!insert(message(path, selected, request))) return setOverflow(true)
            setRequest(null)
            setQuote(null)
            setOverflow(false)
            window.getSelection()?.removeAllRanges()
          }}>대화에 넣기</Button>
          <Button size="sm" variant="outline" onClick={cancel}>취소</Button>
        </div>
      </div>}
    </div>
    {!rendered ? children : !content.trim() ? <p>내용이 없는 문서입니다.</p> :
      <article className="document w-full min-h-0 overflow-y-auto" ref={body} onMouseUp={event => {
        if (editing) {
          setQuote(readQuote(event.currentTarget))
          setOverflow(false)
        }
      }}>
        <Body content={content} />
      </article>}
  </>
}
