import { create } from 'zustand'

const key = 'banjang-context'
const defaults = { auto: true, percent: 80 }
type Settings = typeof defaults

function normalize(value: Partial<Settings> | null): Settings {
  const percent = value?.percent
  return {
    auto: typeof value?.auto === 'boolean' ? value.auto : defaults.auto,
    percent: typeof percent === 'number' && percent >= 0 && percent <= 95 && percent % 5 === 0
      ? percent : defaults.percent,
  }
}

export function readContextSettings(): Settings {
  try {
    return normalize(JSON.parse(localStorage.getItem(key) ?? 'null'))
  } catch {
    return defaults
  }
}

export const useContextSettings = create<Settings>(readContextSettings)

export function chooseContextSettings(change: Partial<Settings>) {
  const next = normalize({ ...useContextSettings.getState(), ...change })
  useContextSettings.setState(next)
  try {
    localStorage.setItem(key, JSON.stringify(next))
  } catch {
    // 저장할 수 없는 경우에도 현재 창의 선택은 유지합니다.
  }
}
