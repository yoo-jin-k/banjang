import { useLayoutEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { Plus } from 'lucide-react'
import { Button } from './components/ui/button'
import { folder, useChat } from './chatStore'
import { LibraryEditor } from './LibraryEditor'
import { LibraryList } from './LibraryList'
import { useNames } from './names'
import { LibraryBackup } from './LibraryBackup'
import {
  loadLibrary,
  problem,
  restoreDefaults,
  saveLibrary,
  useLibrary,
  type Item,
} from './library'

const labels = { guide: '지침', template: '템플릿', skill: '스킬' }
const tabs = ['guide', 'template', 'skill'] as const
type Kind = Item['kind']
export type LibraryActions = { show: (kind: Kind) => void }

export function LibraryScreen({
  visible,
  narrow,
  ref,
}: {
  visible: boolean
  narrow: boolean
  ref?: Ref<LibraryActions>
}) {
  const { items, warning, defaults, loading, failed, saving } = useLibrary()
  const [backup, showBackup] = useState(false)
  const restore = useRef<HTMLButtonElement>(null)
  async function commit(next: Item[], focus = '') {
    if (useLibrary.getState().saving) return false
    ask(undefined)
    fail('')
    if (!(await saveLibrary(next))) {
      fail(useLibrary.getState().warning)
      return false
    }
    focusAfterSave.current = focus
    open()
    return true
  }
  const focusAfterSave = useRef('')
  const names = useNames()
  const last = names.lead.charCodeAt(names.lead.length - 1)
  const subject = names.lead + (last >= 44032 && last <= 55203 && (last - 44032) % 28 ? '이' : '가')
  const projects = useChat((state) => state.projects)
  const [kind, setKind] = useState<Kind>('guide')
  const [draft, edit] = useState<Item>()
  const [original, remember] = useState<Item>()
  const [notice, setNotice] = useState('')
  const [error, fail] = useState('')
  const [pending, ask] = useState<{ remove?: boolean; proceed: () => void }>()
  const trigger = useRef('')
  const add = useRef<HTMLButtonElement>(null)
  const [repo, scope] = useState('')
  const tab = labels[kind]
  const list = items.filter((item) => item.kind === kind && (!item.repo || item.repo === repo))
  const saved = items.find((x) => x.id === draft?.id)
  function open(item?: Item, button?: HTMLButtonElement) {
    if (button) trigger.current = button.id
    edit(item)
    remember(item)
    fail('')
    setNotice('')
    ask(undefined)
    if (!item && !button && !focusAfterSave.current)
      queueMicrotask(() => (document.getElementById(trigger.current) ?? add.current)?.focus())
  }
  function continueEditing() {
    ask(undefined)
    queueMicrotask(() => document.getElementById('library-name')?.focus())
  }
  function leave(proceed: () => void) {
    if (JSON.stringify(draft) !== JSON.stringify(original)) ask({ proceed })
    else proceed()
  }
  function switchTab(next: Kind) {
    if (saving || next === kind) return
    leave(() => {
      setKind(next)
      open(undefined, add.current ?? undefined)
      queueMicrotask(() => document.getElementById('library-' + next)?.focus())
    })
  }
  useLayoutEffect(() => {
    if (!visible || draft || !focusAfterSave.current) return
    document.getElementById(focusAfterSave.current)?.focus()
    focusAfterSave.current = ''
  }, [visible, draft])
  useImperativeHandle(ref, () => ({ show: switchTab }))
  if (!visible) return null
  if (loading) return <p role="status">지침함을 불러오고 있어요.</p>
  if (failed)
    return (
      <div className="p-5">
        <p role="alert">{warning}</p>
        <Button onClick={loadLibrary}>다시 불러오기</Button>
      </div>
    )
  const paths = [...new Set([...projects, ...items.map((x) => x.repo), repo])].filter(Boolean)
  return (
    <section
      aria-label="지침함"
      className="flex min-h-0 flex-1 text-sm"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && draft && !saving) {
          if (pending) continueEditing()
          else leave(() => open())
        }
      }}
    >
      {!(draft && narrow) && (
        <div className="min-w-0 flex-1 overflow-auto p-5" inert={!!pending}>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="shrink-0 text-lg font-semibold">지침함</h1>
            <div className="ml-auto flex items-center gap-2 whitespace-nowrap">
              <Button
                ref={restore}
                variant="outline"
                disabled={saving}
                onClick={() =>
                  leave(() => {
                    open(undefined, restore.current!)
                    showBackup(true)
                  })
                }
              >
                백업과 복구
              </Button>
              <Button
                disabled={saving}
                ref={add}
                onClick={() =>
                  leave(() => {
                    const base = {
                      id: crypto.randomUUID(),
                      name: '',
                      body: '',
                      enabled: true,
                      repo,
                      overrides: {},
                    }
                    open(
                      kind === 'guide'
                        ? { ...base, kind, lead: false, worker: true }
                        : kind === 'skill'
                          ? { ...base, kind, when: '', role: 'worker', category: '기타' }
                          : { ...base, kind, when: '' },
                      add.current!,
                    )
                  })
                }
              >
                <Plus />새 {tab}
              </Button>
            </div>
          </div>
          <div role="tablist" aria-label="종류" className="mt-4 flex gap-4 border-b">
            {tabs.map((key) => (
              <button
                key={key}
                id={'library-' + key}
                role="tab"
                aria-selected={kind === key}
                tabIndex={kind === key ? 0 : -1}
                className="rounded-none px-1 py-2 text-muted aria-selected:border-b-2 aria-selected:border-ink aria-selected:text-ink"
                onClick={() => switchTab(key)}
                onKeyDown={(e) => {
                  if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
                    e.preventDefault()
                    switchTab(tabs[(tabs.indexOf(key) + (e.key === 'ArrowLeft' ? 2 : 1)) % 3])
                  }
                }}
              >
                {labels[key]}
              </button>
            ))}
          </div>
          <select
            disabled={saving}
            aria-label="설정 범위"
            className="mt-3 w-full rounded-lg border bg-panel p-2"
            value={repo}
            onChange={(e) => {
              const value = e.target.value
              leave(() => {
                scope(value)
                open(undefined, add.current ?? undefined)
              })
            }}
          >
            <option value="">전체 설정</option>
            {paths.map((path) => {
              const name = folder(path)
              const duplicate = paths.some((other) => path !== other && folder(other) === name)
              return (
                <option key={path} value={path} title={path}>
                  {duplicate ? folder(path, true) : name}
                </option>
              )
            })}
          </select>
          <p className="my-3 text-muted">
            {
              {
                guide: '항상 지킬 짧은 규칙',
                template: subject + ' 계획을 세울 때 채우는 양식',
                skill: '맞는 일에만 꺼내 쓰는 자세한 방법',
              }[kind]
            }
          </p>
          {kind === 'skill' && (
            <p className="mb-3 text-muted">
              {names.lead}용은 프로젝트 대화마다 보내고 {names.worker}용은 작업마다 고른 것만
              보내요.
            </p>
          )}
          {!repo && defaults && (
            <Button
              size="sm"
              disabled={saving}
              variant="ghost"
              onClick={() =>
                leave(async () => {
                  const next = restoreDefaults(items)
                  if (!(await commit(next))) return
                  setNotice(
                    next.length -
                      items.length +
                      '개를 추가했어요. 같은 이름이 있거나 종류별 20개가 찬 경우는 건너뛰었어요.',
                  )
                })
              }
            >
              기본 내용 다시 넣기
            </Button>
          )}
          {notice && <p role="status">{notice}</p>}
          {warning && (
            <p role="alert" className="text-failure">
              {warning}{' '}
              <Button
                disabled={saving}
                variant="ghost"
                onClick={() =>
                  leave(() => {
                    open()
                    void loadLibrary()
                  })
                }
              >
                다시 불러오기
              </Button>
            </p>
          )}
          {!list.length && <p className="mt-6">저장한 항목이 없어요.</p>}
          <LibraryList
            list={list}
            repo={repo}
            active={draft?.id}
            select={(item, button) => {
              if (!saving && draft?.id !== item.id)
                leave(() => {
                  if (!item.repo) scope('')
                  open(item, button)
                })
            }}
          />
        </div>
      )}
      {backup && (
        <LibraryBackup
          close={() => {
            showBackup(false)
            queueMicrotask(() => restore.current?.focus())
          }}
        />
      )}
      {draft && (
        <div className="w-full min-[1020px]:w-[410px] border-l overflow-auto bg-baseplate p-5">
          {pending && (
            <div
              role="alertdialog"
              aria-label="변경 확인"
              aria-describedby="library-confirm"
              className="sticky top-0 z-10 rounded-xl bg-panel p-4 space-y-3"
            >
              <p id="library-confirm">
                {pending.remove ? '이 항목을 삭제할까요?' : '저장하지 않은 내용이 있어요.'}
              </p>
              <Button variant="destructive" onClick={pending.proceed}>
                {pending.remove ? '삭제하기' : '버리기'}
              </Button>
              <Button autoFocus variant="ghost" onClick={continueEditing}>
                계속 쓰기
              </Button>
            </div>
          )}
          <LibraryEditor
            draft={draft}
            edit={edit}
            saved={!!saved}
            tab={tab}
            error={error}
            pending={!!pending || saving}
            close={() => leave(() => open())}
            remove={() =>
              ask({
                remove: true,
                proceed: () => {
                  void commit(items.filter((x) => x !== saved))
                },
              })
            }
            save={async () => {
              const item = saved
                ? { ...draft, enabled: saved.enabled, overrides: saved.overrides }
                : { ...draft }
              const message = problem(
                item,
                items.filter((x) => x !== saved),
              )
              if (message) return fail(message)
              item.name = item.name.trim()
              await commit(
                saved ? items.map((x) => (x === saved ? item : x)) : [...items, item],
                'entry-' + item.id,
              )
            }}
          />
        </div>
      )}
    </section>
  )
}
