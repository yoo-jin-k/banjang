import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export function engineDirectory(packaged: boolean, resources: string, override?: string): string {
  if (!packaged) return override || resolve(__dirname, '../../../engine')
  const path = override || JSON.parse(readFileSync(join(resources, 'engine.json'), 'utf8'))?.engineDir
  if (typeof path !== 'string' || !isAbsolute(path) || !statSync(path).isDirectory() ||
      !statSync(join(path, 'pyproject.toml')).isFile()) {
    throw new Error('엔진 경로를 확인해 주세요.')
  }
  return path
}
