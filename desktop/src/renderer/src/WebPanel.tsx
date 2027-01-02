import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ExternalLink, RotateCw, X } from 'lucide-react'
import type { WebAction, WebState } from '../../shared'
import { Button } from './components/ui/button'

type Request = { url: string }
const initial = (url: string): WebState => ({ url, loading: true, back: false, forward: false })

export function WebPanel({ request, visible, close }: {
  request: Request; visible: boolean; close: () => void
}) {
  const slot = useRef<HTMLDivElement>(null)
  const [state, setState] = useState(() => initial(request.url))
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const unsubscribe = window.banjang.onWebState(setState)
    return () => {
      unsubscribe()
      void window.banjang.webAction('close')
    }
  }, [])
  useLayoutEffect(() => {
    let active = true
    setState(initial(request.url))
    setError('')
    void window.banjang.openWeb(request.url).catch(() => {
      if (active) setError('이 주소를 열 수 없습니다.')
    })
    return () => { active = false }
  }, [request])

  const hidden = !visible || !!state.failure || !!error
  useLayoutEffect(() => {
    const element = slot.current!
    let last = ''
    function update() {
      const rect = element.getBoundingClientRect()
      const covered = document.querySelector('dialog[open], [role="dialog"], [role="menu"]') ||
        [...document.querySelectorAll('aside, [data-floating]')].some(menu => {
          if (menu.contains(element)) return false
          const box = menu.getBoundingClientRect()
          return box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top
        })
      const bounds = hidden || covered || !rect.width || !rect.height ? null :
        { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
      const key = JSON.stringify([bounds, window.devicePixelRatio])
      if (key === last) return
      last = key
      void window.banjang.webBounds(bounds)
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    resize?.observe(element)
    const changes = new MutationObserver(update)
    changes.observe(document.body, { childList: true, subtree: true, attributeFilter: ['open', 'hidden', 'class'] })
    window.addEventListener('resize', update)
    update()
    return () => {
      changes.disconnect()
      resize?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [hidden, request])

  function act(action: WebAction) {
    setError('')
    void window.banjang.webAction(action).catch(() => setError('웹 동작을 완료하지 못했습니다.'))
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(state.url).hostname)
  return <section hidden={!visible} aria-label="웹 화면" className="flex min-h-0 min-w-0 flex-1 flex-col">
    <div className="flex items-center gap-1 border-b px-2 py-1">
      <Button size="icon" variant="ghost" aria-label="뒤로" title="이전 페이지로 이동"
        disabled={!state.back} onClick={() => act('back')}><ArrowLeft /></Button>
      <Button size="icon" variant="ghost" aria-label="앞으로" title="다음 페이지로 이동"
        disabled={!state.forward} onClick={() => act('forward')}><ArrowRight /></Button>
      <Button disabled={!!error} size="icon" variant="ghost" aria-label="새로고침" title="현재 페이지 다시 불러오기"
        onClick={() => act('reload')}><RotateCw /></Button>
      <input readOnly aria-label="현재 주소" title={state.url} value={state.url}
        className="min-w-0 flex-1 rounded bg-raised px-2 py-1 text-sm" />
      <Button disabled={!!error || state.loading} size="icon" variant="ghost" aria-label="기본 브라우저로 열기" title="현재 주소를 기본 브라우저에서 열기"
        onClick={() => act('external')}><ExternalLink /></Button>
      <Button size="icon" variant="ghost" aria-label="웹 닫기" title="웹을 닫고 대화로 돌아가기"
        onClick={close}><X /></Button>
    </div>
    {state.loading && !error && <p role="status" className="px-3 py-1 text-sm">웹 페이지 불러오는 중…</p>}
    <div ref={slot} data-web-slot="" className="min-h-0 flex-1">
      {(state.failure || error) && <div className="space-y-3 p-5">
        <p role="alert">{error || (state.failure === 'crash' ? '웹 화면이 예기치 않게 종료되었습니다.' :
          local && state.failure === 'connection' ?
            '이 주소에서 실행 중인 서버가 없어요. 서버를 켠 뒤 다시 시도해 주세요.' :
            '웹 페이지를 불러오지 못했습니다. 주소와 연결 상태를 확인해 주세요.')}</p>
        {!error && <Button onClick={() => act('reload')}>다시 시도</Button>}
      </div>}
    </div>
  </section>
}
