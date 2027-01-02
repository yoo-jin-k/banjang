import { Button } from './components/ui/button'
import { interviewSections, type Interview } from './interview'

export function InterviewCard({
  data,
  insert,
}: {
  data: Interview
  insert: (text: string) => void
}) {
  return (
    <div className="card space-y-3 p-4 text-sm break-words">
      {interviewSections(data).map(({ name, lines }) => (
        <section key={name}>
          <h3 className="font-semibold">{name}</h3>
          {lines.map((line, i) => (
            <p key={i} className="mt-1 whitespace-pre-wrap">
              {line}
            </p>
          ))}
        </section>
      ))}
      {!!data.questions.length && (
        <Button
          size="sm"
          onClick={() =>
            insert(data.questions.map((q) => q.text + '\n' + q.suggestion).join('\n\n'))
          }
        >
          추천 답 넣기
        </Button>
      )}
    </div>
  )
}
