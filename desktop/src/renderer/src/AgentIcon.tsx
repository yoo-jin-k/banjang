import { CircleUserRound } from 'lucide-react'

export function AgentIcon({ agent }: { agent: string }) {
  if (agent !== 'claude' && agent !== 'codex') {
    return <CircleUserRound size={14} aria-hidden="true" />
  }

  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {agent === 'claude' ? (
        <path d="M12 2v20 M2 12h20 M7 3.34l10 17.32 M3.34 7l17.32 10 M7 20.66L17 3.34 M3.34 17L20.66 7" />
      ) : (
        <>
          <path d="M10 2.6a4 4 0 0 1 4 0l5 2.9a4 4 0 0 1 2 3.46v6.08a4 4 0 0 1-2 3.46l-5 2.9a4 4 0 0 1-4 0l-5-2.9a4 4 0 0 1-2-3.46V8.96a4 4 0 0 1 2-3.46Z" />
          <path d="m8 9 3 3-3 3m5 0h3" />
        </>
      )}
    </svg>
  )
}
