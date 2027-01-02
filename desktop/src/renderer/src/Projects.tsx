import { ConversationMenu } from './ConversationMenu'
import { createPortal } from 'react-dom'
import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useMutationState, useMutation, useQueries } from '@tanstack/react-query'
import { ChevronRight, Hammer, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from './components/ui/button'
import { folder, openConversation, deleteConversation, newConversation, removeProject, renameConversation, useChat, type Conversation, type ProjectAgents } from './chatStore'
import type { Api, Run } from './api'
import { runDetailQuery } from './runDetailQuery'
import { ProjectDialog } from './ProjectDialog'
import { useNames } from './names'
import { taskName } from './notifications'
import { date, labels, runBadgeProps } from './RunInfo'
import helmet from './helmet-mark.svg'

function workersOf(item: Conversation) {
  const seen = new Set<string>()
  return item.messages.flatMap(turn => turn.cards.flatMap(card => {
    const id = card.runId
    if (!id || seen.has(id)) return []
    seen.add(id)
    return [{ id, title: card.title?.trim() || taskName(null, card.task), ordered: !!card.depends_on?.length }]
  }))
}

type Navigation = { view: (id: string) => void; current?: string }

export function useWorkers(api: Api, runs: Map<string, Run>) {
  const conversations = useChat(state => state.conversations)
  const groups = conversations.map(chat => ({ chat, workers: workersOf(chat) }))
  const ids = [...new Set(groups.flatMap(group => group.workers.map(row => row.id)))]
  const details = useQueries({
    queries: ids.map(id => runDetailQuery(api, id, runs.has(id) && !runs.get(id)?.finished_at)),
  })
  const byId = new Map(ids.map((id, i) => [id, details[i].data]))
  const pending = useMutationState({
    filters: { mutationKey: ['chat'], status: 'pending' },
    select: mutation => mutation.options.mutationKey,
  })
  return new Map(groups.map(({ chat, workers }) => {
    const rows = workers.map(({ id, title, ordered }) => {
      const run = runs.get(id)
      const detail = byId.get(id)
      const badge = run && runBadgeProps(run, detail, ordered)
      const finished = badge && ['succeeded', 'failed', 'rejected', 'usage_limited'].includes(badge.state)
      const state = badge?.stopped ? 'stopped' : badge?.state
      const status = state === 'stopped' ? '멈춤' : state ? labels[state] : '확인 중'
      const tone = state === 'awaiting_approval' ? 'text-waiting' : state === 'failed' ? 'text-failure'
        : state === 'succeeded' ? 'text-success' : state && ['implementing','testing','reviewing','running','merging'].includes(state)
          ? 'text-running' : 'text-muted'
      return { id, title, created: run?.created_at, status, tone, finished, waiting: state === 'awaiting_approval',
        time: detail?.events?.findLast(event => event.type === 'state_changed' &&
          event.payload.to === 'awaiting_approval')?.created_at ?? run?.created_at ?? chat.updatedAt }
    })
    const busy = pending.some(key => key?.[1] === chat.id && (key[2] === 'send' || key[2] === 'run')) ||
      (chat.kind !== 'worker' && chat.messages.some(turn => turn.dispatch === 'starting'))
    return [chat.id, { chat, rows, busy, waiting: rows.some(row => row.waiting) }]
  }))
}

type Activity = ReturnType<typeof useWorkers>
export type WorkerRows = NonNullable<ReturnType<Activity['get']>>['rows']
function Workers({ rows, current, view, query }: Navigation & {
  rows: WorkerRows; query: string
}) {
  const worker = useNames(state => state.worker)
  const [expanded, setExpanded] = useState(false)
  const count = rows.filter(row => row.finished).length
  if (!rows.length) return null
  return <div className="basis-full min-w-0 pl-2 ml-4 border-l text-xs">
    {rows.map(({ id, title, status, tone, finished }) => {
      const selected = current === id
      if (finished && !expanded && !selected && !(query && title.toLowerCase().includes(query))) return null
      return <button key={id} type="button" title={title} aria-current={selected || undefined}
        aria-label={worker + ' ' + title + ' ' + status} aria-pressed={selected} className="run flex h-6 items-center gap-1" onClick={() => view(id)}>
        <span className="run-title flex-1 truncate">{title}</span>
        <span className={'shrink-0 ' + tone}>{status}</span>
      </button>
    })}
    {count > 0 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="w-full rounded-lg px-2 py-1 text-left text-muted hover:bg-raised hover:text-ink break-all">
      끝난 {worker} {count}명 {expanded ? '접기' : '보기'}
    </button>}
  </div>
}

function TitleInput({ item, close }: { item: Conversation; close: () => void }) {
  const [original] = useState(item.title)
  const finished = useRef(false)
  function finish(input: HTMLInputElement, save: boolean, focus: boolean) {
    if (finished.current) return
    finished.current = true
    if (save && input.value !== original) renameConversation(item.id, input.value)
    close()
    if (focus) queueMicrotask(() => document.getElementById('conversation-' + item.id)?.focus())
  }
  return <input autoFocus aria-label="대화 이름" defaultValue={original}
    className="min-w-0 flex-1 rounded-lg border bg-panel h-7 px-2"
    onFocus={event => event.currentTarget.select()}
    onPaste={event => {
      const text = event.clipboardData.getData('text/plain')
      if (!/[\r\n]/.test(text)) return
      event.preventDefault()
      const input = event.currentTarget
      input.setRangeText(text.replace(/[\r\n]+/g, ' '), input.selectionStart!, input.selectionEnd!, 'end')
    }}
    onBlur={event => finish(event.currentTarget, true, false)}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key !== 'Enter' && event.key !== 'Escape') return
      event.preventDefault()
      finish(event.currentTarget, event.key === 'Enter', true)
    }} />
}


