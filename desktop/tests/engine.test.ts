import { expect, test } from 'vitest'
import { resolve } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { launchEngine, parseReady } from '../src/main/engine'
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
