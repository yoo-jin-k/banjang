import { Component, lazy, type ReactNode, Suspense, useEffect, useMemo, useState } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import type { Api, Change, Run } from './api'
import type { Card } from './chatStore'
import { revisionSeq, runDetailQuery } from './runDetailQuery'
import { Button } from './components/ui/button'

import { InlinePatch } from './InlinePatch'
import { useNames } from './names'
const DocumentPreview = lazy(() => import('./DocumentPreview'))
const Reader = lazy(async () => ({ default: (await import('./Changes')).FileReader }))
type Opened = { path: string; kind: 'file' | 'diff' }
type Choice = { context: string; id?: string; file?: string; diff?: string; notice?: string }

export function changeInterval(count: number, truncated: boolean) {
  return count > 100 || truncated ? 15000 : 3000
}

function listInterval(data?: { changes?: Change[]; truncated: boolean }) {
  return changeInterval(data?.changes?.length ?? 0, data?.truncated ?? false)
}

export function useChanges(api: Api, repo: string, id: string, enabled: boolean) {
  return useQuery({
    queryKey: ['workspace', repo, id, 'changes'],
    queryFn: () => api.workspace('changes', repo, id),
    enabled, retry: false,
    staleTime: query => id ? listInterval(query.state.data) : 0,
    refetchInterval: id ? query => query.state.error?.message.endsWith('(409)') ? false : listInterval(query.state.data) : false,
  })
}

export function useBrowser(api: Api, runs: Run[], chat: string, project: string,
  current: string | undefined, visible: boolean) {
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
    runDetailQuery(api, run.id, active)) })
  const options = candidates.filter((_, i) => {
    const data = details[i].data
    return data && !data.run.finished_at && data.events.some(e => e.type === 'worktree_created')
      && !data.events.some(e => e.type === 'worktree_removed')
  })
  const selected = options.find(run => run.id === (state.id ?? current))
  const id = selected?.id ?? ''
  const waiting = candidates.some((run, i) =>
    run.id === (state.id ?? current) && details[i].isPending)
  const cache = useQueryClient()
  const detail = details[candidates.findIndex(run => run.id === id)]?.data
  const key = ['workspace', repo, id, revisionSeq(detail), detail?.state]
  const common = { retry: false, refetchOnWindowFocus: false, gcTime: 0 }
  const enabled = active && !!repo && !waiting
  const files = useQuery({
    ...common, queryKey: [...key, 'files'], enabled: enabled && tab === 1,
    queryFn: () => api.workspace('files', repo, id),
  })
  const changes = useChanges(api, repo, id, enabled && (tab === 2 || !!id))
  const list = tab === 1 ? files : changes
  const paths = changes.data?.changes
  const diff = paths?.find(row => row.path === state.diff)?.path ?? paths?.[0]?.path
  if (enabled && tab === 2 && paths && diff !== state.diff) setChoice({ ...state, id, diff })
  const opened: Opened | undefined = tab === 1 && state.file ? { path: state.file, kind: 'file' }
    : tab === 2 && diff ? { path: diff, kind: 'diff' } : undefined
  const preview = useQuery({
    ...common,
    queryKey: [...key, opened?.kind, opened?.path],
    enabled: enabled && !!opened && state.id === id,
    queryFn: () => api.workspace(opened!.kind, repo, id, opened!.path),
    refetchInterval: id && opened?.kind === 'diff'
      ? listInterval(changes.data)
      : false,
  })
  const gone = !!state.id && !selected && !candidates.some((r, i) =>
    r.id === state.id && !details[i].data)
  const unavailable = (active && (list.error?.message.endsWith('(409)') || changes.error?.message.endsWith('(409)'))) ||
    (opened && preview.error?.message.endsWith('(409)'))
  useEffect(() => {
    if (gone || (id && unavailable)) {
      setChoice({ context, id: '', notice: '작업 폴더가 정리되어 프로젝트 원본으로 돌아왔습니다.' })
      if (id) void cache.invalidateQueries({ queryKey: ['detail', id] })
    } else if (active && state.id === undefined && id) {
      setChoice(previous => ({ ...previous, context, id }))
    }
  }, [active, cache, context, gone, id, state.id, unavailable])
  useEffect(() => {
    if (!active) return
    const refresh = () => { void cache.invalidateQueries({ queryKey: ['workspace', repo, id] }) }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [active, cache, repo, id])
  return {
    tab, setTab, changes, repo, id, options, list, preview, waiting, notice: state.notice,
    opened: state.id === id ? opened : undefined,
    showNotice: !!state.notice && !active,
    choose: (id: string) => {
      if (id && active) void cache.invalidateQueries({ queryKey: ['workspace', repo, id] })
      setChoice({ context, id })
    },
    close: () => setChoice({ ...state, file: undefined }),
    refresh: () => { void cache.invalidateQueries({ queryKey: ['workspace', repo, id] }) },
    open(path: string) {
      setChoice({ ...state, id, [tab === 1 ? 'file' : 'diff']: path })
    },
  }
}
export type BrowserState = ReturnType<typeof useBrowser>

