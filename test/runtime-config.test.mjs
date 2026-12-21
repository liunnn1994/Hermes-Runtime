import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { hermesSource, needsInstallStamp } from '../scripts/runtime/runtime-config.mjs'
import { hermesMcpCheckPython } from '../scripts/runtime/hermes-mcp.mjs'
import {
  parsePosixInstaller,
  parseWindowsInstaller,
  parsePmLock,
  readHermesToolRequirements,
  selectHermesToolChannels,
  updateMiseConfig,
} from '../scripts/sync-runtime-tools.mjs'
import {
  configWithPythonHome,
  makeBundledBaseConfigPortable,
  windowsBatchCommandArgs,
  windowsModuleLauncher,
  windowsVenvRebaseScript,
} from '../scripts/runtime/python-runtime-layout.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const validSource = {
  HERMES_VERSION: '0.20.2',
  HERMES_SOURCE_REPOSITORY: 'https://github.com/NousResearch/hermes-agent.git',
  HERMES_SOURCE_REF: 'v2026.8.16',
  HERMES_SOURCE_COMMIT: 'df4b65147d7ddd74dd449f9067aabbca5aef0ec7',
}

test('占位版本和已核实的 v1.0.7 源码使用安装标记', () => {
  const source = { version: '1.0.7', ref: 'v1.0.7', commit: '364f6582025d4c9c85690e1030924699f175b02d' }
  assert.equal(needsInstallStamp(source, '1.0.6'), true)
  assert.equal(needsInstallStamp(source, '0.0.0'), true)
  assert.equal(needsInstallStamp(source, '1.0.5'), false)
  assert.equal(needsInstallStamp({ ...source, commit: validSource.HERMES_SOURCE_COMMIT }, '1.0.6'), false)
  assert.equal(needsInstallStamp({ ...source, version: '1.0.8' }, '1.0.6'), false)
})

test('v1.0.8 仅在提交、标签和滞后的源码版本都匹配时使用安装标记', () => {
  const source = { version: '1.0.8', ref: 'v1.0.8', commit: 'a6a705983d77be85fa50121eb5f7768f4f6c321d' }
  assert.equal(needsInstallStamp(source, '1.0.6'), true)
  assert.equal(needsInstallStamp(source, '1.0.7'), false)
  assert.equal(needsInstallStamp({ ...source, ref: 'main' }, '1.0.6'), false)
  assert.equal(needsInstallStamp({ ...source, commit: validSource.HERMES_SOURCE_COMMIT }, '1.0.6'), false)
})

test('Hermes 源码配置必须完整提供', () => {
  assert.throws(() => hermesSource({}), /缺少 Runtime 源码配置/)
  assert.deepEqual(hermesSource(validSource), {
    version: validSource.HERMES_VERSION,
    repository: validSource.HERMES_SOURCE_REPOSITORY,
    ref: validSource.HERMES_SOURCE_REF,
    commit: validSource.HERMES_SOURCE_COMMIT,
  })
})

test('Hermes commit 必须是完整的 40 位哈希', () => {
  assert.throws(
    () => hermesSource({ ...validSource, HERMES_SOURCE_COMMIT: 'df4b651' }),
    /40 位完整 Git commit/,
  )
})

test('mise 固定 Runtime 工具版本并使用预编译 Python', () => {
  const config = readFileSync(resolve(ROOT, 'mise.toml'), 'utf-8')
  const lock = readFileSync(resolve(ROOT, 'mise.lock'), 'utf-8')
  const nodeVersion = config.match(/^node = "(\d+\.\d+\.\d+)"$/m)?.[1]
  const pythonVersion = config.match(
    /^python = \{ version = "(\d+\.\d+\.\d+)", patch_sysconfig = false \}$/m,
  )?.[1]
  assert.ok(nodeVersion)
  assert.ok(pythonVersion)
  assert.match(config, /^python\.compile = false$/m)
  assert.match(lock, new RegExp(`\\[\\[tools\\.node\\]\\]\\r?\\nversion = "${nodeVersion.replaceAll('.', '\\.')}"`))
  assert.match(lock, new RegExp(`\\[\\[tools\\.python\\]\\]\\r?\\nversion = "${pythonVersion.replaceAll('.', '\\.')}"`))
  for (const platform of ['windows-x64', 'macos-x64', 'macos-arm64', 'linux-x64', 'linux-arm64']) {
    assert.match(lock, new RegExp(`tools\\.node\\."platforms\\.${platform}"`))
    assert.match(lock, new RegExp(`tools\\.python\\."platforms\\.${platform}"`))
  }
  assert.equal(existsSync(resolve(ROOT, 'scripts/runtime/fetch-node.mjs')), false)
  assert.equal(existsSync(resolve(ROOT, 'scripts/runtime/fetch-python.mjs')), false)
})

