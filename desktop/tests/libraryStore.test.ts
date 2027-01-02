import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  mkdtemp,
  readFile,
  writeFile,
  rm,
  readdir,
  mkdir,
  rename,
  stat,
  symlink,
  open,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LibraryStore, libraryDirectory } from '../src/main/libraryStore'
import { initial } from './libraryFixture'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename), open: vi.fn(fs.open) }
})

let dir: string, file: string, backups: string, store: LibraryStore
const backupNames = async () =>
  (await readdir(backups)).filter((x) => x.startsWith('library-')).sort()
const latestBackup = async () => join(backups, (await backupNames()).at(-1)!)
const doc = (items: unknown) => JSON.stringify({ version: 1, items })
const read = async () => JSON.parse(await readFile(file, 'utf8')).items
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'library-'))
  file = join(dir, '지침함.json')
  backups = join(dir, '백업')
  store = new LibraryStore(dir)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test('전용 경로, 점검 경로, 홈 순서를 지킵니다', () => {
  expect(libraryDirectory('/override', '/test', '/home')).toBe('/override')
  expect(libraryDirectory(undefined, '/test', '/home')).toBe('/test/library')
  expect(libraryDirectory(undefined, undefined, '/home')).toBe('/home/반장 지침함')
  expect(() => libraryDirectory('relative', undefined, '/home')).toThrow()
})
test('처음에는 빈 파일을 만들고 나중에 기본값이 있어도 빈 목록을 유지합니다', async () => {
  expect((await store.load(null)).items).toEqual([])
  await writeFile(join(dir, '기본.json'), doc(initial))
  expect((await store.load(null)).items).toEqual([])
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect((await stat(dir)).mode & 0o777).toBe(0o700)
  await rm(file)
  expect((await store.load(null)).items).toEqual([])
})
test('기본 파일로 시작하고 비운 내용도 복구합니다', async () => {
  await writeFile(join(dir, '기본.json'), doc(initial))
  const state = await store.load(null)
  expect(state.items).toEqual(initial)
  await rm(file)
  expect((await store.load(null)).items).toEqual(initial)
  await store.save([], state.revision)
  await rm(file)
  expect((await store.load(JSON.stringify(initial))).items).toEqual([])
})
test('옮기기 원문을 보존하고 예전 형식은 기본값으로 시작합니다', async () => {
  await writeFile(join(dir, '기본.json'), doc(initial))
  const legacy = '  [{"kind":"guide","body":"옛 글"}]\n'
  const state = await store.load(legacy)
  expect(state.warning).toContain('예전')
  expect(await read()).toEqual(initial)
  expect(await readFile(join(dir, '옮기기 전 원본.json'), 'utf8')).toBe(legacy)
})
test('일부 잘못된 이전 항목을 알리고 정상 항목을 옮깁니다', async () => {
  const raw = JSON.stringify([initial[0], null, initial[0]])
  expect((await store.load(raw)).warning).toContain('2개')
  expect(await read()).toEqual(initial.slice(0, 1))
  expect(await readFile(join(dir, '옮기기 전 원본.json'), 'utf8')).toBe(raw)
})
test('다른 이름의 파일을 보존하고 바뀐 내용만 최근 20개 남깁니다', async () => {
  let { revision } = await store.load(null)
  await store.save([], revision)
  expect(await store.list()).toHaveLength(0)
  expect(await backupNames()).toHaveLength(1)
  await writeFile(join(backups, '개인.json'), '원본')
  for (let i = 1; i <= 23; i++) revision = await store.save(initial.slice(0, i), revision)
  const rows = await store.list()
  expect(await backupNames()).toHaveLength(20)
  expect(rows).toHaveLength(19)
  expect(await store.preview(rows[18].name)).toEqual(initial.slice(0, 4))
  expect(await readFile(join(backups, '개인.json'), 'utf8')).toBe('원본')
  const previous = await backupNames()
  vi.mocked(rename).mockRejectedValueOnce(Error('교체 실패'))
  await expect(store.save([], revision)).rejects.toThrow('교체 실패')
  expect(await backupNames()).toEqual(previous)
})
test('현재 파일과 최신 백업이 깨졌으면 그 전 백업으로 복구합니다', async () => {
  const state = await store.load(JSON.stringify(initial))
  const revision = await store.save(initial.slice(1), state.revision)
  await store.save([], revision)
  await writeFile(await latestBackup(), '{')
  await writeFile(file, '{')
  expect((await store.load(null)).warning).toContain('복구')
  expect(await read()).toEqual(initial.slice(1))
  await rm(file)
  expect((await store.load(null)).items).toEqual(initial.slice(1))
})
test('정상 백업이 없으면 원본을 보관하고 이전 값으로 복구합니다', async () => {
  await writeFile(file, '{}')
  expect((await store.load(JSON.stringify(initial))).warning).toContain('복구')
  expect(await read()).toEqual(initial)
  expect((await readdir(dir)).some((x) => x.startsWith('읽기 전 원본'))).toBe(true)
})
test('일부만 잘못되면 사본을 보존하고 개수를 알립니다', async () => {
  const raw = doc([null, ...initial, initial[1]])
  await writeFile(file, raw)
  expect((await store.load(null)).warning).toContain('2개')
  expect(await read()).toEqual(initial)
  const copy = (await readdir(dir)).find((x) => x.startsWith('읽기 전 원본'))!
  expect(await readFile(join(dir, copy), 'utf8')).toBe(raw)
})
test('읽기 실패 후에는 이전 값으로도 덮어쓰지 않습니다', async () => {
  const { revision } = await store.load(null)
  await rename(file, file + '.old')
  await mkdir(file)
  await expect(store.load(null)).rejects.toThrow()
  await rm(file, { recursive: true })
  await rename(file + '.old', file)
  await expect(store.save(initial, revision)).rejects.toThrow()
  expect(await read()).toEqual([])
})
test('백업 쓰기 실패 시 현재 내용을 유지합니다', async () => {
  const { revision } = await store.load(null)
  await rm(backups, { recursive: true })
  await writeFile(backups, '막힘')
  await expect(store.save(initial, revision)).rejects.toThrow()
  expect(await read()).toEqual([])
})
test('밖에서 바뀌거나 같은 버전으로 동시에 저장한 내용은 덮지 않습니다', async () => {
  const { revision } = await store.load(null)
  const results = await Promise.allSettled([
    store.save(initial, revision),
    store.save(initial.slice(1), revision),
  ])
  expect(results.map((x) => x.status)).toEqual(['fulfilled', 'rejected'])
  expect(await read()).toEqual(initial)
  const current = await store.load(null)
  await writeFile(file, doc([initial[0]]))
  await expect(store.save([], current.revision)).rejects.toThrow('다시')
  expect(await read()).toEqual([initial[0]])
})
test('잘못된 가져오기와 큰 저장을 거절합니다', async () => {
  const { revision } = await store.load(null)
  const source = join(dir, 'input.json')
  await writeFile(source, doc([null]))
  await expect(store.importFile(source)).rejects.toThrow()
  await expect(
    store.save([{ ...initial[0], repo: 'x'.repeat(5 * 1024 * 1024) }], revision),
  ).rejects.toThrow()
  expect(await read()).toEqual([])
})

