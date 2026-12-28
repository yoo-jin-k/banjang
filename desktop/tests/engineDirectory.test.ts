import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { engineDirectory } from '../src/main/engineDirectory'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'banjang-engine-'))
  writeFileSync(join(root, 'pyproject.toml'), '')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('설치한 앱은 기록된 절대 경로를 읽습니다', () => {
  writeFileSync(join(root, 'engine.json'), JSON.stringify({ engineDir: root }))
  expect(engineDirectory(true, root)).toBe(root)
})
it('설정 파일이 없으면 실패합니다', () => {
  expect(() => engineDirectory(true, root)).toThrow()
})
it.each(['{', 'null', '{}', '{"engineDir":7}', '{"engineDir":"."}'])('잘못된 설정 %s', data => {
  writeFileSync(join(root, 'engine.json'), data)
  expect(() => engineDirectory(true, root)).toThrow()
})
it('없는 폴더를 거부합니다', () => {
  writeFileSync(join(root, 'engine.json'), JSON.stringify({ engineDir: join(root, 'missing') }))
  expect(() => engineDirectory(true, root)).toThrow()
})
it('환경 변수가 있으면 설정 파일을 읽지 않습니다', () => {
  expect(engineDirectory(true, root, root)).toBe(root)
})
it('개발 실행 경로를 유지합니다', () => {
  expect(engineDirectory(false, root)).toBe(resolve(__dirname, '../../engine'))
  expect(engineDirectory(false, root, '../custom')).toBe('../custom')
})
