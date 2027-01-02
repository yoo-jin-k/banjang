import { FileCode2, ListChecks, ScanSearch, UserCheck, GitMerge } from 'lucide-react'
import type { Detail, Run } from './api'

export const stages = [
  ['implementing', '구현', FileCode2],
  ['testing', '테스트', ListChecks],
  ['reviewing', '검토', ScanSearch],
  ['awaiting_approval', '승인 대기', UserCheck],
  ['merging', '테스트 후 병합', GitMerge],
] as const

export function stageIndex(run: Run, detail?: Detail) {
  const state = detail?.state ?? run.status
  if (state === 'succeeded' || run.status === 'succeeded') return stages.length
  const last = detail?.events.findLast(e => e.type === 'state_changed')?.payload.from
  return stages.findIndex(([key]) => key === (run.finished_at || detail?.run.finished_at ? last : state))
}

export function stagePhase(index: number, step: number, stopped: boolean) {
  if (step < index) return 'done'
  if (step !== index) return 'next'
  return stopped ? 'stopped' : 'active'
}
