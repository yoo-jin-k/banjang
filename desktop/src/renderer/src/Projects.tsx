import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useIsMutating, useMutation, useQueries } from '@tanstack/react-query'
import { ChevronRight, Folder, MessageSquare, Plus, Search, Trash2 } from 'lucide-react'
import { Button } from './components/ui/button'
import { deleteConversation, newConversation, removeProject, useChat, type Conversation, type ProjectAgents } from './chatStore'
import type { Api, Run } from './api'
import { runDetailQuery } from './runDetailQuery'
import { ProjectDialog } from './ProjectDialog'
import { RelativeTime } from './RunInfo'

function Activity({ api, item, runs }: { api: Api; item: Conversation; runs: Map<string, Run> }) {
  const cards = item.messages.flatMap(turn => turn.cards).filter(card => card.runId)
  const ids = [...new Set(cards.map(card => card.runId!))]
  const details = useQueries({
    queries: ids.map(id => runDetailQuery(api, id, false)),
  })
  const states = ids.map((id, i) => {
    const run = runs.get(id)
    return run?.finished_at ? run.status : details[i].data?.state ?? run?.status
  })
  const sending = useIsMutating({ mutationKey: ['chat', item.id, 'send'] })
  const busy = sending > 0 || item.messages.some(turn => turn.dispatch === 'starting') ||
    states.some(state => state && !['succeeded', 'failed', 'rejected', 'usage_limited', 'awaiting_approval'].includes(state))
  return (
    <span className="flex items-center gap-2 text-xs text-muted mt-1 pr-6">
      {[...new Set([item.lead.kind, ...cards.map(card => card.agent.kind)])].map(kind =>
        <span key={kind} className="rounded-full border bg-panel px-1.5">{kind}</span>)}
      {busy && <span className="text-running">진행 중</span>}
      {states.includes('awaiting_approval') && <span className="text-waiting">승인 대기</span>}
    </span>
  )
}

const folder = (path: string) => path.split('/').filter(Boolean).at(-1) ?? '/'