test('Runtime 工具版本从 Hermes 两个平台安装脚本同步', () => {
  const posix = parsePosixInstaller('PYTHON_VERSION="3.11"\nNODE_VERSION="26"\n')
  const windows = parseWindowsInstaller('$PythonVersion = "3.11"\n$NodeVersion = "22"\n')
  assert.deepEqual(selectHermesToolChannels(posix, windows), { python: '3.11', node: '26' })
  assert.throws(
    () => selectHermesToolChannels(posix, { python: '3.12', node: '26' }),
    /Python 版本声明不一致/,
  )

  const updated = updateMiseConfig(
    '[tools]\nnode = "22.0.0"\npython = { version = "3.12.0", patch_sysconfig = false }\n',
    { node: '26.7.0', python: '3.11.16' },
  )
  assert.match(updated, /^node = "26\.7\.0"$/m)
  assert.match(updated, /^python = \{ version = "3\.11\.16", patch_sysconfig = false \}$/m)
})

test('PM 锁文件版本优先于旧安装脚本并去除 Python 构建号', async () => {
  const source = JSON.stringify({ packages: {
    node: { version: '26.7.0' }, python: { version: '3.14.7+20260901' },
  } })
  assert.deepEqual(parsePmLock(source), { node: '26.7.0', python: '3.14.7' })
  const urls = []
  const versions = await readHermesToolRequirements('NousResearch/hermes-agent', 'abc', '', async url => {
    urls.push(url)
    return new Response(source)
  })
  assert.deepEqual(versions, { node: '26.7.0', python: '3.14.7' })
  assert.deepEqual(urls, ['https://api.github.com/repos/NousResearch/hermes-agent/contents/pm/lock.json?ref=abc'])
})

test('只有缺少 PM 锁文件的旧 Release 才回退安装脚本', async () => {
  const versions = await readHermesToolRequirements('upstream', 'abc', '', async url => {
    if (url.includes('pm/lock.json')) return new Response('', { status: 404 })
    return new Response(url.includes('install.sh')
      ? 'PYTHON_VERSION="3.11"\nNODE_VERSION="26"\n'
      : '$PythonVersion = "3.11"\n$NodeVersion = "22"\n')
  })
  assert.deepEqual(versions, { node: '26', python: '3.11' })
  for (const status of [403, 500]) {
    await assert.rejects(
      readHermesToolRequirements('upstream', 'abc', '', async () => new Response('', { status })),
      new RegExp(String(status)),
    )
  }
  for (const version of [undefined, '3.14', '3.14.7rc1', '3.14.7+bad']) {
    const source = JSON.stringify({ packages: { node: { version: '26.7.0' }, python: { version } } })
    await assert.rejects(
      readHermesToolRequirements('upstream', 'abc', '', async () => new Response(source)),
      /python 版本无效/,
    )
  }
})

test('Python 虚拟环境配置可以在绝对路径和可移植路径之间切换', () => {
  assert.match(configWithPythonHome('include-system-site-packages = false\n', 'C:\\runtime\\base'), /^home = C:\\runtime\\base/m)
  assert.match(makeBundledBaseConfigPortable('home = C:\\build\\base\n', 'win32'), /^home = \.\.\/base$/m)
})

test('Windows 启动器会在启动 Hermes 前重定位虚拟环境', () => {
  const rebase = windowsVenvRebaseScript()
  const launcher = windowsModuleLauncher('hermes_cli.main')
  assert.match(rebase, /pyvenv\.cfg/)
  assert.match(rebase, /parents\[2\] \/ "base"/)
  assert.match(launcher, /base\\python\.exe.*rebase-venv\.py/)
  assert.match(launcher, /"%PY%" -m hermes_cli\.main/)
  assert.deepEqual(
    windowsBatchCommandArgs('C:\\Runtime Dir\\hermes.cmd', ['--version']),
    ['/d', '/c', 'C:\\Runtime Dir\\hermes.cmd', '--version'],
  )
})

