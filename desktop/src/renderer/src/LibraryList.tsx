import { categories, enabled, changeSetting, saveLibrary, type Item } from './library'
import { roles, useNames } from './names'

export function LibraryList({
  list,
  repo,
  active,
  select,
}: {
  list: Item[]
  repo: string
  active?: string
  select: (item: Item, button: HTMLButtonElement) => void
}) {
  const names = useNames()
  function toggle(item: Item, reset = false) {
    saveLibrary((items) =>
      items.map((x) =>
        x.id === item.id ? changeSetting(x, repo, reset ? undefined : !enabled(x, repo)) : x,
      ),
    )
  }
  const groups = list[0]?.kind === 'skill' ? categories : ['']
  return groups.map((group) => {
    const rows = list.filter((x) => x.kind !== 'skill' || x.category === group)
    if (!rows.length) return null
    return (
      <section key={group} className="mt-4">
        {group && <h2 className="mb-2 font-semibold">{group}</h2>}
        {rows.map((item) => {
          const on = enabled(item, repo)
          const inherited = !!repo && !item.repo
          const custom = inherited && Object.hasOwn(item.overrides, repo)
          return (
            <div
              key={item.id}
              className={
                'flex items-center rounded-xl border p-3 mb-2 gap-3 ' +
                (active === item.id ? 'border-primary bg-raised' : 'bg-baseplate')
              }
            >
              <div className="min-w-0 flex-1">
                <button
                  id={'entry-' + item.id}
                  className="block w-full text-left break-all"
                  onClick={(e) => select(item, e.currentTarget)}
                >
                  <strong>{item.name}</strong>
                  {item.repo && <span className="ml-2 text-xs">프로젝트 전용</span>}
                  <span className="block text-muted mt-1 truncate">
                    {item.kind === 'guide'
                      ? roles
                          .filter((role) => item[role])
                          .map((role) => names[role])
                          .join(', ')
                      : (item.kind === 'skill' ? names[item.role] + '용 / ' : '') + item.when}
                  </span>
                  {inherited && <span className="text-xs underline">전체 설정에서 고치기</span>}
                </button>
                {custom && (
                  <div className="mt-1 text-xs">
                    이 프로젝트만 다름{' '}
                    <button className="underline" onClick={() => toggle(item, true)}>
                      전체 설정 따르기
                    </button>
                  </div>
                )}
              </div>
              <button
                role="switch"
                title={on ? '켜짐' : '꺼짐'}
                aria-checked={on}
                aria-label={item.name}
                className="rounded-full bg-muted p-1 w-9 shrink-0 aria-checked:bg-success"
                onClick={() => toggle(item)}
              >
                <span className={'block rounded-full bg-panel size-3 ' + (on ? 'ml-auto' : '')} />
              </button>
            </div>
          )
        })}
      </section>
    )
  })
}