export function Projects({ api, runs, visible, show, collapse, collapsed, search, setSearch }: {
  api: Api
  runs: Map<string, Run>
  visible: boolean
  show: () => void
  collapse: ReactNode
  collapsed: boolean
  search: string
  setSearch: (value: string) => void
}) {
  const { projects, conversations, activeId } = useChat()
  const [folded, setFolded] = useState<string[]>([])
  const [more, setMore] = useState<string[]>([])
  const [confirm, setConfirm] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string>()
  const query = search.trim().toLowerCase()
  const trigger = useRef<HTMLButtonElement>(null)
  const [pending, setPending] = useState<string>()
  const focusMessage = useRef(false)
  useEffect(() => {
    if (!pending && focusMessage.current) {
      focusMessage.current = false
      document.getElementById('chat-message')?.focus()
    }
  }, [pending])
  function start(repo: string, defaults?: ProjectAgents) {
    if (pending) {
      focusMessage.current = true
      setPending(undefined)
    }
    setSearch('')
    setFolded(previous => previous.filter(path => path !== repo))
    setConfirm(null)
    setRemoving(undefined)
    newConversation(repo, defaults)
    show()
  }
  function cancelDialog() {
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
  const grouped = new Map<string, Conversation[]>([...projects, ''].map(repo => [repo, []]))
  for (const item of conversations) (grouped.get(item.repo) ?? grouped.get('')!).push(item)
  const groups = [...projects, ''].map(repo => {
    const items = grouped.get(repo)!
    const name = repo ? folder(repo) : '폴더 없는 대화'
    const duplicate = repo && projects.some(other => repo !== other && folder(other) === name)
    const label = duplicate ? name + ' (' + (repo.slice(0, repo.lastIndexOf('/')) || '/') + ')' : name
    const matches = label.toLowerCase().includes(query)
      ? items : items.filter(item => item.title.toLowerCase().includes(query))
    return { repo, label, items, matches }
  }).filter(group => (group.repo || group.items.length) &&
    (!query || group.matches.length || group.label.toLowerCase().includes(query)))

  return (
    <aside hidden={collapsed} className={collapsed ? 'hidden' : 'flex flex-col w-[268px] shrink-0 border-r px-3'}>
      <div className="flex items-center justify-between h-12 shrink-0 pl-2">
        <strong className="text-base font-heading">반장</strong>{collapse}
      </div>
      <label className="flex shrink-0 items-center gap-2 rounded-full bg-panel border focus-within:border-primary px-3 h-9 text-muted">
        <Search size={15} />
        <input type="search" aria-label="프로젝트와 대화 검색" placeholder="프로젝트와 대화 검색"
          value={search} onChange={e => setSearch(e.target.value)}
          className="min-w-0 flex-1 text-ink placeholder:text-muted focus:outline-none" />
      </label>
      <div className="flex items-center justify-between mt-3 pl-2">
        <h2>프로젝트</h2>
        <Button ref={trigger} size="icon" variant="ghost" aria-label="프로젝트 추가" title="프로젝트 추가"
          disabled={add.isPending} onClick={() => add.mutate()}><Plus /></Button>
      </div>
      {pending && (
        <ProjectDialog key={pending} api={api} repo={pending} name={folder(pending)}
          onChange={choose} onClose={cancelDialog} onAdd={defaults => start(pending, defaults)} />
      )}
      {add.error && <p role="alert">{add.error.message}</p>}
      <section aria-label="대화 목록" className="min-h-0 flex-1 overflow-y-auto">
        {!groups.length && <p className="text-muted p-2">검색 결과가 없습니다.</p>}
        {groups.map(({ repo, label, items, matches }) => {
          const Icon = repo ? Folder : MessageSquare
          const open = !!query || !folded.includes(repo)
          const expanded = more.includes(repo)
          return (
            <div key={repo} className="mb-3">
              <div className="flex items-center">
                <button title={repo || label} aria-label={label} aria-expanded={open} disabled={!!query}
                  className="flex flex-1 min-w-0 items-center gap-1 py-2 enabled:hover:bg-raised disabled:text-muted"
                  onClick={() => setFolded(open ? [...folded, repo] : folded.filter(path => path !== repo))}>
                  <ChevronRight size={14} className={open ? 'rotate-90 shrink-0' : 'shrink-0'} />
                  <Icon size={16} className="text-muted shrink-0" aria-hidden="true" />
                  <strong className="truncate">{label}</strong>
                </button>
                {!items.length && <Button size="icon" variant="ghost" aria-label={label + ' 목록에서 빼기'}
                  onClick={() => setRemoving(repo)}><Trash2 /></Button>}
                <Button size="icon" variant="ghost" aria-label={label + ' 새 대화'} title="새 대화"
                  onClick={() => start(repo)}><Plus /></Button>
              </div>
              {!items.length && removing === repo && <div className="card p-2">
                <p>목록에서만 뺍니다. 실제 폴더와 실행 기록은 유지됩니다.</p>
                <Button size="sm" onClick={() => { removeProject(repo); setRemoving(undefined) }}>빼기</Button>
                <Button size="sm" variant="ghost" onClick={() => setRemoving(undefined)}>취소</Button>
              </div>}
              {open && (expanded ? matches : matches.slice(0, 8)).map(item => {
                const { id, title, updatedAt } = item
                const active = visible && id === activeId
                return (
                  <div className="relative group" key={id}>
                    <button
                      className="run"
                      aria-current={active || undefined}
                      aria-pressed={active}
                      aria-label={'열기 대화 ' + title}
                      title={title}
                      onClick={() => {
                        setConfirm(null)
                        useChat.setState({ activeId: id })
                        show()
                      }}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="run-title truncate">{title}</span>
                        <RelativeTime value={updatedAt} />
                      </span>
                      <Activity api={api} item={item} runs={runs} />
                    </button>
                    {confirm === id ? (
                      <div className="p-2 text-xs rounded-xl border bg-panel mb-2">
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
                      <button
                        aria-label={'삭제하기 대화 ' + title}
                        className="absolute right-1 bottom-1 grid place-items-center size-6 rounded-full text-muted hover:text-ink hover:bg-panel opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                        onClick={() => setConfirm(id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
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
