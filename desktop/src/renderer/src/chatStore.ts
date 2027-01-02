import { readInterview, readSkills, type Interview } from './interview'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { type ProposedTask, chatIdPattern, validChatPath } from '../../shared'
import type { AgentChoice, ChatMessage, ChatFile, ContextUsage } from './api'

export function folder(path: string, includeParent = false) {
  return path.split('/').filter(Boolean).slice(includeParent ? -2 : -1).join('/') || '/'
}

export type Card = ProposedTask & { planned?: boolean; skills?: string[]; agent: AgentChoice; reviewer?: AgentChoice | null; runId?: string; reportedSeq?: number; dispatchError?: string }
export type Turn = ChatMessage & {
  cards: Card[]
  interview?: Interview|null
  files?: ChatFile[]
  kind?: 'report'
  source?: number
  reportRun?: string
  dispatch?: 'starting' | 'started' | 'failed'
  dispatchError?: string
  reported?: boolean
  replyError?: string
}
type Content = {
  contextStart: number
  summary?: string
  context?: ContextUsage
  worker: AgentChoice
  reviewer: AgentChoice | null
  repo: string
  path: string
  lead: AgentChoice
  messages: Turn[]
}
export const defaultAgent: AgentChoice = { kind: 'claude', model: 'sonnet' }
export type Conversation = Content & { kind?: 'worker'; id: string; title: string; customTitle?: string; createdAt: string; updatedAt: string }
export type ProjectAgents = Pick<Content, 'lead' | 'worker'>
type History = {
  projectAgents: Record<string, ProjectAgents>
  projects: string[]
  conversations: Conversation[]
  openIds: string[]
  activeId: string
}

function normalizeTitle(value: unknown) {
  if (typeof value !== 'string') return undefined
  return Array.from(value.trim().replace(/[\r\n]+/g, ' ')).slice(0, 40).join('').trimEnd() || undefined
}

function titleOf(messages: Turn[]) {
  const line = messages[0]?.text.split(/\r|\n/, 1)[0]
  return line?.trim() ? Array.from(line).slice(0, 40).join('') : '새 대화'
}

function conversationTitle(messages: Turn[], value: unknown) {
  const customTitle = normalizeTitle(value)
  return { customTitle, title: customTitle ?? titleOf(messages) }
}

function createConversation({
  worker = defaultAgent, reviewer = null, repo = '', path = '', lead = defaultAgent, messages = [],
}: Partial<Content> = {}): Conversation {
  const now = new Date().toISOString()
  return {
    contextStart: 0, worker, reviewer, repo, path, lead, messages, id: crypto.randomUUID(),
    title: titleOf(messages), createdAt: now, updatedAt: now,
  }
}

function history(items: Conversation[], selected?: string, saved?: unknown, tabs: string[] = []): Omit<History, 'projectAgents'> {
  const conversations = items.length
    ? items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 50)
    : [createConversation()]
  const activeId = conversations.find((item) => item.id === selected)?.id ?? conversations[0].id
  const valid = (path: unknown): path is string =>
    typeof path === 'string' && path.startsWith('/') && !path.includes('\0')
  const projects = new Set<string>(Array.isArray(saved) && saved.every(valid) ? saved : [])
  for (const item of [...conversations].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    if (valid(item.repo)) projects.add(item.repo)
  }
  const openIds = tabs.filter(id => conversations.some(item => item.id === id))
  if (!openIds.includes(activeId)) openIds.push(activeId)
  return { conversations, openIds, activeId, projects: [...projects] }
}

function validAgent(agent: AgentChoice) {
  if (agent?.kind === 'claude') return ['sonnet', 'opus', 'haiku'].includes(agent.model ?? '')
  return (
    agent?.kind === 'codex' &&
    (agent.model === undefined ||
      (typeof agent.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(agent.model)))
  )
}

function validOrder(cards: Card[]) {
  const done = new Set<string>()
  for (const card of cards) {
    const parents = card.depends_on
    if (parents !== undefined && (!Array.isArray(parents) || new Set(parents).size !== parents.length))
      return false
  }
  while (done.size < cards.length) {
    const next = cards.find((card) =>
      !done.has(card.id) && (card.depends_on ?? []).every((id) => done.has(id)))
    if (!next) return false
    done.add(next.id)
  }
  return true
}

