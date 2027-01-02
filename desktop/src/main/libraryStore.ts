import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
  realpath,
  link,
} from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { filterItems, migrate, type Item } from '../libraryRules'

const limit = 5 * 1024 * 1024
const pattern = /^library-(\d{13})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/
const conflict = '다른 곳에서 지침함을 바꿨어요. 다시 불러와 주세요.'
const invalid = '지침함 파일 형식을 확인해 주세요.'
export function libraryDirectory(
  env: string | undefined,
  profile: string | undefined,
  home: string,
) {
  if (env !== undefined) {
    if (!isAbsolute(env)) throw Error('지침함 폴더는 절대 경로로 지정해 주세요.')
    return env
  }
  return profile ? join(profile, 'library') : join(home, '반장 지침함')
}
async function folder(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!(await lstat(path)).isDirectory()) throw Error('지침함 폴더를 확인해 주세요.')
  await chmod(path, 0o700)
}
function size(raw: string) {
  if (Buffer.byteLength(raw) > limit) throw Error('지침함은 5MB까지 저장할 수 있어요.')
  return raw
}
class DamagedFile extends Error {
  constructor(
    message: string,
    readonly stat: Stats,
  ) {
    super(message)
  }
}

async function read(path: string): Promise<string | null> {
  let stat
  try {
    stat = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (!stat.isFile()) throw Error('일반 파일만 읽을 수 있어요.')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (stat.size > limit) throw new DamagedFile('5MB보다 큰 파일은 읽을 수 없어요.', stat)
    const data = Buffer.allocUnsafe(stat.size + 1)
    let length = 0
    while (length < data.length) {
      const { bytesRead } = await file.read(data, length, data.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== stat.size) throw Error(conflict)
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    try {
      return decoder.decode(data.subarray(0, length))
    } catch {
      throw new DamagedFile('UTF-8 파일을 읽을 수 없어요.', stat)
    }
  } finally {
    await file.close()
  }
}
function parse(raw: string) {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}
function decode(raw: string) {
  const doc = parse(raw)
  if (doc?.version !== 1 || !Array.isArray(doc.items)) return
  const items = filterItems(doc.items)
  return { items, missing: doc.items.length - items.length }
}
function strict(raw: string | null) {
  const doc = raw === null ? undefined : decode(raw)
  if (!doc || doc.missing) throw Error(invalid)
  return doc.items
}
function encode(items: Item[]) {
  const raw = size(JSON.stringify({ version: 1, items }, null, 2) + '\n')
  strict(raw)
  return raw
}
function revision(raw: string) {
  return createHash('sha256').update(raw).digest('hex')
}

async function write(path: string, raw: string, expected?: string | null) {
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp')
  const file = await open(temp, 'wx', 0o600)
  let moved = false
  try {
    try {
      await file.writeFile(raw)
      await file.sync()
    } finally {
      await file.close()
    }
    if (expected === null) {
      await link(temp, path)
    } else {
      if (expected !== undefined && (await read(path)) !== expected) throw Error(conflict)
      await rename(temp, path)
      moved = true
    }
  } finally {
    if (!moved) await unlink(temp)
  }
}

export class LibraryStore {
  private current: string
  private backups: string
  private pending = Promise.resolve()
  private loaded?: string
  constructor(private root: string) {
    this.current = join(root, '지침함.json')
    this.backups = join(root, '백업')
  }
  private queue<T>(work: () => Promise<T>) {
    const result = this.pending.then(work)
    this.pending = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
  private async names() {
    if (!(await lstat(this.backups)).isDirectory()) throw Error('백업 폴더를 확인해 주세요.')
    return (await readdir(this.backups))
      .filter((name) => pattern.test(name))
      .sort()
      .reverse()
  }
  private async *readableBackups(names: string[]) {
    let found = false
    for (const name of names) {
      let items: Item[]
      try {
        items = await this.importFile(join(this.backups, name))
      } catch {
        continue
      }
      found = true
      yield { name, items }
    }
    if (names.length && !found) throw Error('읽을 수 있는 지침함 백업이 없어요.')
  }
  private async backup(raw: string) {
    await folder(this.backups)
    const names = await this.names()
    if (names.length) {
      const latest = await this.importFile(join(this.backups, names[0])).catch(() => null)
      if (isDeepStrictEqual(latest, strict(raw))) return
    }
    const time = Math.max(Date.now(), Number(pattern.exec(names[0])?.[1] ?? 0) + 1)
    const path = join(this.backups, 'library-' + time + '-' + randomUUID() + '.json')
    await write(path, raw, null)
    return path
  }
  private async trimBackups() {
    for (const name of (await this.names()).slice(20)) {
      const path = join(this.backups, name)
      if ((await lstat(path)).isFile()) await unlink(path)
    }
  }
  private async replace(raw: string, before: string | null) {
    const created = await this.backup(raw)
    try {
      await write(this.current, raw, before)
    } catch (error) {
      if (created) {
        try {
          await unlink(created)
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], '저장 실패 후 백업을 정리하지 못했어요.')
        }
      }
      throw error
    } finally {
      // 교체에 실패하면 새 백업을 먼저 지워 기존 기록을 유지합니다.
      await this.trimBackups().catch(() => {
        console.warn('오래된 지침함 백업을 정리하지 못했어요. 다음 저장 때 다시 시도합니다.')
      })
    }
  }
  private async readCurrent() {
    try {
      return { before: await read(this.current), damaged: false }
    } catch (error) {
      if (!(error instanceof DamagedFile)) throw error
      const now = await lstat(this.current)
      const { dev, ino, ctimeMs } = error.stat
      if (!now.isFile() || now.dev !== dev || now.ino !== ino || now.ctimeMs !== ctimeMs)
        throw Error(conflict)
      const copy = join(this.root, '읽기 전 원본-' + randomUUID() + '.json')
      await rename(this.current, copy)
      await chmod(copy, 0o600)
      return { before: null, damaged: true }
    }
  }
  private async preserve(name: string, raw: string) {
    const path = join(this.root, name + '.json')
    const before = await read(path)
    if (before === raw) return
    await write(
      before === null ? path : join(this.root, name + '-' + randomUUID() + '.json'),
      raw,
      null,
    )
  }
  private async recover(
    damaged: boolean,
    legacy: string | null | undefined,
    defaults: Item[] | null,
    defaultError: unknown,
    warnings: string[],
  ) {
    for await (const backup of this.readableBackups(await this.names())) {
      warnings.push('백업에서 지침함을 복구했어요.')
      return backup.items
    }
    if (damaged) warnings.push('정상 백업이 없어 초기 자료로 복구했어요.')
    if (legacy === undefined) throw Error('이전 저장 공간을 읽을 수 없어요.')
    if (legacy !== null) {
      if (typeof legacy !== 'string') throw Error(invalid)
      await this.preserve('옮기기 전 원본', size(legacy))
      const fallback = defaults ?? []
      const result = migrate(parse(legacy), fallback)
      if (defaultError && result.items === fallback) throw defaultError
      warnings.push(result.warning)
      return result.items
    }
    if (defaultError) throw defaultError
    return defaults ?? []
  }
  load(legacy: string | null | undefined) {
    return this.queue(async () => {
      this.loaded = undefined
      await folder(this.root)
      await folder(this.backups)
      const warnings: string[] = []
      const { before, damaged } = await this.readCurrent()
      if (damaged) warnings.push('깨진 지침함 원본을 보관했어요.')
      const doc = before === null ? undefined : decode(before)
      let defaults: Item[] | null = null
      let defaultError: unknown
      try {
        const raw = await read(join(this.root, '기본.json'))
        if (raw !== null) defaults = strict(raw)
      } catch (error) {
        defaultError = error
        warnings.push('기본 파일을 읽지 못했어요.')
      }
      if (before !== null) await chmod(this.current, 0o600)
      let raw: string
      let items: Item[]
      if (before !== null && doc && !doc.missing) {
        raw = before
        items = doc.items
      } else {
        if (before !== null) await this.preserve('읽기 전 원본-' + randomUUID(), before)
        if (doc) {
          warnings.push(doc.missing + '개를 읽지 못해 원본을 보관했어요.')
          items = doc.items
        } else {
          items = await this.recover(
            damaged || before !== null,
            legacy,
            defaults,
            defaultError,
            warnings,
          )
        }
        raw = encode(items)
        await this.replace(raw, before)
        if ((await read(this.current)) !== raw) throw Error('저장한 지침함을 확인하지 못했어요.')
      }
      this.loaded = revision(raw)
      return { items, defaults, warning: warnings.join(' '), revision: this.loaded }
    })
  }
  save(items: Item[], base: string) {
    return this.queue(async () => {
      const raw = encode(items)
      const before = await read(this.current)
      if (before === null || !this.loaded || this.loaded !== base || revision(before) !== base)
        throw Error(conflict)
      if (isDeepStrictEqual(strict(before), strict(raw))) return base
      await this.backup(before)
      await this.replace(raw, before)
      this.loaded = revision(raw)
      return this.loaded
    })
  }
  list() {
    return this.queue(async () => {
      const rows = []
      const current = strict(await read(this.current))
      for await (const { name, items } of this.readableBackups(await this.names())) {
        if (isDeepStrictEqual(current, items)) continue
        const count = (kind: string) => items.filter((x) => x.kind === kind).length
        rows.push({
          name,
          time: Number(pattern.exec(name)![1]),
          guide: count('guide'),
          template: count('template'),
          skill: count('skill'),
        })
      }
      return rows
    })
  }
  async preview(name: string) {
    if (typeof name !== 'string' || !pattern.test(name) || !(await this.names()).includes(name))
      throw Error(invalid)
    return this.importFile(join(this.backups, name))
  }
  async importFile(path: string) {
    return strict(await read(path))
  }
  async exportFile(path: string, base: string) {
    const rel = relative(await realpath(this.root), await realpath(dirname(path)))
    if (!rel.startsWith('../') && rel !== '..') throw Error('지침함 밖에 저장해 주세요.')
    const raw = await read(this.current)
    if (!raw || revision(raw) !== base) throw Error(conflict)
    await write(path, encode(strict(raw)))
  }
}
