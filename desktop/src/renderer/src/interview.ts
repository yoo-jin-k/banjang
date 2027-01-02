export type Interview = {
  understood: string
  todo: string[]
  questions: { text: string; suggestion: string }[]
  assumptions: string[]
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === 'string')
}

export function readSkills(value: unknown) {
  return strings(value) ? [...new Set(value)].slice(0, 3) : []
}

export function readInterview(value: unknown): Interview | null {
  const data = value as Interview
  return typeof data?.understood === 'string' &&
    strings(data.todo) &&
    strings(data.assumptions) &&
    Array.isArray(data.questions) &&
    data.questions.every((q) => typeof q?.text === 'string' && typeof q.suggestion === 'string')
    ? data
    : null
}

export function interviewSections(data: Interview) {
  return [
    { name: '이렇게 이해했어요', lines: [data.understood].filter(Boolean) },
    { name: '할 일', lines: data.todo },
    { name: '여쭤볼 것', lines: data.questions.map((q) => q.text + '\n추천 답: ' + q.suggestion) },
    { name: '제가 정한 것', lines: data.assumptions },
  ].filter((section) => section.lines.length)
}