function Retry({ error, retry }: { error: Error; retry: () => void }) {
  return <div role="alert">{error.message}
    <Button variant="outline" size="sm" onClick={retry}>다시 시도</Button>
  </div>
}

type PreviewProps = { browser: BrowserState; chatRepo: string; insert: (message: string) => boolean }
export function BrowserPanel(props: PreviewProps & { cards: Map<string, Card> }) {
  const { browser, cards } = props
  const worker = useNames(state => state.worker)
  const { repo, id, options, list, waiting, notice } = browser
  const data = list.data
  if (!repo) return <p>대화 폴더를 선택하세요.</p>
  return <div className="flex flex-1 flex-col min-h-0 min-w-0">
    <div className="flex items-center gap-2 p-3 border-b">
      보는 곳
      <select aria-label="보는 곳" className="flex-1 min-w-0 bg-panel border rounded-lg h-8 px-2"
        value={id} onChange={e => browser.choose(e.target.value)}>
        <option value="">프로젝트 원본</option>
        {options.map(run => <option key={run.id} value={run.id}>
          {cards.get(run.id)?.title || run.task.split('\n')[0]} {worker}
        </option>)}
      </select>
      <code className="truncate max-w-[30%] text-xs text-muted" title={data?.branch}>{data?.branch}</code>
      <button onClick={browser.refresh}>새로고침</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {waiting || list.isPending ? <p>불러오는 중…</p> :
      list.error ? <Retry error={list.error} retry={browser.refresh} /> : data && <>
        {data.truncated && <p>목록이 잘렸습니다. 앞에서부터 {'files' in data ? 5000 : 1000}개만 표시합니다.</p>}
        {'files' in data ? <div className="file-columns flex flex-1 min-h-0">
          <div className={'w-[216px] shrink-0 overflow-auto p-2 border-r ' + (browser.opened ? 'has-file' : '')}>
            <Files key={repo + id} files={data.files} open={browser.open} selected={browser.opened?.path}
              changes={id ? new Map(browser.changes.data?.changes?.map(row => [row.path, row.status])) : undefined} />
          </div>
          {browser.opened ? <Preview {...props} /> : <p className="center">파일을 고르면 여기에 보입니다.</p>}
        </div> : <div className="flex flex-col flex-1 min-h-0 p-3 gap-2">
          <ChangeList changes={data.changes} open={browser.open} selected={browser.opened?.path} />
          {browser.opened && <Preview {...props} />}
        </div>}
      </>}
  </div>
}

type Directory = Map<string, Directory | null>
type Open = { open: (path: string) => void; selected?: string; changes?: Map<string, Change['status']> }

function Files({ files, ...actions }: { files: string[] } & Open) {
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
      className="w-full rounded-lg bg-raised px-3 h-9 mb-2" onChange={e => setSearch(e.target.value)} />
    {!tree.size ? <p>표시할 파일이 없습니다.</p> :
      <Entries key={query} tree={tree} prefix="" expand={!!query} {...actions} />}
  </>
}

function Entries({ tree, prefix, expand, ...actions }: {
  tree: Directory; prefix: string; expand: boolean
} & Open) {
  const [toggled, toggle] = useState(new Set<string>())
  return <ul>{[...tree].sort(([a, x], [b, y]) =>
    Number(!!y) - Number(!!x) || a.localeCompare(b)).map(([name, dir]) => {
    const path = prefix + name
    const shown = expand !== toggled.has(name)
    const Icon = shown ? ChevronDown : ChevronRight
    const status = actions.changes?.get(path)
    return <li key={name}>
      <button className="flex items-center gap-2 px-2 py-1 w-full rounded-lg aria-[current=true]:bg-raised hover:bg-raised"
        aria-current={actions.selected === path} title={path} aria-expanded={dir ? shown : undefined} onClick={() => {
          if (!dir) return actions.open(path)
          const next = new Set(toggled)
          if (!next.delete(name)) next.add(name)
          toggle(next)
        }}>
        {dir && <Icon size={15} />}<span className="truncate whitespace-pre">{name}</span>{status && <Status status={status} />}
      </button>
      {dir && shown && <div className="pl-3">
        <Entries tree={dir} prefix={path + '/'} expand={expand} {...actions} />
      </div>}
    </li>
  })}</ul>
}