function restore(value: unknown): Content | null {
  const data = value as Conversation
  if (typeof data?.path !== 'string' || !validAgent(data.lead) || !Array.isArray(data.messages))
    return null
  const { path, lead, messages } = data
  const repo = typeof data.repo === 'string' ? data.repo : ''
  const valid = messages.every(
    (turn, i) =>
      turn?.role === (i % 2 ? 'assistant' : 'user') &&
      (turn.replyError === undefined || typeof turn.replyError === 'string') &&
      (turn.dispatchError === undefined || typeof turn.dispatchError === 'string') &&
      (turn.kind === undefined || (turn.kind === 'report' && turn.role === 'user' &&
        typeof turn.source === 'number' && Number.isInteger(turn.source) &&
        turn.source >= 0 && turn.source < i && turn.source % 2 === 1)) &&
      typeof turn.text === 'string' &&
      !!turn.text.trim() &&
      Array.isArray(turn.cards) &&
      turn.cards.length <= (i % 2 ? 5 : 0) &&
      new Set(turn.cards.map((card) => card?.id)).size === turn.cards.length &&
      turn.cards.every(
        (card) =>
          typeof card?.id === 'string' &&
          /^[a-z0-9][a-z0-9-]{0,31}$/.test(card.id) &&
          (card.title == null || typeof card.title === 'string') &&
          typeof card.task === 'string' &&
          [...card.task].length <= 4000 &&
          validAgent(card.agent) &&
          (card.reviewer == null || validAgent(card.reviewer)) &&
          (card.dispatchError === undefined || typeof card.dispatchError === 'string') &&
          (card.runId === undefined || (typeof card.runId === 'string' && !!card.runId.trim())),
      ) && validOrder(turn.cards),
  )
  if (!valid) return null
  const { contextStart, summary, context } = data
  const start = Number.isSafeInteger(contextStart) && contextStart >= 0 && contextStart <= messages.length
    ? contextStart : 0
  const validContext = context && ['reported', 'estimated'].includes(context.source) &&
    (context.used === null || (Number.isSafeInteger(context.used) && context.used >= 0)) &&
    (context.window === null || (Number.isSafeInteger(context.window) && context.window > 0))
  return {
    contextStart: start,
    summary: start && typeof summary === 'string' ? Array.from(summary).slice(0, 8000).join('') : undefined,
    context: validContext ? context : undefined,
    repo, path, lead,
    reviewer: data.reviewer && validAgent(data.reviewer) ? data.reviewer : null,
    worker: validAgent(data.worker) ? data.worker : defaultAgent,
    messages: messages.map((turn) => {
      const cards = turn.cards.map(card => ({
        ...card,
        ...(card.skills === undefined ? {} : {skills:readSkills(card.skills)}),
        ...(card.planned === undefined ? {} : {planned:card.planned === true}),
        branch:card.branch == null || typeof card.branch === 'string' ? card.branch : null,
      }))
      const interview = turn.interview === undefined ? undefined : readInterview(turn.interview)
      if (turn.files === undefined) return { ...turn, cards, interview }
      const files = turn.role === 'assistant' && Array.isArray(turn.files)
        ? turn.files.slice(0, 50).filter((file) =>
            validChatPath(file?.path) && Number.isSafeInteger(file.size) && file.size >= 0)
        : []
      return { ...turn, cards, files, interview }
    }),
  }
}

export const useStorageWarning = create<boolean>(() => false)

function restoreHistory(value: unknown) {
  const data = value as History
  const valid: Conversation[] = []
  const seen = new Set<string>()
  if (Array.isArray(data?.conversations)) {
    for (const item of data.conversations) {
      const content = restore(item)
      if (!content || typeof item.id !== 'string' || !chatIdPattern.test(item.id) || seen.has(item.id) ||
          typeof item.title !== 'string' ||
          ![item.createdAt, item.updatedAt].every(
            (date) => typeof date === 'string' && Number.isFinite(Date.parse(date)),
          )) continue
      seen.add(item.id)
      valid.push({
        ...content, kind: item.kind === 'worker' ? 'worker' : undefined, id: item.id, ...conversationTitle(content.messages, item.customTitle),
        createdAt: item.createdAt, updatedAt: item.updatedAt,
      })
    }
  }
  const restored = history(valid, data?.activeId, data?.projects)
  const tabs = data?.openIds
  if (Array.isArray(tabs) && tabs.includes(restored.activeId) && new Set(tabs).size === tabs.length &&
      tabs.every(id => restored.conversations.some(item => item.id === id))) restored.openIds = tabs
  const projectAgents: History['projectAgents'] = {}
  for (const repo of restored.projects) {
    const pair = data?.projectAgents?.[repo]
    if (pair && validAgent(pair.lead) && validAgent(pair.worker))
      projectAgents[repo] = { lead: pair.lead, worker: pair.worker }
  }
  return { ...restored, projectAgents }
}

const legacyKey = 'banjang-chat'
const storage = createJSONStorage<History>(() => ({
  getItem(name) {
    try {
      const raw = localStorage.getItem(name)
      if (raw) {
        JSON.parse(raw)
        return raw
      }
      const saved = JSON.parse(localStorage.getItem(legacyKey) ?? 'null')?.state
      const legacy = restore(saved)
      if (!legacy) return null
      const item = { ...createConversation(legacy), ...conversationTitle(legacy.messages, saved.customTitle) }
      const migrated = JSON.stringify({ state: history([item]), version: 0 })
      try {
        localStorage.setItem(name, migrated)
        localStorage.removeItem(legacyKey)
      } catch {
        // 저장 공간이 부족해도 원본을 유지하고 이번 세션에서 대화를 표시합니다.
        useStorageWarning.setState(true)
      }
      return migrated
    } catch {
      return null
    }
  },
  setItem(name, value) {
    try {
      localStorage.setItem(name, value)
      useStorageWarning.setState(false)
    } catch {
      // 실행 요청이 이미 접수될 수 있으므로 저장 실패 시에도 실행 ID를 화면에 유지합니다.
      useStorageWarning.setState(true)
    }
  },
  removeItem: (name) => localStorage.removeItem(name),
}))

