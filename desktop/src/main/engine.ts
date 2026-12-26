import { dirname, join, resolve, sep } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { chatIdPattern, validChatPath } from '../shared'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveEnginePath } from './path'
import type { Connection } from '../shared'

export function parseReady(line: string): Connection {
  let data
  try {
    data = JSON.parse(line)
  } catch {
    throw new Error('엔진 시작 응답 형식이 잘못되었습니다.')
  }
  if (
    data?.type !== 'ready' ||
    !Number.isInteger(data.port) ||
    data.port < 1 ||
    data.port > 65535 ||
    typeof data.token !== 'string' ||
    !data.token.trim()
  )
    throw new Error('엔진 시작 응답을 확인할 수 없습니다.')
  return { port: data.port, token: data.token }
}

export function launchEngine(cwd: string, db?: string) {
  const deadline = Date.now() + 15000
  let stopped = false
  const engine = resolveEnginePath().then((path) => {
    if (stopped) throw new Error('엔진 시작이 취소되었습니다.')
    return spawnEngine(cwd, db, path, deadline)
  })
  void engine.catch(() => undefined)
  return {
    connection: async () => (await engine).connection(),
    stop: async () => {
      stopped = true
      const running = await engine.catch(() => undefined)
      await running?.stop()
    },
  }
}

function spawnEngine(cwd: string, db: string | undefined, path: string, deadline: number) {
  const args = ['run', 'banjang', 'serve', '--port', '0']
  args.push('--db', databasePath(cwd, db))
  const child = spawn('uv', args, {
    cwd,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, PATH: path, UV_NO_SYNC: '1', UV_OFFLINE: '1' },
  })
  const lines = createInterface({ input: child.stdout })
  let exited = false
  let problem: Error | undefined
  let stopping: Promise<void> | undefined
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => {
      exited = true
      resolve()
    }),
  )

  function stop() {
    return (stopping ??= (async () => {
      if (!child.pid || exited) return
      // uv와 하위 서버를 한 그룹으로 종료합니다.
      const signal = (name: NodeJS.Signals) => {
        try {
          if (process.platform === 'win32') child.kill(name)
          else process.kill(-child.pid!, name)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      signal('SIGTERM')
      await Promise.race([closed, delay(2500, undefined, { ref: false })])
      if (!exited) {
        signal('SIGKILL')
        await closed
      }
    })())
  }

  const ready = new Promise<Connection>((resolve, reject) => {
    const fail = (error: Error) => {
      problem ??= error
      clearTimeout(timeout)
      reject(problem)
      void stop()
    }
    const timeout = setTimeout(
      () => fail(new Error('엔진이 15초 안에 응답하지 않았습니다.')),
      Math.max(0, deadline - Date.now()),
    )
    child.once('error', () => fail(new Error('uv와 엔진 폴더를 확인해 주세요.')))
    child.once('exit', () => fail(new Error('엔진이 종료되었습니다. 앱을 다시 시작해 주세요.')))
    lines.once('line', (line) => {
      clearTimeout(timeout)
      try {
        resolve(parseReady(line))
      } catch (error) {
        fail(error as Error)
      }
    })
  })
  // 첫 화면이 준비되기 전에 시작 오류가 발생할 수 있습니다.
  void ready.catch(() => undefined)
  return {
    connection: async () => {
      const value = await ready
      if (problem) throw problem
      return value
    },
    stop,
  }
}

export function databasePath(cwd: string, db?: string) {
  return resolve(cwd, db || '.banjang/events.db')
}

export async function chatFilePath(db: string, id: string, path: string) {
  if (typeof id !== 'string' || !chatIdPattern.test(id) || !validChatPath(path))
    throw new Error('잘못된 대화 파일 경로입니다.')
  const chats = join(await realpath(dirname(db)), 'chats')
  const folder = join(chats, id)
  if (await realpath(chats) !== chats || await realpath(folder) !== folder)
    throw new Error('대화 폴더가 변경되었습니다.')
  const file = await realpath(join(folder, path))
  if (!file.startsWith(folder + sep) || !(await stat(file)).isFile())
    throw new Error('대화 폴더 안의 파일만 열 수 있습니다.')
  return file
}
