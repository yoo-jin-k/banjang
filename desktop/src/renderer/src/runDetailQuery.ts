import { queryOptions } from '@tanstack/react-query'
import type { Api, Detail } from './api'

export function revisionSeq(detail?: Detail) {
  return detail?.events.findLast(e => e.type === 'state_changed' &&
    e.payload.from === 'awaiting_approval' && e.payload.to === 'implementing')?.seq ?? 0
}

export function runDetailQuery(api: Api, id: string, enabled = true) {
  return queryOptions<Detail>({
    queryKey: ['detail', id],
    refetchInterval: query => {
      const detail = query.state.data
      if (!detail) return false
      return detail.run.stopped || ['implementing', 'testing', 'reviewing'].includes(detail.state) ? 1500 : false
    },
    queryFn: () => api.detail(id),
    // 종료된 실행은 재연결이나 다른 실행의 승인으로 캐시가 무효화되어도 다시 읽지 않습니다.
    enabled: query => enabled && !query.state.data?.run.finished_at,
  })
}

export function approvalDiffQuery(api: Api, id: string, detail?: Detail) {
  return queryOptions({
    queryKey: ['diff', id, revisionSeq(detail)],
    queryFn: () => api.diff(id),
    enabled: detail?.state === 'awaiting_approval',
  })
}
