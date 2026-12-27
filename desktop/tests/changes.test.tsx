// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import Changes from '../src/renderer/src/Changes'

type Model = { value: string; setValue: (next: string) => void }

const { events, models, attached } = vi.hoisted(() => ({
  events: [] as string[],
  models: [] as Model[],
  attached: [] as string[][],
}))

vi.mock('monaco-editor/esm/vs/editor/editor.api', () => ({
  Uri: { parse: (path: string) => path },
  editor: {
    setTheme: vi.fn(),
    getModel: () => null,
    createModel(value: string) {
      const id = models.length
      const model = {
        value,
        getValue: (): string => model.value,
        setValue: vi.fn((next: string) => { model.value = next }),
        dispose() { events.push(`model ${id}`) },
      }
      models.push(model)
      return model
    },
    createDiffEditor() {
      let current: unknown = null
      return {
        getModel: () => current,
        setModel(next: { original: Model; modified: Model } | null) {
          if (next) attached.push([next.original.value, next.modified.value])
          current = next
          events.push(next ? 'attach' : 'detach')
        },
        dispose() { events.push('editor') },
      }
    },
  },
}))

afterEach(() => {
  cleanup()
  events.length = 0
  models.length = 0
  attached.length = 0
})

const diff = ['a', 'b'].map((name) =>
  `diff --git a/${name} b/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+${name}\n`,
).join('')

test('첫 연결에 양쪽 내용을 전달하고 바뀐 쪽만 다시 설정합니다', () => {
  const view = render(<Changes diff={diff} />)
  expect(attached).toEqual([['@@ -1 +1 @@\nold', '@@ -1 +1 @@\na']])
  expect(models[0].setValue).not.toHaveBeenCalled()
  expect(models[1].setValue).not.toHaveBeenCalled()

  view.rerender(<Changes diff={diff.replace('+a\n', '+updated\n')} />)
  expect(models[0].setValue).not.toHaveBeenCalled()
  expect(models[1].setValue).toHaveBeenCalledTimes(1)
  expect(models[1].value).toBe('@@ -1 +1 @@\nupdated')
})

test('파일 전환과 종료 시 해당 편집기를 먼저 정리하고 두 모델을 한 번씩 해제합니다', async () => {
  const view = render(<Changes diff={diff} />)
  await waitFor(() => expect(events).toEqual(['attach']))
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '1' } })
  await waitFor(() => expect(models).toHaveLength(4))
  view.rerender(<Changes diff={diff.replace('+b\n', '+updated\n')} />)
  expect(models).toHaveLength(4)
  expect(models[3].value).toContain('+1 @@\nupdated')
  view.unmount()
  expect(events).toEqual([
    'attach', 'detach', 'editor', 'model 0', 'model 1',
    'attach', 'detach', 'editor', 'model 2', 'model 3',
  ])
})

test('비교 계산이 끝나기 전에 바로 닫아도 모델이 남지 않습니다', () => {
  const view = render(<Changes diff={diff} />)
  view.unmount()
  expect(events).toEqual(['attach', 'detach', 'editor', 'model 0', 'model 1'])
})