const statuses = { added: '새 파일', modified: '수정', deleted: '삭제', renamed: '이름 변경', conflicted: '충돌' }
function Status({ status }: { status: Change['status'] }) {
  return <span className={'ml-auto shrink-0 text-xs ' + (status === 'added' ? 'text-success'
    : status === 'deleted' || status === 'conflicted' ? 'text-failure' : 'text-waiting')}>{statuses[status]}</span>
}
export function ChangeList({ changes, open, selected }: { changes: Change[] } & Omit<Open, 'changes'>) {
  if (!changes.length) return <p>변경된 파일이 없습니다.</p>
  const total = (key: 'additions' | 'deletions') => changes.reduce((n, row) => n + (row[key] ?? 0), 0)
  return <>
    <p>파일 {changes.length}개 <span className="text-success">+{total('additions')}</span> <span className="text-failure">-{total('deletions')}</span></p>
    <div className="max-h-[28vh] overflow-auto shrink-0">
    {changes.map(row => <button key={row.path} onClick={() => open(row.path)}
      aria-pressed={selected === row.path}
      className="flex items-center gap-2 w-full rounded-lg p-2 hover:bg-raised aria-pressed:bg-raised text-left">
      <Status status={row.status} />
      <span title={row.path} className="truncate flex-1">{row.old_path && row.old_path + ' → '}{row.path}</span>
      {row.additions === null ? '줄 수 표시 안 함' : <><span className="text-success">+{row.additions}</span>
        <span className="text-failure">-{row.deletions}</span></>}
    </button>)}</div>
  </>
}

export class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return <Suspense fallback={<p>불러오는 중…</p>}>{this.props.children}</Suspense>
    return <div role="alert">
      <p>파일을 표시하지 못했습니다.</p>
      <Button variant="outline" size="sm" onClick={() => this.setState({ failed: false })}>다시 시도</Button>
    </div>
  }
}

export const reasons = {
  binary: '글자가 아닌 파일입니다.', too_large: '1MB를 넘어 표시할 수 없습니다.',
  invalid_utf8: 'UTF-8로 읽을 수 없는 파일입니다.',
}
function Preview({ browser, chatRepo, insert }: PreviewProps) {
  const { opened, preview: { data, error } } = browser
  const blocked = browser.id
    ? '작업 중인 문서입니다. 먼저 승인하거나 거절한 뒤 프로젝트 원본에서 요청해 주세요.'
    : browser.repo !== chatRepo ? '이 프로젝트의 대화를 연 뒤 요청해 주세요.' : ''
  return <section className={opened?.kind === 'file'
    ? 'flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden p-2'
    : 'flex flex-col min-h-0'}>
    {opened?.kind === 'file' && <div className="flex items-center gap-2 mb-2 text-xs">
      <span className="truncate mr-auto" title={opened.path}>{opened.path}</span>
      <span className="text-muted shrink-0">읽기 전용</span>
      <Button size="icon" variant="ghost" aria-label="파일 닫기" title="목록으로 돌아가기" onClick={browser.close}><X /></Button>
    </div>}
    {error ? <Retry error={error} retry={browser.refresh} /> : !data ? <p>불러오는 중…</p> :
      data.reason ? <p>{reasons[data.reason]}</p> :
        <PreviewBoundary key={JSON.stringify([browser.repo, browser.id, opened?.kind, opened?.path])}>
          {opened?.kind === 'file' && /\.(md|markdown)$/i.test(opened.path)
            ? <DocumentPreview path={opened.path} content={data.content ?? ''} blocked={blocked} insert={insert}>
                <div className="file-source"><Reader content={data.content ?? ''} /></div>
              </DocumentPreview>
            : opened?.kind === 'file' ? <div className="file-source">
                <Reader content={data.content ?? ''} />
              </div>
            : <InlinePatch diff={data.content ?? ''} />}
        </PreviewBoundary>}
  </section>
}
