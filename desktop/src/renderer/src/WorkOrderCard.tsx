import { useState } from 'react'
import type { Card } from './chatStore'
import { Button } from './components/ui/button'
import { orderBlocks, parseOrder } from './workOrder'

export function WorkOrderCard({
  card,
  locked,
  change,
}: {
  card: Card
  locked: boolean
  change: (task: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [expanded, expand] = useState(false)
  const order = parseOrder(card.task)
  return (
    <>
      {!card.planned || editing ? (
        <textarea
          aria-label={card.id + ' 지시문'}
          rows={card.planned ? 12 : 3}
          maxLength={4000}
          disabled={locked}
          className="w-full rounded-xl border p-3 bg-panel"
          value={card.task}
          onChange={(e) => change(e.target.value)}
        />
      ) : (
        <div className="space-y-3 break-words text-sm">
          {order.title !== card.title && <strong>{order.title}</strong>}
          {order.sections
            .filter((s) => expanded || [2, 3, 7].includes(s.number))
            .map((s) => (
              <section key={s.number}>
                <h3 className="font-semibold">{s.name}</h3>
                {orderBlocks(s.text).map((block, index) => {
                  if (block.kind === 'heading')
                    return <h4 key={index} className="mt-1 text-xs font-medium">{block.text}</h4>
                  if (block.kind === 'list')
                    return (
                      <ul key={index} className="list-disc pl-5">
                        {block.items.map((item, i) => <li key={i}>{item}</li>)}
                      </ul>
                    )
                  return <p key={index} className="whitespace-pre-wrap">{block.text}</p>
                })}
              </section>
            ))}
        </div>
      )}
      {card.planned && (
        <div className="flex flex-wrap gap-2">
          {!editing && (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={expanded}
              onClick={() => expand(!expanded)}
            >
              {expanded ? '계획서 접기' : '계획서 모두 보기'}
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={locked} onClick={() => setEditing(!editing)}>
            {editing ? '다 고쳤어요' : '글로 고치기'}
          </Button>
        </div>
      )}
    </>
  )
}