test('현재 파일 교체가 실패하면 이전 내용과 백업을 보존하고 임시 파일을 지웁니다', async () => {
  const { revision } = await store.load(JSON.stringify(initial))
  const previous = await backupNames()
  vi.mocked(rename).mockRejectedValueOnce(Error('교체 실패'))
  await expect(store.save([], revision)).rejects.toThrow('교체 실패')
  expect(await read()).toEqual(initial)
  expect((await readdir(dir)).filter((x) => x.endsWith('.tmp'))).toEqual([])
  expect(await backupNames()).toEqual(previous)
  await rm(file)
  expect((await store.load(null)).items).toEqual(initial)
})

test('옮긴 내용과 마지막 저장분은 파일이 사라지거나 깨져도 복구합니다', async () => {
  await store.load(JSON.stringify(initial))
  await rm(file)
  const state = await store.load(null)
  expect(state.items).toEqual(initial)
  const saved = initial.slice(2)
  await store.save(saved, state.revision)
  await writeFile(file, '{')
  expect((await store.load(null)).items).toEqual(saved)
  await rm(file)
  expect((await store.load(null)).items).toEqual(saved)
  expect(await backupNames()).toHaveLength(2)
})

test('외부 편집분을 보존하고 현재와 같은 과거 백업은 모두 숨깁니다', async () => {
  await store.load(null)
  await writeFile(file, doc(initial))
  const state = await store.load(null)
  await store.save([], state.revision)
  expect(await backupNames()).toHaveLength(3)
  const rows = await store.list()
  expect(rows).toHaveLength(1)
  expect(await store.preview(rows[0].name)).toEqual(initial)
})

test.each(['잘못된 UTF-8', '5MB 초과'])('%s 원본 바이트를 보관하고 복구합니다', async (kind) => {
  await store.load(JSON.stringify(initial))
  const bytes = kind === '잘못된 UTF-8' ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(5242881, 97)
  await writeFile(file, bytes)
  expect((await store.load(null)).warning).toContain('복구')
  expect(await read()).toEqual(initial)
  const copy = (await readdir(dir)).find((x) => x.startsWith('읽기 전 원본'))!
  expect((await readFile(join(dir, copy))).equals(bytes)).toBe(true)
})

test('장치 오류나 링크는 깨진 파일로 처리하지 않습니다', async () => {
  await store.load(null)
  vi.mocked(open).mockRejectedValueOnce(Object.assign(Error('읽기 실패'), { code: 'EIO' }))
  await expect(store.load(null)).rejects.toThrow('읽기 실패')
  expect(await read()).toEqual([])
  await rename(file, file + '.old')
  await symlink(file + '.old', file)
  await expect(store.load(null)).rejects.toThrow('일반 파일')
  expect(await read()).toEqual([])
  expect((await readdir(dir)).some((x) => x.startsWith('읽기 전 원본'))).toBe(false)
})

test('읽지 못한 백업을 목록과 복구에서 건너뜁니다', async () => {
  const state = await store.load(null)
  const revision = await store.save(initial, state.revision)
  await store.save(initial.slice(1), revision)
  await writeFile(await latestBackup(), Buffer.from([0xff]))
  const rows = await store.list()
  expect(rows).toHaveLength(2)
  expect(await store.preview(rows[0].name)).toEqual(initial)
  await rm(file)
  expect((await store.load(null)).items).toEqual(initial)
})

test('백업을 모두 읽지 못하면 빈 목록으로 시작하지 않습니다', async () => {
  await store.load(null)
  await writeFile(await latestBackup(), Buffer.from([0xff]))
  await expect(store.list()).rejects.toThrow('백업')
  await rm(file)
  await expect(store.load(null)).rejects.toThrow('백업')
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('저장 창 없이 내보낸 파일을 다시 가져오면 내용이 같습니다', async () => {
  const library = new LibraryStore(join(dir, 'library'))
  const state = await library.load(null)
  const revision = await library.save(initial, state.revision)
  const path = join(dir, 'export.json')
  await library.exportFile(path, revision)
  expect(await library.importFile(path)).toEqual(initial)
})
