import { useEffect, useRef, useState } from 'react'
import type { Backup } from '../../shared'
import { useLibrary, saveLibrary, reason, type Item } from './library'
import { Button } from './components/ui/button'

function comparable(item: Item) {
  return JSON.stringify(item, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  )
}
function differences(items: Item[], next: Item[]) {
  const absent = (a: Item[], b: Item[]) =>
    a.filter((x) => !b.some((y) => y.id === x.id)).map((x) => x.name)
  const changed = next.flatMap((x) => {
    const old = items.find((y) => y.id === x.id)
    if (!old || comparable(old) === comparable(x)) return []
    return [old.name === x.name ? x.name : old.name + ' → ' + x.name]
  })
  return {
    '돌아오는 항목': absent(next, items),
    '사라지는 항목': absent(items, next),
    '내용이 바뀌는 항목': changed,
  }
}

export function LibraryBackup({ close }: { close: () => void }) {
  const { items, revision, saving } = useLibrary()
  const [rows, list] = useState<Backup[]>()
  const [next, preview] = useState<Item[]>()
  const [message, notify] = useState('')
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const api = window.banjang.library
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  useEffect(() => {
    if (!busy) back.current?.focus()
  }, [next, rows, busy])
  async function run(action: () => Promise<void>) {
    if (busy || saving) return
    setBusy(true)
    notify('')
    try {
      await action()
    } catch (error) {
      notify(reason(error))
    } finally {
      setBusy(false)
    }
  }
  function cancel() {
    if (busy || saving) return
    notify('')
    if (next) preview(undefined)
    else if (rows) list(undefined)
    else close()
  }
  return (
    <dialog
      ref={dialog}
      aria-label="백업과 복구"
      className="m-auto w-[min(90vw,30rem)] rounded-xl border bg-panel text-ink p-5 backdrop:bg-black/40"
      onCancel={(e) => {
        e.preventDefault()
        cancel()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          e.preventDefault()
          if (!e.nativeEvent.isComposing && e.keyCode !== 229) cancel()
        }
      }}
    >
      <h2 className="text-lg font-semibold">백업과 복구</h2>
      <p className="my-3 text-muted">
        이 컴퓨터에만 저장돼요. 컴퓨터가 고장 날 때를 대비해 가끔 내보내 두세요.
      </p>
      <fieldset disabled={busy || saving} className="flex flex-col gap-2 min-w-0">
        {next ? (
          <>
            <p>지금 내용을 바꿀까요?</p>
            {Object.entries(differences(items, next)).map(([title, names]) => (
              <p key={title} className="break-all">
                <strong>{title}</strong> {names.join(', ') || '없음'}
              </p>
            ))}
            <Button
              onClick={() =>
                run(async () => {
                  if (await saveLibrary(next)) close()
                  else notify(useLibrary.getState().warning)
                })
              }
            >
              확인하고 바꾸기
            </Button>
          </>
        ) : rows ? (
          <>
            {!rows.length && <p>되돌릴 백업이 없어요.</p>}
            {rows.map((row) => (
              <Button
                key={row.name}
                variant="outline"
                className="h-auto whitespace-normal"
                onClick={() => run(async () => preview(await api.preview(row.name)))}
              >
                {new Date(row.time).toLocaleString('ko-KR')} 지침 {row.guide}개 템플릿{' '}
                {row.template}개 스킬 {row.skill}개
              </Button>
            ))}
          </>
        ) : (
          <>
            <Button variant="outline" onClick={() => run(() => api.folder())}>
              저장 폴더 열기
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                run(async () => {
                  if (await api.exportFile(revision)) notify('내보냈어요.')
                })
              }
            >
              내보내기
            </Button>
            <Button
              variant="outline"
              onClick={() => run(async () => preview((await api.importFile()) ?? undefined))}
            >
              가져오기
            </Button>
            <Button variant="outline" onClick={() => run(async () => list(await api.list()))}>
              예전 내용으로 되돌리기
            </Button>
          </>
        )}
        <Button ref={back} variant="ghost" onClick={cancel}>
          {rows || next ? '뒤로' : '닫기'}
        </Button>
      </fieldset>
      {message && <p role="alert">{message}</p>}
    </dialog>
  )
}
