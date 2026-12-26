import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { launchEngine } from '../src/main/engine'
import { fallbackDirs, loginShellPath, mergePath, resolveEnginePath } from '../src/main/path'

afterEach(() => {
  vi.unstubAllEnvs()
})

test('기존 경로 순서를 유지하고 중복과 빈 항목을 제거한다', () => {
  const base = ['b', '', 'a', 'b'].join(delimiter)
  expect(mergePath(base, ['a', 'c', ''])).toBe(['b', 'a', 'c'].join(delimiter))
})

test('PATH가 없으면 기본 폴더 순서대로 탐색한다', () => {
  expect(mergePath(undefined, fallbackDirs('/home/test'))).toBe(
    [join('/home/test', '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].join(delimiter),
  )
})

test('로그인 셸이 없으면 앱의 PATH를 사용한다', async () => {
  vi.stubEnv('SHELL', '/missing-directory/invalid-shell')
  vi.stubEnv('PATH', '/custom')
  expect(await loginShellPath()).toBeUndefined()
  expect(await resolveEnginePath()).toBe(mergePath('/custom', fallbackDirs(homedir())))
})

test('경로 탐색 중 종료하면 엔진 시작을 취소한다', async () => {
  vi.stubEnv('SHELL', '/missing-directory/invalid-shell')
  const engine = launchEngine('/missing-directory')
  await engine.stop()
  await expect(engine.connection()).rejects.toThrow('취소')
})
