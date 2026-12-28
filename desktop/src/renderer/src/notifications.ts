import { create } from 'zustand'
import type { TaskNotice } from '../../shared'
import type { RunEvent } from './api'

const key = 'banjang-notifications'
export const useNotifications = create<boolean>(() => {
  try {
    return localStorage.getItem(key) !== 'false'
  } catch {
    return true
  }
})

export function chooseNotifications(enabled: boolean) {
  useNotifications.setState(enabled, true)
  try {
    localStorage.setItem(key, String(enabled))
  } catch {
    // 저장할 수 없는 경우에도 현재 창의 선택은 유지합니다.
  }
}

export function taskName(title: string | null | undefined, task: string) {
  const line = title?.trim() || task.split(/[\r\n\u0085\u2028\u2029]/, 1)[0]
  const clean = line.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  const label = clean.replace(/(?:^|\s)(?:[A-Za-z]:[\\/]|[~.]?\.?\/|\\\\)\S+/g, ' ').trim()
  return Array.from(label).slice(0, 60).join('').trimEnd() || '작업'
}

export async function notifyReply(chat: { id: string; title: string }, result: 'reply' | 'proposal' | 'failure') {
  if (!useNotifications.getState()) return
  const titles = {
    reply: '답변이 왔어요',
    proposal: '맡길 작업을 확인해 주세요',
    failure: '답변을 받지 못했어요',
  }
  try {
    const label = taskName(chat.title, '')
    await window.banjang.notify({
      chat_id: chat.id, title: titles[result],
      body: result === 'failure' ? label + ' / 다시 시도를 눌러 주세요.' : label,
    })
  } catch {
    // 알림을 보내지 못해도 답변과 자동 시작은 유지합니다.
  }
}

export function noticeText({ type, payload }: RunEvent) {
  const reason = '이유를 확인해 주세요.'
  if (type === 'run_interrupted' && payload.reason === '실행 처리 실패')
    return { title: '작업이 멈췄어요', hint: '이어서 하기를 눌러 주세요.' }
  if (type !== 'state_changed') return
  switch (payload.to) {
    case 'awaiting_approval':
      if (payload.from === 'merging') return { title: '원본에 합치지 못했어요', hint: reason }
      if (payload.revision_failed === true) return { title: '의견대로 고치지 못했어요', hint: reason }
      return { title: '확인할 작업이 있어요', hint: '바뀐 내용을 보고 승인해 주세요.' }
    case 'succeeded':
      return { title: '작업을 원본에 합쳤어요', hint: '' }
    case 'failed':
      return { title: '작업이 실패했어요', hint: reason }
    case 'usage_limited':
      return { title: 'AI 사용량이 다 찼어요', hint: '작업이 끝났어요. 나중에 다시 맡겨 주세요.' }
  }
}

export function createNotifier() {
  // 엔진은 작업별 순서대로 전송하므로 마지막 번호만 보관합니다.
  const last = new Map<string, number>()
  return async (id: string, event: RunEvent, name: () => string | Promise<string>,
    send: (notice: TaskNotice) => Promise<void>) => {
    const text = noticeText(event)
    if (!text || event.seq <= (last.get(id) ?? 0)) return
    last.set(id, event.seq)
    if (!useNotifications.getState()) return
    try {
      const label = await name()
      if (useNotifications.getState())
        await send({ run_id: id, title: text.title, body: text.hint ? label + ' / ' + text.hint : label })
    } catch {
      // 삭제된 작업이나 알림 전송 오류가 구독을 끊지 않도록 합니다.
    }
  }
}
