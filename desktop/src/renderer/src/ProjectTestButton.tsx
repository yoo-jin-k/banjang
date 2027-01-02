import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Api, ProjectTests, TestCommands } from './api'
import { Button } from './components/ui/button'

type Props = { api: Api; repo: string; inline?: boolean }

export function ProjectTestButton({ api, repo, inline }: Props) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const query = useQuery({
    queryKey: ['project-tests', repo],
    queryFn: () => api.projectTests(repo),
    retry: false,
  })
  if (!open && query.error?.message.includes('Git 저장소 폴더를 골라 주세요.'))
    return inline ? null : <p className="text-muted">Git 저장소가 아닌 폴더입니다.</p>
  if (query.error && !open)
    return (
      <>
        <span role="alert" className="text-failure">{query.error.message}</span>
        <Button size="sm" variant="ghost" aria-label={repo + ' 다시 시도'}
          disabled={query.isFetching} onClick={() => void query.refetch()}>
          {query.isFetching ? '확인 중…' : '다시 시도'}
        </Button>
      </>
    )
  const data = query.data
  if (!data) return <span role="status">테스트 설정 확인 중…</span>
  const label = inline ? '테스트 설정 열기' : data.configured ? '바꾸기' : '정하기'
  return (
    <>
      {!inline && (
        <span className="min-w-0 flex-1 break-all" aria-live="polite">
          {!data.configured ? '아직 정하지 않음' : data.command || '테스트 없이 진행'}
        </span>
      )}
      <Button ref={trigger} size="sm" variant={inline ? 'ghost' : 'outline'}
        aria-label={inline ? label : repo + ' 테스트 명령 ' + label} onClick={() => setOpen(true)}>
        {label}
      </Button>
      {open && (
        <TestDialog
          api={api}
          repo={repo}
          data={data}
          close={() => {
            setOpen(false)
            trigger.current?.focus()
          }}
        />
      )}
    </>
  )
}

function TestDialog({ api, repo, data, close }: Props & { data: ProjectTests; close: () => void }) {
  const modal = useRef<HTMLDialogElement>(null)
  const cache = useQueryClient()
  const suggestion = data.configured ? null : data.suggestion
  const [command, setCommand] = useState(data.command ?? suggestion?.command ?? '')
  const [setup, setSetup] = useState(data.setup ?? suggestion?.setup ?? '')
  const save = useMutation({
    mutationFn: (values: TestCommands) => api.saveProjectTests(repo, values),
    onSuccess: async (saved) => {
      const queryKey = ['project-tests', repo]
      await cache.cancelQueries({ queryKey })
      cache.setQueryData(queryKey, saved)
      finish()
    },
  })
  useEffect(() => {
    modal.current?.showModal()
    modal.current?.querySelector('input')?.focus()
  }, [])
  function finish() {
    modal.current?.close?.()
    close()
  }
  return (
    <dialog
      ref={modal}
      aria-labelledby="project-tests-title"
      className="m-auto w-[28rem] max-w-[95vw] rounded-xl border bg-panel p-5 text-ink"
      onCancel={(event) => {
        event.preventDefault()
        if (!save.isPending) finish()
      }}
    >
      <form
        className="space-y-4 text-sm"
        onSubmit={(event) => {
          event.preventDefault()
          if (command.trim() && !save.isPending) save.mutate({ command, setup: setup || null })
        }}
      >
        <header>
          <h2 id="project-tests-title" className="font-semibold">
            테스트 명령
          </h2>
          <p className="truncate text-xs text-muted" title={repo}>
            {repo}
          </p>
        </header>
        {suggestion && <p>저장소에서 찾은 제안입니다. 저장하기 전에는 실행하지 않습니다.</p>}
        <div>
          <label htmlFor="test-command">테스트 명령</label>
          <input
            id="test-command"
            value={command}
            aria-describedby="test-help"
            className="my-1 h-8 w-full rounded-lg border bg-panel px-2"
            disabled={save.isPending}
            onChange={(event) => setCommand(event.target.value)}
          />
          <p id="test-help" className="text-xs text-muted">
            예: npm test. 명령이 오류 없이 끝나면 통과예요. 셸 연산자는 쓸 수 없어요.
          </p>
        </div>
        <div>
          <label htmlFor="test-setup">준비 명령 (선택)</label>
          <input
            id="test-setup"
            value={setup}
            aria-describedby="setup-help"
            className="my-1 h-8 w-full rounded-lg border bg-panel px-2"
            disabled={save.isPending}
            onChange={(event) => setSetup(event.target.value)}
          />
          <p id="setup-help" className="text-xs text-muted">
            테스트 전에 필요한 설치 명령이 있으면 적어 주세요.
          </p>
        </div>
        <p>테스트 없이 진행하면 자동 확인 없이 승인만으로 합쳐요.</p>
        {save.error && (
          <p role="alert" className="text-failure">
            {save.error.message}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={finish}>
            취소
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={save.isPending}
            onClick={() => save.mutate({ command: null, setup: null })}
          >
            테스트 없이 진행
          </Button>
          <Button type="submit" disabled={save.isPending || !command.trim()}>
            {save.isPending ? '저장 중…' : '저장'}
          </Button>
        </div>
      </form>
    </dialog>
  )
}
