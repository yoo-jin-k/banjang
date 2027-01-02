import type { Detail, Run } from './api'
import type { Card, Conversation } from './chatStore'
import { runBadgeProps } from './RunInfo'

export const filters = ['전체', '승인 대기', '진행 중', '대기', '멈춤', '끝남'] as const
export type Filter = typeof filters[number]
const priority = ['승인 대기', '진행 중', '멈춤', '대기', '끝남']

export function classify({ state, stopped }: ReturnType<typeof runBadgeProps>): Exclude<Filter, '전체'> {
  if (['succeeded', 'failed', 'rejected', 'usage_limited'].includes(state)) return '끝남'
  if (stopped) return '멈춤'
  if (state === 'awaiting_approval') return '승인 대기'
  return state === 'created' ? '대기' : '진행 중'
}

export type Row = {
  run: Run
  card?: Card
  chat?: Conversation
  title: string
  badge: ReturnType<typeof runBadgeProps>
  filter: Filter
}
export function dashboardModel(runs: Run[], chats: Conversation[], details: Map<string, Detail | undefined>) {
  const owners = new Map<string, { chat: Conversation; card: Card }>()
  const leads = chats.filter(chat => chat.kind !== 'worker' && (chat.messages.length || chat.customTitle || chat.title !== '새 대화'))
  for (const chat of chats) for (const turn of chat.messages) for (const card of turn.cards)
    if (card.runId && !owners.has(card.runId)) owners.set(card.runId, { chat, card })
  const counts = { 전체: 0, '승인 대기': 0, '진행 중': 0, 대기: 0, 멈춤: 0, 끝남: 0 }
  const rows: Row[] = []
  for (const run of new Map(runs.map(r => [r.id, r])).values()) {
    const owner = owners.get(run.id)
    const badge = runBadgeProps(run, details.get(run.id))
    const filter = classify(badge)
    counts[filter]++
    counts.전체++
    rows.push({ run, ...owner, badge, filter, title: owner?.card.title?.trim() || run.task.trim().split('\n')[0] })
  }
  rows.sort((a,b) => priority.indexOf(a.filter) - priority.indexOf(b.filter)
    || Date.parse(b.run.created_at) - Date.parse(a.run.created_at))
  return { rows, leads, counts }
}

export function groupsFor({ rows, leads }: ReturnType<typeof dashboardModel>, filter: Filter, grouped: boolean) {
  const matches = rows.filter(row => filter === '전체' || filter === row.filter)
  if (!grouped) return matches.length ? [{ chat: undefined, items: matches }] : []
  const groups = leads.map(chat => {
    const items = matches.filter(row => row.chat === chat)
    const active = items.some(row => row.filter === '승인 대기' || row.filter === '진행 중')
    const recent = items.reduce((t,row) => Math.max(t, Date.parse(row.run.created_at)), Date.parse(chat.updatedAt))
    return { chat, items, active, recent }
  }).filter(group => filter === '전체' || group.items.length)
    .sort((a,b) => Number(b.active) - Number(a.active) || b.recent - a.recent)
  const direct = matches.filter(row => row.chat?.kind === 'worker')
  const orphans = matches.filter(row => !row.chat)
  return [...groups, ...(direct.length ? [{ chat: undefined, items: direct }] : []), ...(orphans.length ? [{ chat: undefined, items: orphans }] : [])]
}
