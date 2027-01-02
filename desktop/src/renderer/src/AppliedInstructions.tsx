import type { Detail } from './api'
import type { Instruction } from './library'

export function AppliedInstructions({ detail }: { detail?: Detail }) {
  const events = detail?.events
  if (!Array.isArray(events)) return null
  const workflow = events.find((e) => e?.payload?.workflow)?.payload.workflow as
    { instructions?: unknown } | undefined
  if (!Array.isArray(workflow?.instructions)) return null
  const items = workflow.instructions.filter(
    (x): x is Instruction =>
      (x?.kind === 'guide' || x?.kind === 'skill') &&
      typeof x.name === 'string' &&
      x.name.trim() &&
      typeof x.body === 'string' &&
      x.body.trim(),
  )
  if (!items.length) return null
  return (['guide', 'skill'] as const).map((kind) => {
    const entries = items.filter((x) => x.kind === kind)
    return entries.length ? (
      <details key={kind} className="my-2 text-sm break-all">
        <summary className="cursor-pointer text-muted">
          {kind === 'guide' ? '적용한 지침' : '사용한 스킬'} {entries.length}개
        </summary>
        {entries.map(({ name, body }, index) => (
          <div key={index} className="mt-2 border-l pl-3">
            <strong>{name}</strong>
            <p className="whitespace-pre-wrap">{body}</p>
          </div>
        ))}
      </details>
    ) : null
  })
}
