export const categories = ['기획', '개발', '테스트', '문서', '기타'] as const
export type Category = (typeof categories)[number]
type Entry = {
  id: string
  name: string
  body: string
  enabled: boolean
  repo: string
  overrides: Record<string, boolean>
}
export type Guide = Entry & { kind: 'guide'; lead: boolean; worker: boolean }
export type Skill = Entry & {
  kind: 'skill'
  when: string
  category: Category
  role: 'lead' | 'worker'
}
export type Item = Guide | Skill | (Entry & { kind: 'template'; when: string })
export type Instruction = Pick<Entry, 'name' | 'body'> & { kind: 'guide' | 'skill' }
export const limits = { guide: 1000, template: 2000, skill: 3000 }

export function problem(item: Item, others: Item[]) {
  if (
    !item ||
    !['guide', 'template', 'skill'].includes(item.kind) ||
    typeof item.id !== 'string' ||
    !item.id.trim() ||
    others.some((x) => x.id === item.id)
  )
    return '항목을 확인해 주세요.'
  if (
    typeof item.name !== 'string' ||
    !item.name.trim() ||
    [...item.name].length > 40 ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(item.name)
  )
    return '이름은 한 줄로 1~40자까지 적어 주세요.'
  const same = others.filter((x) => x.kind === item.kind)
  if (same.length >= 20) return '종류별로 20개까지 저장할 수 있어요.'
  if (same.some((x) => x.name.trim() === item.name.trim())) return '이미 쓰고 있는 이름이에요.'
  const limit = limits[item.kind]
  if (
    typeof item.body !== 'string' ||
    !item.body.trim() ||
    item.body.includes('\0') ||
    [...item.body].length > limit
  )
    return `내용은 1~${limit}자까지 적어 주세요.`
  if (
    typeof item.repo !== 'string' ||
    (item.repo && (!item.repo.trim() || item.repo.includes('\0'))) ||
    typeof item.enabled !== 'boolean' ||
    !item.overrides ||
    typeof item.overrides !== 'object' ||
    Array.isArray(item.overrides) ||
    Object.entries(item.overrides).some(
      ([path, v]) => !path.trim() || path.includes('\0') || typeof v !== 'boolean',
    )
  )
    return '프로젝트 설정을 확인해 주세요.'
  if (item.kind !== 'guide') {
    if (
      typeof item.when !== 'string' ||
      !item.when.trim() ||
      item.when.includes('\0') ||
      [...item.when].length > 200
    )
      return '언제 쓰는지 1~200자로 적어 주세요.'
    if (item.kind === 'template') return ''
    return item.kind === 'skill' &&
      categories.includes(item.category) &&
      ['lead', 'worker'].includes(item.role)
      ? ''
      : '분류와 사용할 사람을 골라 주세요.'
  }
  if (typeof item.lead !== 'boolean' || typeof item.worker !== 'boolean')
    return '대상을 확인해 주세요.'
  return item.worker || item.lead ? '' : '한 명 이상 골라 주세요.'
}

export function filterItems(values: Item[]) {
  const items: Item[] = []
  for (const value of values) if (!problem(value, items)) items.push(value)
  return items
}
export function migrate(values: unknown, defaults: Item[]) {
  if (!Array.isArray(values))
    return { items: defaults, warning: '이전 내용을 읽지 못해 원본을 보관했어요.' }
  const old = values.filter(
    (x) =>
      x &&
      typeof x === 'object' &&
      !('overrides' in x) &&
      ['guide', 'template'].includes(x.kind) &&
      typeof x.body === 'string',
  ).length
  const valid = filterItems(values)
  const missing = values.length - valid.length
  return {
    items: old && old === values.length ? defaults : valid,
    warning: missing
      ? (old ? '예전 형식이 있어요. ' : '') + missing + '개를 읽지 못해 원본을 보관했어요.'
      : '이전 지침함을 옮겼어요.',
  }
}
