import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export function mergePath(base: string | undefined, extra: string[]): string {
  return [...new Set([...(base ?? '').split(delimiter), ...extra].filter(Boolean))].join(delimiter)
}

export function fallbackDirs(home: string): string[] {
  return [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
}

export async function loginShellPath(): Promise<string | undefined> {
  if (process.platform === 'win32') return undefined
  return new Promise((resolve) => {
    const shell = process.env.SHELL || '/bin/zsh'
    const child = execFile(shell, ['-ilc', 'printf "%s" "$PATH"'], (error, stdout) => {
      clearTimeout(timer)
      // 시작 메시지가 섞인 출력은 실행 경로로 사용하지 않습니다.
      resolve(error || !stdout.trim() || /[\r\n]/.test(stdout) ? undefined : stdout)
    })
    child.stdin?.end()
    const timer = setTimeout(() => {
      resolve(undefined)
      child.kill('SIGKILL')
    }, 3000)
  })
}

export async function resolveEnginePath(): Promise<string> {
  return mergePath((await loginShellPath()) ?? process.env.PATH, fallbackDirs(homedir()))
}
