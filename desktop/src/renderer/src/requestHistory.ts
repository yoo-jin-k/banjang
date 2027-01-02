import type { ChatMessage } from './api'
import type { Conversation, Turn } from './chatStore'
import { interviewSections } from './interview'

function replyText(turn: Turn, latest: boolean) {
  let text = turn.text
  if (turn.interview) {
    for (const { name, lines } of interviewSections(turn.interview))
      text += '\n' + name + '\n' + lines.join('\n')
  }
  if (latest) {
    const plans = turn.cards.map((card) => [...('\n작업계획서\n' + card.task)])
    let remaining = Math.max(0, 8000 - [...text].length)
    // 짧은 계획서를 먼저 배정하고 남은 길이를 긴 계획서끼리 나눕니다.
    const lengths = plans.map((plan) => plan.length).sort((a, b) => a - b)
    let share = 0
    for (const [index, length] of lengths.entries()) {
      share = Math.floor(remaining / (plans.length - index))
      if (length >= share) break
      remaining -= length
    }
    for (const plan of plans) text += plan.slice(0, share).join('')
  }
  return text
}

export function requestHistory(current: Conversation, turns: Turn[], compact = false) {
  const { id, repo, lead, summary, contextStart } = current
  const prefix: ChatMessage[] = summary
    ? [{ role: 'user', text: '지난 대화 요약: ' + summary }]
    : []
  const tail: ChatMessage[] = compact ? [{ role: 'user', text: '여기까지 요약해 주세요.' }] : []
  const recent = turns.slice(contextStart).slice(-(40 - prefix.length - tail.length))
  const latest = recent.findLast((turn) => turn.role === 'assistant' && turn.cards.length)
  const history = recent.map((turn) => ({
    role: turn.role,
    text: turn.role === 'assistant' ? replyText(turn, turn === latest) : turn.text,
  }))
  const messages = [...prefix, ...history, ...tail].map(({ role, text }) => ({
    role,
    text: Array.from(text).slice(0, 8000).join(''),
  }))
  return { chat_id: id, ...(repo ? { repo } : {}), lead, messages }
}