export const useChat = create<History>()(
  persist((): History => ({ ...history([]), projectAgents: {} }), {
    name: 'banjang-chats',
    storage,
    merge: restoreHistory,
  }),
)

export function activeConversation(state: History) {
  return state.conversations.find((item) => item.id === state.activeId)!
}

export const drafts = new Map<string, string>()

useChat.subscribe(({ conversations }) => {
  for (const id of drafts.keys()) {
    if (!conversations.some(chat => chat.id === id)) drafts.delete(id)
  }
})

export function openConversation(id: string) {
  const state = useChat.getState()
  if (state.conversations.some(chat => chat.id === id))
    useChat.setState(history([...state.conversations], id, state.projects, state.openIds))
}

function withoutTab({ openIds, activeId }: History, id: string) {
  const index = openIds.indexOf(id)
  const tabs = openIds.filter(tab => tab !== id)
  return { tabs, selected: activeId === id ? tabs[index] ?? tabs[index - 1] : activeId }
}

export function closeTab(id: string) {
  const state = useChat.getState()
  if (state.openIds.length <= 1) return
  const { tabs, selected } = withoutTab(state, id)
  useChat.setState(history([...state.conversations], selected, state.projects, tabs))
}

export function newConversation(repo = activeConversation(useChat.getState()).repo, defaults?: ProjectAgents, attach = false, kind?: Conversation['kind']) {
  const state = useChat.getState()
  const current = activeConversation(state)
  const empty = state.conversations.find((item) => item.kind === kind && item.repo === repo && !drafts.has(item.id) && !item.messages.length && !item.customTitle)
  if (empty) {
    openConversation(empty.id)
    return
  }
  if (attach && current.kind === kind && !current.repo && !current.messages.length && !current.customTitle) {
    updateConversation(current.id, { ...(defaults ?? state.projectAgents[repo]), repo, path: '' })
    if (defaults) useChat.setState({ projectAgents: { ...state.projectAgents, [repo]: defaults } })
    return
  }
  const next = createConversation({
    ...current, ...(defaults ?? state.projectAgents[repo]), repo, path: current.repo === repo ? current.path : '', messages: [],
  })
  next.kind = kind
  useChat.setState({
    ...history([next, ...state.conversations], next.id, state.projects, state.openIds),
    projectAgents: defaults ? { ...state.projectAgents, [repo]: defaults } : state.projectAgents,
  })
}

export function removeProject(repo: string) {
  const state = useChat.getState()
  if (state.conversations.some((item) => item.repo === repo)) return
  const projectAgents = { ...state.projectAgents }
  delete projectAgents[repo]
  useChat.setState({ projects: state.projects.filter((path) => path !== repo), projectAgents })
}

export function renameConversation(id: string, value: string) {
  useChat.setState(({ conversations }) => ({
    conversations: conversations.map(item => item.id === id
      ? { ...item, ...conversationTitle(item.messages, value) }
      : item),
  }))
}

export function deleteConversation(id: string) {
  const state = useChat.getState()
  const { tabs, selected } = withoutTab(state, id)
  useChat.setState(history(state.conversations.filter(item => item.id !== id), selected, state.projects, tabs))
}

export function updateConversation(
  id: string,
  change: Partial<Content> | ((current: Content) => Partial<Content>),
  touch = false,
) {
  const { conversations, activeId, projects, openIds } = useChat.getState()
  const current = conversations.find((item) => item.id === id)
  if (!current) return
  const patch = typeof change === 'function' ? change(current) : change
  const next = { ...current, ...patch, title: current.customTitle ?? titleOf(patch.messages ?? current.messages) }
  if (touch) {
    next.updatedAt = new Date().toISOString()
    useChat.setState(history([next, ...conversations.filter((item) => item !== current)], activeId, projects, openIds))
  } else {
    useChat.setState(history(conversations.map((item) => item === current ? next : item), activeId, projects, openIds))
  }
}

export function updateCard(chatId: string, index: number, id: string, patch: Partial<Card>) {
  updateConversation(chatId, ({ messages }) => ({
    messages: messages.map((turn, i) =>
      i === index
        ? {
            ...turn,
            cards: turn.cards.map((card) => (card.id === id ? { ...card, ...patch } : card)),
          }
        : turn,
    ),
  }), !!patch.runId)
}
