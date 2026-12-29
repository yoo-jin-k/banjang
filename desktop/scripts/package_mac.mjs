import process from 'node:process'
import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { packager } from '@electron/packager'

const desktop = resolve(import.meta.dirname, '..')
const engineDir = resolve(desktop, '../engine')
const id = 'com.banjang.desktop'
const name = '반장'
const target = '/Applications/반장.app'
let stage = '인수 확인'

function run(command, args, timeout = 30000) {
  return execFileSync(command, args, {
    encoding: 'utf8', timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function checkBundle(path) {
  const plist = join(path, 'Contents/Info.plist')
  if (!lstatSync(path).isDirectory() ||
      run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', plist]) !== id)
    throw new Error()
}

function verify(path) {
  checkBundle(path)
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', path])
}

function checkTarget() {
  stage = '기존 앱 확인 (다른 앱이나 링크는 교체할 수 없습니다)'
  if (!lstatSync(target, { throwIfNoEntry: false })) return false
  checkBundle(target)
  stage = '실행 상태 확인 (반장을 종료한 뒤 다시 시도해 주세요)'
  const commands = run('/bin/ps', ['-axww', '-o', 'comm=']).normalize('NFC')
  if (commands.split('\n').some(line => line.trim().startsWith(target + '/'))) throw new Error()
  return true
}

function install(app) {
  checkTarget()
  stage = '응용 프로그램 폴더에 복사'
  const temp = mkdtempSync('/Applications/.banjang-')
  const copy = join(temp, '반장.app')
  const backup = join(temp, 'previous.app')
  try {
    run('/usr/bin/ditto', [app, copy], 90000)
    verify(copy)
    const replace = checkTarget()
    stage = '설치본 교체'
    if (replace) renameSync(target, backup)
    try {
      renameSync(copy, target)
      verify(target)
    } catch (error) {
      stage = '이전 앱 복구 (백업 위치 ' + backup + ')'
      if (!lstatSync(copy, { throwIfNoEntry: false })) renameSync(target, copy)
      if (replace) renameSync(backup, target)
      stage = '설치본 교체'
      throw error
    }
    stage = '이전 설치본 정리'
    if (replace) rmSync(backup, { recursive: true })
  } finally {
    // 복구에 실패한 경우 백업까지 삭제하지 않도록 남겨 둡니다.
    if (!lstatSync(backup, { throwIfNoEntry: false })) rmSync(temp, { recursive: true })
  }
}

async function build(dir, identity) {
  stage = '엔진과 빌드 결과 확인'
  if (!statSync(engineDir).isDirectory() || !statSync(join(engineDir, 'pyproject.toml')).isFile())
    throw new Error()
  const read = path => JSON.parse(readFileSync(join(desktop, path), 'utf8'))
  const { version, main } = read('package.json')
  const electronVersion = read('node_modules/electron/package.json').version
  const icon = 'resources/icon.icns'
  for (const file of [main, 'out/preload/index.js', 'out/renderer/index.html', icon])
    if (!statSync(join(desktop, file)).isFile()) throw new Error()
  // 설치본의 기본 사용자 데이터 경로를 개발 앱과 분리합니다.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'banjang', productName: name, version, main }))
  cpSync(join(desktop, 'out'), join(dir, 'out'), {
    recursive: true,
    filter: path => !path.endsWith('.map') && !['node_modules', 'scripts', 'tests', 'src'].includes(basename(path))
      && !lstatSync(path).isSymbolicLink(),
  })
  stage = '앱 패키징'
  const [output] = await packager({
    icon: join(desktop, icon),
    dir, out: join(desktop, 'dist'), platform: 'darwin', arch: 'arm64',
    name, appBundleId: id, electronVersion, overwrite: true, prune: false, quiet: true,
  })
  const app = join(output, name + '.app')
  writeFileSync(join(app, 'Contents/Resources/engine.json'), JSON.stringify({ engineDir }))
  stage = '서명'
  // 로컬 전용으로 강화된 런타임을 켜지 않아 추가 권한이 필요하지 않습니다.
  run('/usr/bin/codesign', ['--force', '--deep', '--timestamp=none', '--sign', identity, app], 180000)
  stage = '서명 검증'
  verify(app)
  return app
}

try {
  const { values } = parseArgs({ options: { identity: { type: 'string' }, install: { type: 'boolean' } } })
  if (values.identity !== undefined && !/^[a-f0-9]{40}$/i.test(values.identity)) throw new Error()
  if (values.install) checkTarget()
  const dir = mkdtempSync(join(tmpdir(), 'banjang-package-'))
  try {
    const app = await build(dir, values.identity ?? '-')
    if (values.install) install(app)
    globalThis.console.log(values.install ? target : app)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} catch {
  // 서명 도구 오류에는 인증서 정보와 명령 인수가 포함될 수 있습니다.
  globalThis.console.error(stage + ' 단계에서 실패했습니다.')
  process.exitCode = 1
}
