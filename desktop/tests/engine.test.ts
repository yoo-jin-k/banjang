import { expect, test } from 'vitest'
import { resolve } from 'node:path'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { chatFilePath, databasePath, launchEngine, parseReady } from '../src/main/engine'
import { createApi } from '../src/renderer/src/api'

test('첫 줄의 준비 메시지만 허용한다', () => {
  expect(parseReady('{"type":"ready","port":1234,"token":"test"}')).toEqual({
    port: 1234,
    token: 'test',
  })
  for (const value of [
    '{}',
    'bad',
    '{"type":"ready","port":0,"token":"test"}',
    '{"type":"ready","port":1,"token":""}',
  ])
    expect(() => parseReady(value)).toThrow()
})
test('잘못된 엔진 경로를 보고한다', async () => {
  const engine = launchEngine(resolve('missing-directory'))
  try {
    await expect(engine.connection()).rejects.toThrow('uv')
  } finally {
    await engine.stop()
  }
})
test('임시 DB에서 실제 엔진의 빈 목록을 조회하고 종료한다', async () => {
  const folder = await mkdtemp(resolve('node_modules/.engine-'))
  const engine = launchEngine(resolve('../engine'), resolve(folder, 'events.db'))
  try {
    const connection = await engine.connection()
    expect(await createApi(connection).list()).toEqual([])
  } finally {
    await engine.stop()
    await rm(folder, { recursive: true, force: true })
  }
}, 22000)

test('엔진 DB 위치를 기준으로 실제 대화 폴더 안의 파일만 허용한다', async () => {
  const root = await realpath(await mkdtemp(resolve('node_modules/.chat-')))
  const id = crypto.randomUUID()
  try {
    const db = databasePath(root, 'data/custom.db')
    expect(databasePath(root)).toBe(resolve(root, '.banjang/events.db'))
    expect(db).toBe(resolve(root, 'data/custom.db'))
    expect(databasePath('/other', db)).toBe(db)
    const folder = resolve(root, 'data/chats', id)
    await mkdir(resolve(folder, 'docs'), { recursive: true })
    const file = resolve(folder, 'docs/test.svg')
    await writeFile(file, '<svg/>')
    await writeFile(db, '')
    await symlink(db, resolve(folder, 'escape.svg'))
    await expect(chatFilePath(db, id, 'docs/test.svg')).resolves.toBe(file)
    for (const path of ['../../custom.db', file, 'escape.svg', 'docs', 'docs/../docs/test.svg'])
      await expect(chatFilePath(db, id, path)).rejects.toThrow()
    await expect(chatFilePath(db, 'invalid', 'docs/test.svg')).rejects.toThrow('잘못된')
    const other = crypto.randomUUID()
    await symlink(folder, resolve(root, 'data/chats', other))
    await expect(chatFilePath(db, other, 'docs/test.svg')).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
