import { useRef, useState } from 'react'
import { Button } from './components/ui/button'
import { workerSkills, useLibrary } from './library'
import { useNames } from './names'

export function SkillPicker({
  repo,
  selected = [],
  change,
  manage,
  direct,
  locked,
}: {
  repo: string
  selected?: string[]
  change: (skills: string[]) => void
  manage: () => void
  direct?: boolean
  locked?: boolean
}) {
  const options = workerSkills(
    repo,
    useLibrary((s) => s.items),
  )
  const names = useNames()
  const available = selected.filter((name) => options.some((x) => x.name === name))
  const first = options.findIndex((x) => available.length < 3 || available.includes(x.name))
  const missing = selected.filter((name) => !available.includes(name))
  const [open, toggle] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  function close() {
    toggle(false)
    trigger.current?.focus()
  }
  return (
    <div
      className="min-w-0 flex flex-wrap gap-2 items-center text-sm break-all"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.stopPropagation()
          close()
        }
      }}
    >
      <Button
        size="sm"
        variant="ghost"
        ref={trigger}
        disabled={locked}
        aria-expanded={open}
        onClick={() => toggle(!open)}
      >
        {direct ? '스킬' : '스킬 바꾸기'}
      </Button>
      {!!available.length && <span>{available.join(', ')}</span>}
      {!!missing.length && (
        <span role="status" className="text-waiting">
          보낼 수 없는 스킬은 제외해요: {missing.join(', ')}
        </span>
      )}
      {open && (
        <fieldset className="basis-full min-w-0 rounded-lg border bg-panel p-3 space-y-2 max-h-[32vh] overflow-auto">
          <legend>
            {names.worker}용 스킬 {available.length}/3
          </legend>
          {!options.length && <p>켜진 스킬이 없어요. 지침함에서 켜 주세요.</p>}
          {options.map(({ name, when }, i) => {
            const checked = available.includes(name)
            return (
              <label key={name} className="block">
                <input
                  type="checkbox"
                  aria-label={name}
                  autoFocus={i === first}
                  checked={checked}
                  disabled={locked || (!checked && available.length >= 3)}
                  onChange={() =>
                    change(checked ? available.filter((n) => n !== name) : [...available, name])
                  }
                />{' '}
                {name}
                <span className="block ml-5 text-muted text-xs">{when}</span>
              </label>
            )
          })}
          <Button
            size="sm"
            variant="ghost"
            autoFocus={!options.length}
            onClick={() => {
              close()
              manage()
            }}
          >
            지침함에서 스킬 관리하기
          </Button>
          <Button size="sm" onClick={close}>
            닫기
          </Button>
        </fieldset>
      )}
    </div>
  )
}
