import { create } from 'zustand'
import type { Theme } from '../../shared'

export const useTheme = create<Theme>(() => 'light')
const key = 'banjang-theme'

function apply(theme: Theme) {
  document.documentElement.dataset.theme = theme
  useTheme.setState(theme, true)
  void Promise.resolve().then(() => window.banjang.setTheme(theme)).catch(() => {
    // 창 테마를 적용하지 못해도 본문 설정은 유지합니다.
  })
}

export function restoreTheme() {
  let theme: Theme = 'light'
  try {
    if (localStorage.getItem(key) === 'dark') theme = 'dark'
  } catch {
    // 저장소를 읽을 수 없으면 기본 화면으로 엽니다.
  }
  apply(theme)
}

export function chooseTheme(theme: Theme) {
  apply(theme)
  try {
    localStorage.setItem(key, theme)
  } catch {
    // 저장 공간이 부족해도 현재 창에서는 선택을 유지합니다.
  }
}
