import { Hammer, Plus } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from './components/ui/button'
import helmet from './helmet-mark.svg'
import { roles, useNames } from './names'
import type { Conversation } from './chatStore'

export function ConversationMenu({ label, small, choose }: {
  label: string
  small?: boolean
  choose: (kind: Conversation['kind']) => void
}) {
  const names = useNames()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  useLayoutEffect(() => {
    const panel = menu.current
    const button = trigger.current
    if (!open || !panel || !button) return
    function position() {
      const rect = button!.getBoundingClientRect()
      const { offsetWidth: width, offsetHeight: height, style } = panel!
      const top = rect.bottom + height + 8 <= innerHeight ? rect.bottom + 4 : rect.top - height - 4
      style.left = Math.max(4, Math.min(rect.left, innerWidth - width - 4)) + 'px'
      style.top = Math.max(4, Math.min(top, innerHeight - height - 4)) + 'px'
    }
    function outside(event: MouseEvent) {
      if (!event.composedPath().includes(panel!) && !event.composedPath().includes(button!)) close()
    }
    position()
    panel.querySelector('button')?.focus()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('click', outside, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      document.removeEventListener('click', outside, true)
    }
  }, [open])
  return <>
    <Button ref={trigger} variant="ghost" size="icon" className={small ? 'size-7' : undefined}
      aria-label={label} title="새 대화" aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)}><Plus /></Button>
    {open && createPortal(<div ref={menu} role="menu" aria-label={label} data-floating=""
      className="fixed z-[100] w-60 max-w-[calc(100vw-8px)] max-h-[calc(100vh-8px)] overflow-auto rounded-xl border bg-panel p-1 text-ink shadow-lg"
      onKeyDown={event => {
        if (event.key === 'Escape' || event.key === 'Tab') close()
        else if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) event.target.click()
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const items = [...event.currentTarget.querySelectorAll('button')]
          const index = items.findIndex(item => item === document.activeElement)
          items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
        } else return
        event.preventDefault()
        event.stopPropagation()
      }}>
      {roles.map(role => <button key={role} role="menuitem" tabIndex={-1} aria-label={names[role]}
        className="flex w-full items-center gap-3 rounded-lg p-3 text-left hover:bg-raised focus:bg-raised"
        onClick={() => { close(); choose(role === 'worker' ? role : undefined) }}>
        {role === 'lead' ? <img src={helmet} alt="" className="size-5" /> : <Hammer size={20} />}
        <span><strong>{names[role]}</strong>
          <span className="block text-xs text-muted">{role === 'lead' ? '큰 일을 나눠서 맡길 때' : '작은 일 하나를 바로 시킬 때'}</span>
        </span>
      </button>)}
    </div>, document.body)}
  </>
}
