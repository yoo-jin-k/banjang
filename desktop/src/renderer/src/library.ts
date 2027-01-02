import { create } from 'zustand'

import { problem, type Item, type Instruction, type Skill } from '../../libraryRules'
export * from '../../libraryRules'
import type { LibrarySnapshot } from '../../shared'

const empty: LibrarySnapshot = { items: [], defaults: null, revision: '', warning: '' }
export const useLibrary = create(() => ({ ...empty, loading: false, failed: false, saving: false }))
export function reason(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method .*?: (Error: )?/, '')
    : '파일을 확인해 주세요.'
}
export async function loadLibrary() {
  useLibrary.setState({ loading: true })
  let legacy
  try {
    legacy = localStorage.getItem('banjang-library')
  } catch {
    legacy = undefined
  }
  try {
    const snapshot = await window.banjang.library.load(legacy)
    useLibrary.setState({ ...snapshot, failed: false, loading: false })
  } catch (error) {
    useLibrary.setState({
      ...empty,
      loading: false,
      failed: true,
      warning: '지침함을 불러오지 못했어요. ' + reason(error),
    })
  }
}
let queue = Promise.resolve()
let count = 0
export function saveLibrary(change: Item[] | ((items: Item[]) => Item[])) {
  const state = useLibrary.getState()
  if (state.loading || state.failed || (state.saving && Array.isArray(change)))
    return Promise.resolve(false)
  count++
  useLibrary.setState({ saving: true })
  const result = queue.then(async () => {
    const { items, revision } = useLibrary.getState()
    try {
      const next = typeof change === 'function' ? change(items) : change
      const saved = await window.banjang.library.save(next, revision)
      useLibrary.setState({ items: next, revision: saved, warning: '' })
      return true
    } catch (error) {
      useLibrary.setState({ warning: '저장하지 못했어요. ' + reason(error) })
      return false
    } finally {
      useLibrary.setState({ saving: --count > 0 })
    }
  })
  queue = result.then(() => undefined)
  return result
}

export function restoreDefaults(items: Item[]) {
  const next = [...items]
  for (const entry of useLibrary.getState().defaults ?? []) {
    const item = next.some((x) => x.id === entry.id) ? { ...entry, id: crypto.randomUUID() } : entry
    if (!problem(item, next)) next.push(item)
  }
  return next
}

export function enabled(item: Item, repo = '') {
  if (item.repo) return item.repo === repo && item.enabled
  return repo && Object.hasOwn(item.overrides, repo) ? item.overrides[repo] : item.enabled
}

export function changeSetting(item: Item, repo: string, value: boolean | undefined): Item {
  if (!repo || item.repo) return { ...item, enabled: value ?? item.enabled }
  const overrides = { ...item.overrides }
  if (value === undefined) delete overrides[repo]
  else overrides[repo] = value
  return { ...item, overrides }
}

export function workerSkills(repo: string, items = useLibrary.getState().items) {
  return items.filter(
    (x): x is Skill => x.kind === 'skill' && x.role === 'worker' && enabled(x, repo),
  )
}

export function selectGuides(
  repo: string,
  role: 'lead' | 'worker',
  items = useLibrary.getState().items,
  selected: string[] = [],
) {
  return items.flatMap<Instruction>((item) => {
    if (!enabled(item, repo) || item.kind === 'template') return []
    if (
      item.kind === 'guide'
        ? !item[role]
        : item.role !== role || (role === 'worker' ? !selected.includes(item.name) : !repo)
    )
      return []
    return [{ kind: item.kind, name: item.name, body: item.body }]
  })
}

export function checkedInstructions(instructions: Instruction[]) {
  if (instructions.length > 30) throw new Error('지침과 스킬은 합쳐서 30개까지 보낼 수 있어요.')
  if (instructions.reduce((sum, x) => sum + [...x.body].length, 0) > 30000)
    throw new Error('지침과 스킬 내용이 30000자를 넘어요. 내용을 줄여 주세요.')
  return instructions.length ? { instructions } : {}
}

export function chatGuidance(repo: string) {
  const items = useLibrary.getState().items
  const instructions = checkedInstructions(selectGuides(repo, 'lead', items))
  if (!repo) return instructions
  return {
    ...instructions,
    templates: items.flatMap((x) =>
      x.kind === 'template' && enabled(x, repo)
        ? [{ name: x.name, when: x.when, body: x.body }]
        : [],
    ),
    skills: workerSkills(repo, items).map(({ name, when }) => ({ name, when })),
  }
}
