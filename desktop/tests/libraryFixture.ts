import type { Item } from '../src/libraryRules'
const base = { enabled: true, repo: '', overrides: {}, body: '예시' }
export const initial: Item[] = [
  ...Array.from({ length: 8 }, (_, i) => ({
    ...base,
    kind: 'guide' as const,
    id: 'g' + i,
    name: i ? '규칙' + i : '시킨 것만 고치기',
    worker: true,
    lead: i === 0,
  })),
  ...Array.from({ length: 4 }, (_, i) => ({
    ...base,
    kind: 'template' as const,
    id: 't' + i,
    name: '양식' + i,
    when: '예시',
    body: '[[기능 이름]] [[쓰는 사람과 이유]] [[가]] [[나]] [[다]] [[라]] [[마]] [[바]]',
  })),
  ...Array.from({ length: 11 }, (_, i) => ({
    ...base,
    kind: 'skill' as const,
    id: 's' + i,
    name: ['클린 코드', '화면 만들기', '데이터 구조', '서버 기능'][i] ?? '방법' + i,
    when: '예시',
    role: 'worker' as const,
    category: '개발' as const,
  })),
]
