import { X } from 'lucide-react'
import { Button } from './components/ui/button'
import { roles, useNames } from './names'
import { categories, limits, type Category, type Item } from './library'

const field = 'block w-full mt-2 rounded-lg border bg-panel p-2'

export function LibraryEditor({
  draft,
  edit,
  tab,
  saved,
  error,
  pending,
  save,
  remove,
  close,
}: {
  draft: Item
  edit: (item: Item) => void
  tab: string
  saved: boolean
  error: string
  pending: boolean
  save: () => void
  remove: () => void
  close: () => void
}) {
  const names = useNames()
  const kind = draft.kind
  return (
    <form
      key={draft.id}
      inert={pending}
      className="flex flex-col gap-5"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229))
          e.preventDefault()
      }}
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
    >
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-base">{saved ? tab + ' 고치기' : '새 ' + tab}</h2>
        <Button type="button" size="icon" variant="ghost" aria-label="편집 닫기" onClick={close}>
          <X />
        </Button>
      </div>
      <label>
        이름
        <input
          id="library-name"
          autoFocus
          className={field}
          value={draft.name}
          onChange={(e) => edit({ ...draft, name: e.target.value })}
        />
      </label>
      <label>
        {kind === 'guide' ? 'AI에게 전할 내용' : '내용'}
        <textarea
          id="library-body"
          rows={7}
          className={field}
          value={draft.body}
          onChange={(e) => edit({ ...draft, body: e.target.value })}
        />
        <span aria-hidden className="block text-right text-muted">
          {[...draft.body].length} / {limits[kind]}
        </span>
      </label>
      {draft.kind !== 'guide' && (
        <label>
          언제 쓰나요
          <input
            className={field}
            value={draft.when}
            onChange={(e) => edit({ ...draft, when: e.target.value })}
          />
        </label>
      )}
      {draft.kind === 'skill' ? (
        <>
          <label>
            분류
            <select
              className={field}
              value={draft.category}
              onChange={(e) => edit({ ...draft, category: e.target.value as Category })}
            >
              {categories.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <fieldset>
            <legend>누가 쓰나요?</legend>
            {roles.map((role) => (
              <label className="mr-4" key={role}>
                <input
                  type="radio"
                  name="role"
                  checked={draft.role === role}
                  onChange={() => edit({ ...draft, role })}
                />{' '}
                {names[role]}
              </label>
            ))}
          </fieldset>
        </>
      ) : draft.kind === 'template' ? (
        <p>빈칸으로 둘 곳은 [[이름]]처럼 적어 주세요.</p>
      ) : (
        <>
          <fieldset>
            <legend className="mb-2">누구에게 줄까요?</legend>
            {roles.map((role) => (
              <label key={role} className="mr-4">
                <input
                  type="checkbox"
                  checked={draft[role]}
                  onChange={(e) => edit({ ...draft, [role]: e.target.checked })}
                />{' '}
                {names[role]}
              </label>
            ))}
          </fieldset>
        </>
      )}
      {error && (
        <p role="alert" className="text-failure">
          {error}
        </p>
      )}
      <div className="flex">
        {saved && (
          <Button type="button" variant="destructive" onClick={remove}>
            삭제
          </Button>
        )}
        <Button className="ml-auto">저장</Button>
      </div>
    </form>
  )
}
