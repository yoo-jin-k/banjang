import { useEffect, useRef, useState } from 'react'
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query'
import type { Api, Detail } from './api'
import { Button } from './components/ui/button'

export function hasMergeConflict(detail?: Detail) {
  const last = detail?.events.findLast(event => event.type === 'state_changed')?.payload
  return detail?.state === 'awaiting_approval' && last?.from === 'merging' &&
    last.to === 'awaiting_approval' && String(last.reason).startsWith('병합 충돌:')
}

export function useRevision(id: string) {
  const [editing, setEditing] = useState(false)
  const pending = useIsMutating({ mutationKey: ['revise', id] }) > 0
  return { editing, setEditing, blocked: editing || pending }
}

export function Revision({ api, id, detail, disabled, control }: {
  api: Api; id: string; detail: Detail | undefined; disabled: boolean; control: ReturnType<typeof useRevision>
}) {
  const cache = useQueryClient()
  const trigger = useRef<HTMLButtonElement>(null)
  const modal = useRef<HTMLDialogElement>(null)
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (control.editing) {
      modal.current?.showModal()
      modal.current?.querySelector('textarea')?.focus()
    }
  }, [control.editing])
  const key = ['revise', id]
  const request = useMutation({
    mutationKey: key,
    mutationFn: () => api.revise(id, feedback),
    onSuccess: async ({ state }) => {
      const queryKey = ['detail', id]
      await cache.cancelQueries({ queryKey })
      cache.setQueryData<Detail>(queryKey, old => old && { ...old, state })
      cache.removeQueries({ queryKey: ['diff', id] })
      void cache.resetQueries({
        queryKey: ['workspace'], predicate: query => query.queryKey[2] === id,
      })
      control.setEditing(false)
      void cache.invalidateQueries({ queryKey })
      void cache.invalidateQueries({ queryKey: ['runs'] })
    },
  })
  const valid = !!feedback.trim() && feedback.length <= 4000 && !disabled && !request.isPending
  function submit() {
    if (valid && !cache.isMutating({ mutationKey: key })) request.mutate()
  }
  function close() {
    if (request.isPending) return
    modal.current?.close?.()
    control.setEditing(false)
    trigger.current?.focus()
  }
  return <>
    <Button ref={trigger} size="sm" variant="outline" disabled={disabled || (control.blocked && !control.editing)}
      onClick={() => {
        request.reset()
        setFeedback(hasMergeConflict(detail) ? '원본에서 바뀐 내용과 이 작업을 모두 살려서 합쳐 줘.' : '')
        control.setEditing(true)
      }}>고칠 점 말하기</Button>
    {control.editing && <dialog ref={modal} className="m-auto w-96 max-w-[92vw] rounded-xl border bg-panel p-4 text-sm text-ink"
      aria-label="고칠 점 말하기"
      onCancel={e => { e.preventDefault(); close() }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
        }
      }}>
      <label>어떤 점을 고칠까요?
        <textarea rows={5} maxLength={4000} disabled={request.isPending}
          className="my-2 block w-full rounded-xl border bg-panel p-3"
          value={feedback} onChange={e => setFeedback(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) ||
              e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
            e.preventDefault()
            submit()
          }} />
      </label>
      <p className="text-muted">지금까지 한 작업은 그대로 두고 이어서 고쳐요.</p>
      {request.error && <p role="alert" className="break-all text-failure">{request.error.message}</p>}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button disabled={!valid} onClick={submit}>다시 맡기기</Button>
        <Button variant="ghost" disabled={request.isPending} onClick={close}>취소</Button>
      </div>
    </dialog>}
  </>
}