export function Projects({ ref, api, activity, current, view, visible, show, collapsed, search, setSearch }: Navigation & {
  api: Api
  ref: React.Ref<(trigger: HTMLButtonElement) => void>
  activity: Activity
  visible: boolean
  show: () => void
  collapsed: boolean
  search: string
  setSearch: (value: string) => void
}) {
  const { projects, conversations, activeId } = useChat()
  const { lead, worker } = useNames()
  const [folded, setFolded] = useState<string[]>([])
  const [more, setMore] = useState<string[]>([])
  const [editing, setEditing] = useState<string>()
  const [confirm, setConfirm] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string>()
  const query = search.trim().toLowerCase()
  const attach = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const [pending, setPending] = useState<string>()
  const focusMessage = useRef(false)
  useEffect(() => {
    if (!pending && focusMessage.current) {
      focusMessage.current = false
      document.getElementById('chat-message')?.focus()
    }
  }, [pending])
  function start(repo: string, defaults?: ProjectAgents, kind?: Conversation['kind']) {
    if (pending) {
      focusMessage.current = true
      setPending(undefined)
    }
    setSearch('')
    setFolded(previous => previous.filter(path => path !== repo))
    setConfirm(null)
    setRemoving(undefined)
    newConversation(repo, defaults, attach.current, kind)
    attach.current = false
    show()
  }
  function cancelDialog() {
    attach.current = false
    setPending(undefined)
    trigger.current?.focus()
  }
  function choose(repo: string) {
    if (!useChat.getState().projects.includes(repo)) {
      setPending(repo)
      return
    }
    start(repo)
  }
  const add = useMutation({
    mutationFn: () => window.banjang.chooseFolder(),
    onSuccess: repo => { if (repo) choose(repo) },
  })
  useEffect(() => {
    if (add.isError || (add.isSuccess && !add.data)) {
      attach.current = false
      trigger.current?.focus()
    }
  }, [add.isError, add.isSuccess, add.data, add.submittedAt])
  function pick(button: HTMLButtonElement, fromChat: boolean) {
    if (add.isPending || pending) return
    trigger.current = button
    attach.current = fromChat
    add.mutate()
  }
  useImperativeHandle(ref, () => (button: HTMLButtonElement) => pick(button, true))
  const grouped = new Map<string, Conversation[]>([...projects, ''].map(repo => [repo, []]))
  for (const item of conversations) (grouped.get(item.repo) ?? grouped.get('')!).push(item)
  const groups = [...projects, ''].map(repo => {
    const items = grouped.get(repo)!
    const name = repo ? folder(repo) : '폴더 없는 대화'
    const duplicate = repo && projects.some(other => repo !== other && folder(other) === name)
    const label = duplicate ? name + ' (' + (repo.slice(0, repo.lastIndexOf('/')) || '/') + ')' : name
    const matches = label.toLowerCase().includes(query)
      ? items : items.filter(item => item.title.toLowerCase().includes(query) ||
        activity.get(item.id)?.rows.some(row => row.title.toLowerCase().includes(query)))
    return { repo, label, items, matches }
  }).filter(group => (group.repo || group.items.length) &&
    (!query || group.matches.length || group.label.toLowerCase().includes(query)))

  return (
    <aside hidden={collapsed} className={collapsed ? 'hidden' : 'flex flex-col w-[232px] shrink-0 border-r px-2 pt-2'}>
      <label className="flex shrink-0 items-center rounded-lg bg-raised focus-within:ring-2 ring-primary px-3 h-8">
        <input type="search" aria-label="프로젝트와 대화 검색" placeholder="프로젝트와 대화 검색"
          value={search} onChange={e => setSearch(e.target.value)}
          className="min-w-0 flex-1 text-ink placeholder:text-muted focus:outline-none" />
      </label>
      <div className="flex items-center justify-between mt-3 pl-2">
        <h2 className="text-xs text-muted">프로젝트</h2>
        <Button size="icon" className="size-7" variant="ghost" aria-label="프로젝트 추가" title="프로젝트 추가"
          disabled={add.isPending} onClick={event => pick(event.currentTarget, false)}><Plus /></Button>
      </div>
      {pending && createPortal(
        <ProjectDialog key={pending} api={api} repo={pending} name={folder(pending)}
          onChange={choose} onClose={cancelDialog} onAdd={defaults => start(pending, defaults)} />, document.body
      )}
      {add.error && <p role="alert">{add.error.message}</p>}
      <section aria-label="대화 목록" className="min-h-0 flex-1 overflow-y-auto">
        {!groups.length && <p className="text-muted p-2">검색 결과가 없습니다.</p>}
        {groups.map(({ repo, label, items, matches }) => {
          const open = !!query || !folded.includes(repo)
          const expanded = more.includes(repo)
          return (
            <div key={repo} className="mb-3">
              <div className="flex items-center">
                <button title={repo || label} aria-label={label} aria-expanded={open} disabled={!!query}
                  className="flex flex-1 min-w-0 items-center group/project gap-1 h-7 px-2 enabled:hover:bg-raised disabled:text-muted"
                  onClick={() => setFolded(open ? [...folded, repo] : folded.filter(path => path !== repo))}>
                  <strong className="truncate">{label}</strong>
                  <ChevronRight size={16} className={'hidden group-hover/project:block group-focus-visible/project:block ' + (open ? 'rotate-90' : '')} />
                </button>
                {!items.length && <Button size="icon" className="size-7" variant="ghost" aria-label={label + ' 목록에서 빼기'}
                  onClick={() => setRemoving(repo)}><Trash2 /></Button>}
                <ConversationMenu small label={label + ' 새 대화'} choose={kind => start(repo, undefined, kind)} />
              </div>
              {!items.length && removing === repo && <div className="card p-2">
                <p>목록에서만 뺍니다. 실제 폴더와 실행 기록은 유지됩니다.</p>
                <Button size="sm" onClick={() => { removeProject(repo); setRemoving(undefined) }}>빼기</Button>
                <Button size="sm" variant="ghost" onClick={() => setRemoving(undefined)}>취소</Button>
              </div>}
              {open && (expanded ? matches : matches.slice(0, 8)).map(item => {
                const { id, title } = item
                const { rows, busy } = activity.get(id)!
                const direct = item.kind === 'worker'
                const name = direct ? worker : lead
                const status = direct ? rows[0]?.status ?? (busy ? '진행 중' : item.messages.length ? '확인 필요' : '시작 전') : ''
                const active = visible && id === activeId
                return (
                  <div role="group" aria-label={name + ' ' + title} className="group flex flex-wrap items-center" key={id}>
                    {editing === id ? <TitleInput item={item} close={() => setEditing(undefined)} /> :
                      <button
                        id={'conversation-' + id}
                        className="run h-7 min-w-0 flex-1"
                        onDoubleClick={() => { setConfirm(null); setEditing(id) }}
                        aria-current={active || undefined}
                        aria-pressed={active}
                        aria-label={'열기 대화 ' + name + ' ' + title + (direct ? ' ' + status : busy ? ' 진행 중' : '')}
                        title={title + ' ' + date(item.updatedAt)}
                        onClick={() => {
                          setConfirm(null)
                          openConversation(id)
                          show()
                        }}
                      >
                        <span className="flex items-center gap-1">
                          {direct ? <Hammer size={16} className="shrink-0" /> : <img src={helmet} width={16} height={16} alt="" aria-hidden="true" className="shrink-0" />}
                          <span className="run-title flex-1 truncate">{title}</span>
                          {direct ? <span className={'shrink-0 text-xs ' + (rows[0]?.tone ?? 'text-muted')}>{status}</span> : busy && <span className="shrink-0 text-xs text-running">진행 중</span>}
                        </span>
                      </button>}
                    {confirm === id ? (
                      <div className="w-full p-2 text-xs rounded-xl border bg-panel mb-2">
                        <p>삭제할까요? 대화만 삭제하며 실행 기록과 진행 중인 실행은 유지됩니다.</p>
                        <div className="flex justify-end gap-1 mt-2">
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={() => {
                              setConfirm(null)
                              deleteConversation(id)
                              if (id === activeId) show()
                            }}
                          >
                            삭제
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>취소</Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex w-0 overflow-hidden shrink-0 group-hover:w-12 group-focus-within:w-12">
                        <button aria-label={'이름 바꾸기 대화 ' + title}
                          className="grid shrink-0 place-items-center size-6 rounded-lg text-muted hover:text-ink hover:bg-panel"
                          onClick={() => setEditing(id)}>
                          <Pencil size={16} />
                        </button>
                        <button aria-label={'삭제하기 대화 ' + title}
                          className="grid shrink-0 place-items-center size-6 rounded-lg text-muted hover:text-ink hover:bg-panel"
                          onClick={() => setConfirm(id)}>
                          <Trash2 size={16} />
                        </button>
                      </div>
                    )}
                    {!direct && <Workers rows={rows} current={current} view={view} query={query} />}
                  </div>
                )
              })}
              {open && matches.length > 8 && (
                <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setMore(expanded ? more.filter(path => path !== repo) : [...more, repo])}>
                  {expanded ? '접기' : '더 보기'}
                </Button>
              )}
            </div>
          )
        })}
      </section>
    </aside>
  )
}
