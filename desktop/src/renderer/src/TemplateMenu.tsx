import { useEffect, useRef, useState } from 'react'
import { Files } from 'lucide-react'
import { enabled, useLibrary } from './library'
import { Button } from './components/ui/button'

export const blank = /\[\[[^\]\r\n]+\]\]/

export function selectBlank(input: HTMLTextAreaElement, start: number) {
  const match = blank.exec(input.value.slice(start))
  if (!match) return false
  const pos = start + match.index
  input.setSelectionRange(pos, pos + match[0].length)
  return true
}

export function TemplateMenu({ repo, insert, manage }: { repo: string; insert: (body: string) => void; manage: () => void }) {
  const templates = useLibrary((s) => s.items).filter((x) => x.kind === 'template' && enabled(x, repo))
  const fromEnd = useRef(false)
  const [open, toggle] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  function close() {
    toggle(false)
    button.current?.focus()
  }
  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLButtonElement>(fromEnd.current ? 'button:last-child' : 'button')?.focus()
    fromEnd.current = false
    function outside(e: MouseEvent) {
      if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) close()
    }
    document.addEventListener('click', outside, true)
    return () => document.removeEventListener('click', outside, true)
  }, [open])
  return (
    <>
      <Button
        ref={button}
        variant="ghost"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => toggle(!open)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            fromEnd.current = e.key === 'ArrowUp'
            toggle(true)
          }
        }}
      >
        <Files />
        템플릿
      </Button>
      {open && (
        <div
          ref={menu}
          data-floating=""
          role="menu"
          aria-label="템플릿"
          className="absolute bottom-full left-0 z-30 mb-2 w-72 max-w-full max-h-[40vh] overflow-auto rounded-xl border bg-panel p-2 shadow-lg"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              if (e.key === 'Enter') e.preventDefault()
              return
            }
            if (e.key === 'Escape' || e.key === 'Tab') {
              close()
              return
            }
            if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return
            e.preventDefault()
            const buttons = Array.from(e.currentTarget.querySelectorAll('button'))
            const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
            buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus()
          }}
        >
          {!templates.length && <p className="p-2 text-muted">저장한 템플릿이 없어요.</p>}
          {templates.map((item) => (
            <button
              role="menuitem"
              key={item.id}
              className="block w-full text-left rounded-lg p-2 break-all hover:bg-raised focus:bg-raised"
              onClick={() => {
                close()
                insert(item.body)
              }}
            >
              {item.name}
            </button>
          ))}
          <button
            role="menuitem"
            className="w-full text-left border-t p-2 text-sm hover:bg-raised focus:bg-raised"
            onClick={() => {
              close()
              manage()
            }}
          >
            지침함에서 템플릿 관리하기
          </button>
        </div>
      )}
    </>
  )
}