test('发布工作流只使用本仓库的 Runtime 构建脚本', () => {
  const workflow = readFileSync(resolve(ROOT, '.github/workflows/release-runtime.yml'), 'utf-8')
  const readme = readFileSync(resolve(ROOT, 'README.md'), 'utf-8')
  assert.match(workflow, /run: npm run prepare:runtime/)
  assert.match(workflow, /run: npm run package:runtime/)
  assert.match(workflow, /uses: jdx\/mise-action@v4/)
  assert.match(workflow, /run: node scripts\/sync-runtime-tools\.mjs/)
  assert.match(workflow, /git push origin "HEAD:\$DEFAULT_BRANCH"/)
  assert.match(workflow, /ref: \$\{\{ needs\.sync_tools\.outputs\.runtime_commit \}\}/)
  assert.doesNotMatch(workflow, /actions\/setup-node/)
  assert.match(
    workflow,
    /uses: astral-sh\/setup-uv@v10\.0\.1\s+with:[\s\S]*?cache-dependency-glob: mise\.lock\s+cache-suffix: hermes-\$\{\{ needs\.plan\.outputs\.source_commit \}\}/,
  )
  assert.doesNotMatch(workflow, /^\s+repository:/m)
  assert.doesNotMatch(workflow, /\.builder\//i)
  assert.doesNotMatch(readme, /截至\s+\d{4}-\d{2}-\d{2}/)
})

test('Hermes 检出忽略跨平台不兼容的贡献者文件名', () => {
  const fetchScript = readFileSync(resolve(ROOT, 'scripts/runtime/fetch-hermes.mjs'), 'utf-8')
  const sparseInit = "run('git', ['sparse-checkout', 'init', '--no-cone'])"
  const sparseSet = "run('git', ['sparse-checkout', 'set', '/*', '!/contributors/'])"
  const checkout = "run('git', ['checkout', '-B', 'main', fetchedCommit])"

  assert.match(fetchScript, /contributors\/.*Windows.*macOS/s)
  assert.ok(fetchScript.indexOf(sparseInit) < fetchScript.indexOf(sparseSet))
  assert.ok(fetchScript.indexOf(sparseSet) < fetchScript.indexOf(checkout))
})

test('哈希锁定依赖安装不会被 Hermes 项目 override 重新解析', () => {
  const installScript = readFileSync(resolve(ROOT, 'scripts/runtime/install-hermes.mjs'), 'utf-8')

  assert.match(
    installScript,
    /run\('uv', \[\s*[\s\S]*?'--no-config',\s*'pip', 'install',\s*'--python', pyBin,\s*'--require-hashes',\s*'--no-deps',\s*'--requirement', requirementsPath,/,
  )
})

function runHermesMcpCheck(files) {
  const fixture = mkdtempSync(join(tmpdir(), 'hermes-mcp-check-'))
  try {
    for (const [name, content] of Object.entries({
      'tools/__init__.py': '',
      'mcp/__init__.py': '',
      'websockets.py': '',
      ...files,
    })) {
      if (content === null) continue
      const path = join(fixture, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
    // 不使用宿主机安装的包，确保缺少依赖的场景不会被本地环境意外修复。
    const result = spawnSync(
      process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
      ['-I', '-S', '-c', [
        'import sys',
        'sys.path.insert(0, sys.argv[1])',
        hermesMcpCheckPython(),
      ].join('\n'), fixture],
      { encoding: 'utf-8', timeout: 30_000 },
    )
    assert.ifError(result.error)
    return result
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

for (const module of ['tools/mcp_tool.py', 'tools/mcp/client.py', 'tools/mcp/connection.py']) {
  test(`MCP 校验兼容 ${module}`, () => {
    const result = runHermesMcpCheck({ [module]: '_MCP_AVAILABLE = True\n' })
    assert.equal(result.status, 0, result.stderr)
  })
}

test('新版 MCP 校验实际执行 SDK 懒加载，而不是只检查包是否存在', () => {
  const result = runHermesMcpCheck({
    'tools/mcp/connection.py': [
      '_MCP_AVAILABLE = False',
      'def _ensure_mcp_sdk():',
      '    global _MCP_AVAILABLE',
      '    _MCP_AVAILABLE = True',
      '    return True',
    ].join('\n'),
  })
  assert.equal(result.status, 0, result.stderr)
})

test('MCP SDK 懒加载失败时保留上游依赖错误', () => {
  const result = runHermesMcpCheck({
    'tools/mcp/connection.py': [
      '_MCP_AVAILABLE = True',
      '_MCP_SDK_IMPORT_ERROR = "broken SDK transport dependency"',
      'def _ensure_mcp_sdk():',
      '    return False',
    ].join('\n'),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /broken SDK transport dependency/)
})

test('MCP 模块导入失败时不能回退到其他路径而掩盖损坏的依赖', () => {
  const result = runHermesMcpCheck({
    'tools/mcp_tool.py': 'import missing_mcp_dependency\n',
    'tools/mcp/connection.py': '_MCP_AVAILABLE = True\n',
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /No module named 'missing_mcp_dependency'/)
})

test('MCP 包初始化时缺少其他依赖不能被当作候选模块不存在', () => {
  const result = runHermesMcpCheck({
    'tools/mcp/__init__.py': 'import missing_mcp_dependency\n',
    'tools/mcp/connection.py': '_MCP_AVAILABLE = True\n',
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /No module named 'missing_mcp_dependency'/)
})

for (const [name, files, error] of [
  ['客户端模块', {}, /No supported Hermes MCP client module found/],
  ['MCP SDK', {
    'mcp/__init__.py': 'import missing_mcp_sdk\n',
    'tools/mcp/connection.py': '_MCP_AVAILABLE = True\n',
  }, /No module named 'missing_mcp_sdk'/],
  ['可用的 MCP 客户端', {
    'tools/mcp/connection.py': '_MCP_AVAILABLE = False\n',
  }, /AssertionError: tools\.mcp\.connection/],
  ['websockets', {
    'tools/mcp/connection.py': '_MCP_AVAILABLE = True\n',
    'websockets.py': null,
  }, /websockets is not installed/],
]) {
  test(`MCP 校验拒绝缺少${name}的 Runtime`, () => {
    const result = runHermesMcpCheck(files)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, error)
  })
}

test('Runtime 安装器使用经过回归测试的 MCP 校验', () => {
  const installScript = readFileSync(resolve(ROOT, 'scripts/runtime/install-hermes.mjs'), 'utf-8')
  assert.match(installScript, /run\(pyBin, \['-c', hermesMcpCheckPython\(\)\]\)/)
})
