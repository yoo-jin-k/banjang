import { useMemo, useState } from 'react'
import { patchLines } from './patchLines'

export function InlinePatch({ diff }: { diff: string }) {
  const rows = useMemo(() => patchLines(diff), [diff])
  const [limit, setLimit] = useState(2000)
  const raw = rows ? [] : diff.split('\n')
  return <div className="min-h-0 overflow-auto rounded-xl bg-baseplate font-mono text-xs leading-[18px]">
    {rows ? <div className="w-max min-w-full py-2">
      {rows.slice(0, limit).map(({ number, sign, text }, index) =>
        <div key={index} data-sign={sign} className={'whitespace-pre pr-3 ' +
          (sign === '+' ? 'bg-success/15' : sign === '-' ? 'bg-failure/15' : sign ? '' : 'text-muted')}>
          <span className="inline-block w-12 text-right mr-3 text-muted">{number}</span>
          <span className="mr-2">{sign}</span>{text}
        </div>)}
    </div> : <pre className="p-3">{raw.slice(0, limit).join('\n')}</pre>}
    {(rows ?? raw).length > limit && <button className="p-2" onClick={() => setLimit(limit + 2000)}>더 보기</button>}
  </div>
}
