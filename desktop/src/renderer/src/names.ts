import { create } from 'zustand'

const key = 'banjang-names'
export const defaults = { lead: '반장', worker: '일꾼' }
export const roles = ['lead', 'worker'] as const
export const descriptions = { lead: '나와 대화하고 일을 나눠 줘요', worker: '맡은 일을 직접 해요' }
type Names = typeof defaults

function normalize(value: string, fallback: string) {
  return [...value.replace(/[\r\n]+/g, ' ').trim()].slice(0, 10).join('').trim() || fallback
}

function names({ lead, worker }: Names) {
  return { lead: normalize(lead, defaults.lead), worker: normalize(worker, defaults.worker) }
}

export function readNames(): Names {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (typeof saved?.lead === 'string' && typeof saved.worker === 'string') {
      const result = names(saved)
      if (result.lead !== result.worker) return result
    }
  } catch {
    // 저장소를 읽지 못해도 기본 이름으로 시작합니다.
  }
  return defaults
}

export const useNames = create<Names>(readNames)

export function saveNames(input: Names) {
  const next = names(input)
  if (next.lead === next.worker) return false
  useNames.setState(next)
  try {
    localStorage.setItem(key, JSON.stringify(next))
  } catch {
    // 저장에 실패해도 현재 창에서는 선택을 유지합니다.
  }
  return true
}
