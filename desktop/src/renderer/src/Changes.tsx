import { useTheme } from './theme'
import { useState } from 'react'
import Editor, { DiffEditor, loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import { sections } from './patch'

self.MonacoEnvironment = { getWorker: () => new EditorWorker() }
loader.config({ monaco })
export default function Changes({ diff }: { diff: string }) {
  const theme = useTheme()
  const files = sections(diff)
  const [index, setIndex] = useState(0)
  const current = files[index] ?? files[0]
  if (!diff) return <p>변경된 파일이 없습니다.</p>
  return (
    <>
      {current && (
        <>
          <div className="flex items-center justify-between gap-3 mb-3">
            <select
              className="min-w-0 flex-1 rounded-full border bg-panel font-mono h-8 px-2"
              aria-label="선택할 변경 파일"
              value={index}
              onChange={(e) => setIndex(Number(e.target.value))}
            >
              {files.map((f, i) => (
                <option key={i} value={i}>
                  {f.name}
                </option>
              ))}
            </select>
            <span className="text-xs text-muted">변경 구간 (수정 전 / 수정 후)</span>
          </div>
          <DiffEditor
            key={index}
            theme={theme === 'dark' ? 'vs-dark' : 'vs'}
            height="max(200px, calc(100vh - 328px))"
            loading="변경 내용 준비 중…"
            original={current.left}
            modified={current.right}
            options={{
              fontFamily: getComputedStyle(document.body).getPropertyValue('--font-mono'),
              fontSize: 13,
              readOnly: true,
              originalEditable: false,
              automaticLayout: true,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              renderSideBySide: true,
              useInlineViewWhenSpaceIsLimited: false,
              lineNumbers: 'off',
              links: false,
            }}
          />
        </>
      )}
      <details open={!current} className="mt-3">
        <summary>보기 (원본 diff)</summary>
        <pre className="max-h-80 overflow-auto text-xs p-3 bg-baseplate rounded-xl border">{diff}</pre>
      </details>
    </>
  )
}

export function FileReader({ content }: { content: string }) {
  const theme = useTheme()
  return <Editor theme={theme === 'dark' ? 'vs-dark' : 'vs'} height="calc(100vh - 180px)"
    value={content} loading="파일 준비 중…" options={{
      readOnly: true, domReadOnly: true, lineNumbers: 'on', automaticLayout: true,
      minimap: { enabled: false }, links: false, scrollBeyondLastLine: false,
    }} />
}
