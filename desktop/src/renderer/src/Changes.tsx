import { useTheme } from './theme'
import { useEffect, useRef, useState } from 'react'
import Editor, { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api'
import 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import { sections } from './patch'
import { readerColor } from './readerColor'

self.MonacoEnvironment = { getWorker: () => new EditorWorker() }
loader.config({ monaco })

function Comparison({ left, right }: { left: string; right: string }) {
  const theme = useTheme()
  const container = useRef<HTMLDivElement>(null)
  const initial = useRef({ left, right })
  const models = useRef<monaco.editor.IDiffEditorModel | null>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (!container.current) return
    const editor = monaco.editor.createDiffEditor(container.current, {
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
    })
    // 연결 후 내용을 넣으면 Monaco가 변경으로 처리해 비교 계산을 지연합니다.
    const original = monaco.editor.createModel(initial.current.left, 'plaintext')
    const modified = monaco.editor.createModel(initial.current.right, 'plaintext')
    models.current = { original, modified }
    editor.setModel(models.current)
    setReady(true)

    return () => {
      // 연결된 모델을 먼저 해제하면 Monaco가 오류를 보고합니다.
      models.current = null
      editor.setModel(null)
      editor.dispose()
      original.dispose()
      modified.dispose()
    }
  }, [])

  useEffect(() => {
    const original = models.current?.original
    if (original && original.getValue() !== left) original.setValue(left)
  }, [left])

  useEffect(() => {
    const modified = models.current?.modified
    if (modified && modified.getValue() !== right) modified.setValue(right)
  }, [right])

  useEffect(() => {
    monaco.editor.setTheme(theme === 'dark' ? 'vs-dark' : 'vs')
  }, [theme])

  return (
    <div className="relative" style={{ height: 'max(200px, calc(100vh - 328px))' }}>
      {!ready && <div className="absolute inset-0 flex items-center justify-center">변경 내용 준비 중…</div>}
      <div ref={container} className="h-full" />
    </div>
  )
}

export default function Changes({ diff }: { diff: string }) {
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
              className="min-w-0 flex-1 rounded-lg border bg-panel font-mono h-8 px-2"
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
          <Comparison key={index} left={current.left} right={current.right} />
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
  const name = 'reader-' + theme
  function define() {
    const background = readerColor(getComputedStyle(document.body).getPropertyValue('--color-panel'))
    monaco.editor.defineTheme(name, { base: theme === 'dark' ? 'vs-dark' : 'vs', inherit: true,
      rules: [], colors: background ? { 'editor.background': background, 'editorGutter.background': background } : {} })
  }
  return <Editor key={name} beforeMount={define} theme={name} height="100%"
    value={content} loading="파일 준비 중…" options={{
      readOnly: true, domReadOnly: true, fontSize: 12, lineHeight: 18, lineNumbers: 'on', automaticLayout: true,
      minimap: { enabled: false }, links: false, scrollBeyondLastLine: false,
    }} />
}
