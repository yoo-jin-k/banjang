import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { File, Folder, FolderOpen, RefreshCw } from 'lucide-react'
import type { Api, Change, Run } from './api'
import type { Card } from './chatStore'
import { revisionSeq, runDetailQuery } from './runDetailQuery'
import { Button } from './components/ui/button'

const DocumentPreview = lazy(() => import('./DocumentPreview'))
const Changes = lazy(() => import('./Changes'))
const Reader = lazy(async () => ({ default: (await import('./Changes')).FileReader }))
type Opened = { path: string; kind: 'file' | 'diff'; interval: number }
type Choice = { context: string; id?: string; opened?: Opened; notice?: string }

export function changeInterval(count: number, truncated: boolean) {
  return count > 100 || truncated ? 15000 : 3000
}

function listInterval(data?: { changes?: Change[]; truncated: boolean }) {
  return changeInterval(data?.changes?.length ?? 0, data?.truncated ?? false)
}

export function useBrowser(api: Api, runs: Run[], chat: string, project: string,
  current: string | undefined, visible: boolean, onOpen: (kind: Opened['kind']) => void) {
  const [tab, setTab] = useState(0)
  const active = visible && (tab === 1 || tab === 2)
  const repo = current ? runs.find(run => run.id === current)?.repo ?? '' : project
  const context = JSON.stringify([chat, repo, current])
  const [choice, setChoice] = useState<Choice>({ context })
  const state: Choice = choice.context === context ? choice : { context }
  if (choice.context !== context) setChoice(state)
  const candidates = runs.filter(run => run.repo === repo && !run.finished_at &&
    (active || run.id === state.id))
  const details = useQueries({ queries: candidates.map(run =>
    runDetailQuery(api, run.id, active || !!state.opened)) })
  const options = candidates.filter((_, i) => {
    const data = details[i].data
    return data && !data.run.finished_at && data.events.some(e => e.type === 'worktree_created')
      && !data.events.some(e => e.type === 'worktree_removed')
  })
  const selected = options.find(run => run.id === (state.id ?? current))
  const id = selected?.id ?? ''
  const waiting = state.id === undefined && candidates.some((run, i) =>
    run.id === current && details[i].isPending)
  const cache = useQueryClient()
  const detail = details[candidates.findIndex(run => run.id === id)]?.data
  const key = ['workspace', repo, id, revisionSeq(detail), detail?.state]
  const common = { retry: false, refetchOnWindowFocus: true, gcTime: 0 }
  const list = useQuery({
    ...common,
    queryKey: [...key, tab],
    enabled: active && !!repo && !waiting,
    queryFn: () => api.workspace(tab === 1 ? 'files' : 'changes', repo, id),
    refetchInterval: id && tab === 2 ? query => listInterval(query.state.data) : false,
  })
  const opened = state.opened
  const preview = useQuery({
    ...common,
    queryKey: [...key, opened?.kind, opened?.path],
    enabled: !!opened && !!repo && state.id === id,
    queryFn: () => api.workspace(opened!.kind, repo, id, opened!.path),
    refetchInterval: id && opened?.kind === 'diff'
      ? (tab === 2 && list.data ? listInterval(list.data) : opened.interval)
      : false,
  })
  const gone = !!state.id && !selected && !candidates.some((r, i) =>
    r.id === state.id && !details[i].data)
  const unavailable = (active && list.error?.message.endsWith('(409)')) ||
    (opened && preview.error?.message.endsWith('(409)'))
  useEffect(() => {
    if (gone || (id && unavailable)) {
      setChoice({ context, id: '', notice: '작업 폴더가 정리되어 프로젝트 원본으로 돌아왔습니다.' })
      if (id) void cache.invalidateQueries({ queryKey: ['detail', id] })
    } else if (active && state.id === undefined && id) {
      setChoice({ context, id })
    }
  }, [active, cache, context, gone, id, state.id, unavailable])
  useEffect(() => {
    if (!active && !opened) return
    const refresh = () => { void cache.invalidateQueries({ queryKey: ['workspace'] }) }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [active, opened, cache])
  return {
    tab, setTab, repo, id, options, list, preview, waiting, notice: state.notice,
    opened: state.id === id ? opened : undefined,
    showNotice: !!state.notice && !active,
    label: selected?.task ?? '프로젝트 원본',
    choose: (id: string) => setChoice({ context, id }),
    close: () => setChoice({ ...state, opened: undefined }),
    refresh: () => { void cache.invalidateQueries({ queryKey: key }) },
    open(path: string) {
      const interval = listInterval(list.data)
      const kind = tab === 1 ? 'file' : 'diff'
      setChoice({ context, id, opened: { path, kind, interval } })
      onOpen(kind)
    },
  }
}
export type BrowserState = ReturnType<typeof useBrowser>

function Retry({ error, retry }: { error: Error; retry: () => void }) {
  return <div role="alert">{error.message}
    <Button variant="outline" size="sm" onClick={retry}>다시 시도</Button>
  </div>
}

function Refresh({ browser }: { browser: BrowserState }) {
  return <Button size="icon" variant="ghost" aria-label="새로고침" onClick={browser.refresh}>
    <RefreshCw />
  </Button>
}

export function BrowserPanel({ browser, cards }: { browser: BrowserState; cards: Map<string, Card> }) {
  const { repo, id, options, list, waiting, notice } = browser
  const data = list.data
  if (!repo) return <p>대화 폴더를 선택하세요.</p>
  return <div className="space-y-3">
    <div className="flex items-center gap-2">
      보는 곳
      <select aria-label="보는 곳" className="flex-1 min-w-0 bg-panel border rounded-full h-8 px-2"
        value={id} onChange={e => browser.choose(e.target.value)}>
        <option value="">프로젝트 원본</option>
        {options.map(run => <option key={run.id} value={run.id}>
          {cards.get(run.id)?.title || run.task.split('\n')[0]}
        </option>)}
      </select>
      <Refresh browser={browser} />
    </div>
    {notice && <p role="status">{notice}</p>}
    {waiting || list.isPending ? <p>불러오는 중…</p> :
      list.error ? <Retry error={list.error} retry={browser.refresh} /> : data && <>
        <p className="text-muted break-all">브랜치 {data.branch}</p>
        {data.truncated && <p>목록이 잘렸습니다. 앞에서부터 {'files' in data ? 5000 : 1000}개만 표시합니다.</p>}
        {'files' in data ? <Files key={repo + id} files={data.files} open={browser.open} />
          : <ChangeList changes={data.changes} open={browser.open} />}
      </>}
  </div>
}

type Directory = Map<string, Directory | null>
type Open = { open: (path: string) => void }

function Files({ files, open }: { files: string[] } & Open) {
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const tree = useMemo(() => {
    const root: Directory = new Map()
    for (const path of files) {
      const parts = path.split('/')
      const name = parts.pop()!
      if (!name.toLowerCase().includes(query)) continue
      let dir = root
      for (const part of parts) {
        if (!dir.has(part)) dir.set(part, new Map())
        dir = dir.get(part)!
      }
      dir.set(name, null)
    }
    return root
  }, [files, query])
  return <>
    <input type="search" aria-label="파일 검색" placeholder="파일 검색" value={search}
      className="w-full rounded-full border bg-panel px-3 h-9" onChange={e => setSearch(e.target.value)} />
    {!tree.size ? <p>표시할 파일이 없습니다.</p> :
      <Entries key={query} tree={tree} prefix="" expand={!!query} open={open} />}
  </>
}

function Entries({ tree, prefix, expand, open }: {
  tree: Directory; prefix: string; expand: boolean
} & Open) {
  const [toggled, toggle] = useState(new Set<string>())
  return <ul>{[...tree].sort(([a, x], [b, y]) =>
    Number(!!y) - Number(!!x) || a.localeCompare(b)).map(([name, dir]) => {
    const path = prefix + name
    const shown = expand !== toggled.has(name)
    const Icon = dir ? shown ? FolderOpen : Folder : File
    return <li key={name}>
      <button className="flex items-center gap-2 px-2 py-1 w-full rounded-full hover:bg-raised"
        title={path} aria-expanded={dir ? shown : undefined} onClick={() => {
          if (!dir) return open(path)
          const next = new Set(toggled)
          if (!next.delete(name)) next.add(name)
          toggle(next)
        }}>
        <Icon size={15} /><span className="truncate whitespace-pre">{name}</span>
      </button>
      {dir && shown && <div className="pl-3">
        <Entries tree={dir} prefix={path + '/'} expand={expand} open={open} />
      </div>}
    </li>
  })}</ul>
}

const statuses = { added: '새 파일', modified: '수정', deleted: '삭제', renamed: '이름 변경', conflicted: '충돌' }
function ChangeList({ changes, open }: { changes: Change[] } & Open) {
  if (!changes.length) return <p>변경된 파일이 없습니다.</p>
  const total = (key: 'additions' | 'deletions') => changes.reduce((n, row) => n + (row[key] ?? 0), 0)
  return <>
    <p>파일 {changes.length}개, +{total('additions')} -{total('deletions')}</p>
    {changes.map(row => <button key={row.path} onClick={() => open(row.path)}
      className="block w-full rounded-xl border p-3 bg-panel hover:bg-raised text-left break-all">
      <span className="block whitespace-pre-wrap">{row.old_path && row.old_path + ' → '}{row.path}</span>
      {statuses[row.status]} {row.additions === null ? '줄 수 표시 안 함' : '+' + row.additions + ' -' + row.deletions}
    </button>)}
  </>
}

const reasons = {
  binary: '글자가 아닌 파일입니다.', too_large: '1MB를 넘어 표시할 수 없습니다.',
  invalid_utf8: 'UTF-8로 읽을 수 없는 파일입니다.',
}
export function Preview({ browser, chatRepo, insert }: {
  browser: BrowserState
  chatRepo: string
  insert: (message: string) => boolean
}) {
  const { opened, label, preview: { data, error } } = browser
  const blocked = browser.id
    ? '작업 중인 문서입니다. 먼저 승인하거나 거절한 뒤 프로젝트 원본에서 요청해 주세요.'
    : browser.repo !== chatRepo ? '이 프로젝트의 대화를 연 뒤 요청해 주세요.' : ''
  return <section className={opened?.kind === 'file'
    ? 'flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden p-4'
    : 'min-h-0 overflow-auto p-4'}>
    <div className="flex items-center justify-between mb-2">
      <span className="truncate">보는 곳 {label} {data?.branch}</span>
      <Refresh browser={browser} />
    </div>
    {error ? <Retry error={error} retry={browser.refresh} /> : !data ? <p>불러오는 중…</p> :
      data.reason ? <p>{reasons[data.reason]}</p> :
        <Suspense fallback={<p>불러오는 중…</p>}>
          {opened?.kind === 'file' && /\.(md|markdown)$/i.test(opened.path)
            ? <DocumentPreview key={JSON.stringify([browser.repo, browser.id, opened.path])}
                path={opened.path} content={data.content ?? ''} blocked={blocked} insert={insert}>
                <div className="file-source"><Reader content={data.content ?? ''} /></div>
              </DocumentPreview>
            : opened?.kind === 'file' ? <div className="file-source">
                <Reader key={opened.path} content={data.content ?? ''} />
              </div>
            : <Changes diff={data.content ?? ''} />}
        </Suspense>}
  </section>
}
