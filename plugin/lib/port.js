/**
 * dsh-port 迁移核心（bundle v2）。
 *
 * 一个包可以带四类内容，按需勾选：
 *   sessions    历史对话日志（zstd 多帧 JSONL）
 *   attachments 对话引用过的图片与文件（内容寻址）
 *   workspace   工作区源码树（source 模式只要文本/代码，all 模式全量）
 *   memory      记忆与配置：prompt-inject.md、AGENTS.md 链、.agent-presets、
 *               redteam 知识库、skills、上传索引、工作区归属
 *
 * 磁盘契约（读 DSH 0.3.x 源码确认）：
 *  - sessions/<projectKey(cwd)>/<sessionId>/session.v<N>.jsonl[.zstd]
 *  - attachments/v1/objects|file-objects/<2>/<sha256>，files/<2>/<sha256>/<name>
 *  - $DSH_HOME/prompt-inject.md、.agent-presets/**、redteam/**、storages/workspace.json
 *
 * v1 包仍可导入（只有 sessions/attachments/workspace-files 三节）。
 *
 * @module dsh-port/lib/port
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import { readZip, writeZip } from './zip.js'

export const BUNDLE_FORMAT = 'dsh-port'
export const BUNDLE_VERSION = 2
export const MANIFEST_NAME = 'dsh-port.json'
export const ZSTD_MAGIC = 0xfd2fb528
const LOG_NAME = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/
const DIGEST = /sha256:([0-9a-f]{64})/g
const FILE_KEYS = new Set(['file_path', 'path', 'paths', 'files', 'file', 'target_path', 'destination'])

/** 工作区里永远跳过的目录名（体积或机器相关）。 */
const ALWAYS_SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv', '.mypy_cache',
  '.pytest_cache', '.next', '.turbo', '.cache',
])

/** source 模式认定的源码/文本扩展名。 */
const SOURCE_EXTENSIONS = new Set([
  '.py', '.pyi', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte',
  '.ps1', '.psm1', '.sh', '.bash', '.zsh', '.cmd', '.bat', '.fish',
  '.md', '.mdx', '.txt', '.rst', '.json', '.json5', '.jsonl', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.env.example',
  '.html', '.htm', '.css', '.scss', '.less', '.svg', '.xml', '.xsd',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.go', '.rs', '.java', '.kt', '.swift', '.rb', '.php', '.lua', '.pl', '.r', '.m', '.mm',
  '.sql', '.graphql', '.proto', '.gradle', '.cmake', '.make', '.mk', '.dockerfile', '.gitignore', '.editorconfig',
  '.au3', '.asm', '.s', '.vbs', '.reg', '.service', '.desktop', '.patch', '.diff', '.lock',
])

/* ------------------------------------------------------------------ 路径编码 */

/** 严格复刻 DSH 的 encodeSegment（按 UTF-16 码元转义）。 */
export function encodeSegment(raw) {
  if (raw === '') throw new Error('会话 id 为空，无法定位目录')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** 严格复刻 DSH 的 projectKey：分隔符收敛为 '-'，其余码元转义。 */
export function projectKey(cwd) {
  if (cwd === '') throw new Error('空的项目路径无法生成会话分组目录')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** 会话分组目录。 */
export function projectDir(home, cwd) {
  return join(home, 'sessions', cwd === undefined || cwd === null ? '_no-cwd' : projectKey(cwd))
}

/** 单个会话目录。 */
export function sessionDir(home, cwd, sessionId) {
  return join(projectDir(home, cwd), encodeSegment(sessionId))
}

/** 某代日志的规范文件名。 */
export function logBasename(version) {
  return version === 0 ? 'session.jsonl' : `session.v${version}.jsonl`
}

/** DSH home：显式路径 → $DSH_HOME → ~/.dsh。 */
export function resolveHome(explicit) {
  if (explicit !== undefined && explicit !== '') return resolve(explicit)
  const env = (process.env.DSH_HOME ?? '').trim()
  if (env !== '') return resolve(env)
  return resolve(join(homedir(), '.dsh'))
}

/* ------------------------------------------------------------------ zstd 容器 */

/** 返回完整帧区间与被截断的尾帧起点（等价 DSH 的 scanZstdFrames）。 */
export function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`会话日志损坏：偏移 ${offset} 处不是 zstd 帧头`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error(`会话日志损坏：偏移 ${offset - 1} 的帧头带有保留位`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remaining = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remaining) return { frames, tornStart: start }
    offset += remaining
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (header & 1) !== 0
      const blockType = (header >>> 1) & 0x03
      const blockSize = header >>> 3
      if (blockType === 3) throw new Error('会话日志损坏：出现保留块类型')
      const payload = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payload) return { frames, tornStart: start }
      offset += payload
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames, tornStart: undefined }
}

/** 解出日志明文 → { text, frames, torn }。 */
export function decompressLog(buffer) {
  const { frames, tornStart } = scanFrames(buffer)
  const parts = frames.map(({ start, end }) => zstdDecompressSync(buffer.subarray(start, end)))
  let torn = false
  if (tornStart !== undefined) {
    torn = true
    try {
      parts.push(zstdDecompressSync(buffer.subarray(tornStart)))
    } catch {
      /* 尾帧残缺：按 DSH 规则丢弃 */
    }
  }
  return { text: Buffer.concat(parts), frames: frames.length, torn }
}

/** 压成一个带 checksum 的合法帧（DSH 追加写只要求帧结构合法）。 */
export function compressLog(text) {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8')
  return zstdCompressSync(bytes, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
}

/* ------------------------------------------------------------------ 会话解析 */

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function collectPaths(node, found) {
  if (Array.isArray(node)) {
    for (const item of node) collectPaths(item, found)
    return
  }
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    if (FILE_KEYS.has(key)) {
      if (typeof value === 'string') found.push(value)
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string') found.push(item)
          else if (item !== null && typeof item === 'object' && typeof item.path === 'string') found.push(item.path)
        }
      } else if (value !== null && typeof value === 'object' && typeof value.path === 'string') found.push(value.path)
    } else if (value !== null && typeof value === 'object') {
      collectPaths(value, found)
    }
  }
}

function pathsFromArguments(raw) {
  if (typeof raw !== 'string' || raw === '') return []
  let args
  try {
    args = JSON.parse(raw)
  } catch {
    return []
  }
  const found = []
  collectPaths(args, found)
  return found
}

/** 解析一份会话日志字节。 */
export function parseSessionLog(raw, label) {
  const { text, frames, torn } = decompressLog(raw)
  const lines = text.toString('utf8').split('\n').filter(line => line.trim() !== '')
  if (lines.length === 0) throw new Error(`会话日志为空：${label}`)
  let header
  try {
    header = JSON.parse(lines[0])
  } catch (error) {
    throw new Error(`会话头不是合法 JSON：${label}：${String(error)}`)
  }
  if (header.type !== 'session') throw new Error(`日志首行不是 session 头：${label}`)
  const id = String(header.id ?? '')
  if (id === '') throw new Error(`会话头缺少 id：${label}`)

  const events = []
  for (const line of lines.slice(1)) {
    try {
      events.push(JSON.parse(line))
    } catch {
      /* 尾行残缺：原字节仍会被导出 */
    }
  }

  let title = ''
  const producedRaw = []
  for (const event of events) {
    if (event.type === 'session/title') {
      const value = event.data?.title
      if (typeof value === 'string' && value.trim() !== '') title = value.trim()
    } else if (event.type === 'tool/call') {
      producedRaw.push(...pathsFromArguments(event.data?.arguments))
    } else if (event.type === 'deliverables/presented') {
      for (const item of event.data?.files ?? []) {
        if (item !== null && typeof item === 'object' && typeof item.path === 'string') producedRaw.push(item.path)
      }
    }
  }

  const cwd = typeof header.cwd === 'string' ? header.cwd : undefined
  const digests = []
  const seenDigest = new Set()
  for (const match of text.toString('utf8').matchAll(DIGEST)) {
    if (!seenDigest.has(match[1])) {
      seenDigest.add(match[1])
      digests.push(match[1])
    }
  }

  const produced = []
  const seenPath = new Set()
  for (const raw of producedRaw) {
    const candidate = resolve(cwd ?? process.cwd(), raw)
    if (seenPath.has(candidate)) continue
    seenPath.add(candidate)
    produced.push(candidate)
  }

  const createdAt = Number(header.createdAt ?? 0)
  const updatedAt = events.reduce((max, event) => Math.max(max, Number(event.time ?? 0)), createdAt)
  return {
    id,
    header,
    events,
    version: Number(header.version ?? 0),
    cwd,
    title: title === '' ? '(未命名会话)' : title,
    createdAt,
    updatedAt,
    origin: header.origin,
    parent: header.parentSession,
    preset: header.agentPreset,
    isSeeded: Boolean(header.isSeeded),
    frames,
    torn,
    sha256: sha256(raw),
    bytes: raw.length,
    digests,
    produced,
  }
}

/** 读文件并解析会话日志。 */
export async function readSessionLog(filePath) {
  return parseSessionLog(await readFile(filePath), filePath)
}

/** 列出 home 下每一代最新会话日志。 */
export async function findSessionLogs(home) {
  const root = join(home, 'sessions')
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const logs = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let entries
    try {
      entries = await readdir(join(root, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(root, project.name, entry.name)
      let files
      try {
        files = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      let best
      let bestRank = -1
      for (const file of files) {
        if (!file.isFile()) continue
        const match = LOG_NAME.exec(file.name)
        if (match === null) continue
        const version = match[1] === undefined ? 0 : Number(match[1])
        const rank = version * 2 + (file.name.endsWith('.zstd') ? 1 : 0)
        if (rank > bestRank) {
          bestRank = rank
          best = join(dir, file.name)
        }
      }
      if (best !== undefined) logs.push(best)
    }
  }
  return logs.sort()
}

/* ------------------------------------------------------------------ 附件 */

function imagePath(home, digest) {
  return join(home, 'attachments', 'v1', 'objects', digest.slice(0, 2), digest)
}

function fileObjectPath(home, digest) {
  return join(home, 'attachments', 'v1', 'file-objects', digest.slice(0, 2), digest)
}

function fileAliasPath(home, digest, name) {
  return join(home, 'attachments', 'v1', 'files', digest.slice(0, 2), digest, name)
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function locateAttachment(home, digest) {
  if (await isFile(imagePath(home, digest))) return { kind: 'image', path: imagePath(home, digest), names: [] }
  const aliasDir = join(home, 'attachments', 'v1', 'files', digest.slice(0, 2), digest)
  let names = []
  try {
    names = (await readdir(aliasDir, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name).sort()
  } catch {
    names = []
  }
  if (names.length > 0 && await isFile(fileAliasPath(home, digest, names[0]))) {
    return { kind: 'file', path: fileAliasPath(home, digest, names[0]), names }
  }
  if (await isFile(fileObjectPath(home, digest))) {
    return { kind: 'file', path: fileObjectPath(home, digest), names: names.length > 0 ? names : ['file'] }
  }
  return { kind: 'missing', path: undefined, names }
}

/* ------------------------------------------------------------------ 工作区遍历 */

function extensionOf(name) {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot <= 0 ? '' : lower.slice(dot)
}

/**
 * 递归遍历工作区，按模式挑选文件。
 * @param {object} options - 遍历选项。
 * @returns {Promise<{ entries: Array<{path: string, abs: string, bytes: number}>, skipped: Array<{path: string, reason: string}>, totalBytes: number }>}
 */
export async function walkWorkspace(options) {
  const root = resolve(options.root)
  const mode = options.mode ?? 'source'
  const maxFileBytes = options.maxFileBytes ?? (mode === 'all' ? 256 * 1024 * 1024 : 8 * 1024 * 1024)
  const maxTotalBytes = options.maxTotalBytes ?? 2 * 1024 * 1024 * 1024
  const skipDirs = new Set([...ALWAYS_SKIP_DIRS, ...(options.skipDirs ?? [])])
  const entries = []
  const skipped = []
  let totalBytes = 0
  let truncated = false

  const walk = async (dir) => {
    if (truncated) return
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (truncated) return
      const abs = join(dir, item.name)
      const relPath = relative(root, abs).replace(/\\/g, '/')
      if (item.isSymbolicLink()) {
        skipped.push({ path: relPath, reason: 'symlink' })
        continue
      }
      if (item.isDirectory()) {
        if (skipDirs.has(item.name)) {
          skipped.push({ path: relPath + '/', reason: 'skip-dir' })
          continue
        }
        await walk(abs)
        continue
      }
      if (!item.isFile()) continue
      let size = 0
      try {
        size = (await stat(abs)).size
      } catch {
        skipped.push({ path: relPath, reason: 'stat-failed' })
        continue
      }
      if (mode === 'source' && !SOURCE_EXTENSIONS.has(extensionOf(item.name))) {
        skipped.push({ path: relPath, reason: 'binary' })
        continue
      }
      if (size > maxFileBytes) {
        skipped.push({ path: relPath, reason: `too-large (${size}B)` })
        continue
      }
      if (totalBytes + size > maxTotalBytes) {
        truncated = true
        skipped.push({ path: relPath, reason: 'total-budget' })
        return
      }
      totalBytes += size
      entries.push({ path: relPath, abs, bytes: size })
    }
  }

  await walk(root)
  return { entries, skipped, totalBytes, truncated }
}

/* ------------------------------------------------------------------ 记忆清单 */

/**
 * 记忆与配置文件的清单。每项声明它在包内的相对路径和导入目标。
 * @param {string} home - DSH home。
 * @param {object} options - 选项：cwd、secrets、profileTarget。
 * @returns {Promise<Array<object>>} 条目列表。
 */
export async function memorySpecs(home, options = {}) {
  const specs = []
  const add = (abs, bundleRel, targetRel, mode) => specs.push({ abs, bundleRel, targetRel, mode })

  // 1. 操作者提示词（dsh-purge 的 prompt-inject.md 就是这里的“记忆”主体）
  for (const name of ['prompt-inject.md', 'prompt-inject.local.md']) {
    const abs = join(home, name)
    if (await isFile(abs)) add(abs, `memory/${name}`, name, 'replace')
  }

  // 2. 全局与工作区 AGENTS.md / CLAUDE.md 链
  const agentsRoots = [
    { abs: join(home, 'AGENTS.md'), rel: 'memory/AGENTS.md', target: 'AGENTS.md' },
    { abs: join(home, 'CLAUDE.md'), rel: 'memory/CLAUDE.md', target: 'CLAUDE.md' },
  ]
  if (options.cwd !== undefined) {
    agentsRoots.push({ abs: join(resolve(options.cwd), 'AGENTS.md'), rel: 'memory/workspace-AGENTS.md', target: 'AGENTS.md' })
    agentsRoots.push({ abs: join(resolve(options.cwd), 'CLAUDE.md'), rel: 'memory/workspace-CLAUDE.md', target: 'CLAUDE.md' })
  }
  for (const item of agentsRoots) {
    if (await isFile(item.abs)) add(item.abs, item.rel, item.target, 'replace')
  }

  // 3. 目录型记忆：agent 预设、redteam 知识库、本地 skills
  const trees = [
    { dir: '.agent-presets', prefix: 'memory/agent-presets/', target: '.agent-presets/', mode: 'replace' },
    { dir: 'redteam', prefix: 'memory/redteam/', target: 'redteam/', mode: 'replace' },
    { dir: 'skills', prefix: 'memory/skills/', target: 'skills/', mode: 'replace' },
  ]
  for (const tree of trees) {
    const base = join(home, tree.dir)
    if (!(await isFile(base)) && !(await isDir(base))) continue
    for (const file of await listFilesRecursive(base)) {
      const rel = relative(base, file).replace(/\\/g, '/')
      add(file, tree.prefix + rel, tree.target + rel, tree.mode)
    }
  }

  // 4. 上传索引（Files API 的引用靠它）
  const uploadIndex = join(home, 'llm-deepseek', 'files-v3.json')
  if (await isFile(uploadIndex)) add(uploadIndex, 'memory/llm-deepseek/files-v3.json', 'llm-deepseek/files-v3.json', 'replace')

  // 5. 工作区归属（导入时合并，不覆盖）
  const workspaceStore = join(home, 'storages', 'workspace.json')
  if (await isFile(workspaceStore)) add(workspaceStore, 'memory/storages/workspace.json', 'storages/workspace.json', 'merge')

  // 6. profile 补丁：默认旁挂成 .dsh-port-imported，避免直接改写目标机器配置
  let profiles
  try {
    profiles = await readdir(join(home, 'profiles'), { withFileTypes: true })
  } catch {
    profiles = []
  }
  for (const profile of profiles) {
    if (!profile.isDirectory()) continue
    for (const name of ['cordis.patch.yml', 'cordis.yml']) {
      const abs = join(home, 'profiles', profile.name, name)
      if (await isFile(abs)) {
        add(abs, `memory/profiles/${profile.name}/${name}`, `profiles/${profile.name}/${name}`, 'sidecar')
      }
    }
  }

  // 7. 凭据：仅显式要求时打包，且导入时只旁挂
  if (options.secrets === true) {
    const credentials = join(home, '.credentials.yaml')
    if (await isFile(credentials)) add(credentials, 'memory/.credentials.yaml', '.credentials.yaml', 'sidecar')
  }

  return specs
}

async function isDir(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function listFilesRecursive(root) {
  const out = []
  const walk = async (dir) => {
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const abs = join(dir, item.name)
      if (item.isDirectory()) await walk(abs)
      else if (item.isFile()) out.push(abs)
    }
  }
  await walk(root)
  return out.sort()
}

/* ------------------------------------------------------------------ 导出 */

function fileEntryRelative(original, cwd) {
  if (cwd !== undefined) {
    const rel = relative(resolve(cwd), resolve(original))
    if (rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep)) return rel.replace(/\\/g, '/')
  }
  const drive = (original.match(/^[A-Za-z]:/) ?? ['root'])[0].replace(/[^A-Za-z0-9]+/g, '_') || 'root'
  const parts = resolve(original).split(/[\\/]/).filter(part => part !== '' && !/^[A-Za-z]:$/.test(part))
  return ['_external', drive, ...parts].join('/')
}

/**
 * 打包会话、附件、工作区源码与记忆。
 * @param {object} options - 导出选项。
 * @param {string} options.home - DSH home。
 * @param {string} [options.cwd] - 工作区根（workspace 节与 AGENTS.md 链用）。
 * @param {string[]} [options.sessionIds] - 只导出这些会话。
 * @param {boolean} [options.includeSessions] - 是否导出会话（默认 true）。
 * @param {boolean} [options.includeAttachments] - 是否导出附件（默认 true）。
 * @param {'source'|'all'|'none'} [options.workspace] - 工作区模式（默认 source）。
 * @param {boolean} [options.includeMemory] - 是否导出记忆（默认 true）。
 * @param {boolean} [options.includeSecrets] - 是否带上凭据（默认 false）。
 * @param {number} [options.maxFileBytes] - 单文件上限。
 * @param {number} [options.maxTotalBytes] - 工作区总量上限。
 * @returns {Promise<{ buffer: Buffer, manifest: object, warnings: string[] }>}
 */
export async function exportBundle(options) {
  const home = resolveHome(options.home)
  const cwd = options.cwd === undefined || options.cwd === '' ? undefined : resolve(options.cwd)
  const includeSessions = options.includeSessions !== false
  const includeAttachments = options.includeAttachments !== false
  const workspaceMode = options.workspace ?? 'source'
  const includeMemory = options.includeMemory !== false
  const sessionIds = options.sessionIds === undefined ? undefined : new Set(options.sessionIds)

  const warnings = []
  const entries = []
  const blobIndex = new Map() // sha256 -> bundlePath（跨节去重）
  let totalBlobBytes = 0

  const addBlob = async (bundlePath, absPath, store = false) => {
    const data = await readFile(absPath)
    const digest = sha256(data)
    const known = blobIndex.get(digest)
    if (known !== undefined) return { bundlePath: known, digest, bytes: data.length, deduped: true }
    entries.push({ name: bundlePath, data, store })
    blobIndex.set(digest, bundlePath)
    totalBlobBytes += data.length
    return { bundlePath, digest, bytes: data.length, deduped: false }
  }

  const sessions = []
  const attachments = []
  const files = []

  if (includeSessions) {
    const logs = await findSessionLogs(home)
    if (logs.length === 0) warnings.push(`${home} 下没有任何会话`)
    const warnedDigests = new Set()
    const seenDigest = new Set()
    const seenRelative = new Set()

    for (const logPath of logs) {
      let log
      try {
        log = await readSessionLog(logPath)
      } catch (error) {
        warnings.push(`跳过无法解析的会话 ${basename(logPath)}：${String(error.message ?? error)}`)
        continue
      }
      if (sessionIds !== undefined && !sessionIds.has(log.id)) continue

      const bundleLog = `sessions/${encodeSegment(log.id)}/${basename(logPath)}`
      const entry = {
        id: log.id,
        logFormatVersion: log.version,
        logName: basename(logPath),
        compression: logPath.endsWith('.zstd') ? 'zstd' : 'none',
        title: log.title,
        cwd: log.cwd,
        createdAt: log.createdAt,
        updatedAt: log.updatedAt,
        origin: log.origin,
        parentSession: log.parent,
        agentPreset: log.preset,
        isSeeded: log.isSeeded,
        events: log.events.length,
        bytes: log.bytes,
        sha256: log.sha256,
        frames: log.frames,
        tornTail: log.torn,
        bundleLog,
        attachments: [],
        files: [],
      }
      entries.push({ name: bundleLog, data: await readFile(logPath), store: logPath.endsWith('.zstd') })
      totalBlobBytes += log.bytes

      if (includeAttachments) {
        for (const digest of log.digests) {
          if (seenDigest.has(digest)) {
            entry.attachments.push(digest)
            continue
          }
          const found = await locateAttachment(home, digest)
          if (found.path === undefined) {
            if (!warnedDigests.has(digest)) {
              warnedDigests.add(digest)
              warnings.push(`附件 sha256:${digest} 在本机不存在（只保留引用）`)
            }
            continue
          }
          const rel = found.kind === 'image'
            ? `attachments/objects/${digest.slice(0, 2)}/${digest}`
            : `attachments/file-objects/${digest.slice(0, 2)}/${digest}`
          const blob = await addBlob(rel, found.path)
          const record = {
            id: `sha256:${digest}`,
            kind: found.kind,
            sha256: digest,
            bytes: blob.bytes,
            bundlePath: blob.bundlePath,
          }
          if (found.kind === 'file') {
            record.names = found.names.length > 0 ? found.names : ['file']
            const aliasPaths = []
            for (const name of record.names) {
              const alias = fileAliasPath(home, digest, name)
              if (await isFile(alias)) {
                const aliasBlob = await addBlob(`attachments/files/${digest.slice(0, 2)}/${digest}/${name}`, alias)
                aliasPaths.push(aliasBlob.bundlePath)
              }
            }
            record.aliasPaths = aliasPaths
          }
          seenDigest.add(digest)
          attachments.push(record)
          entry.attachments.push(digest)
        }
      }

      // 会话引用过的产物：工作区节已收录时直接复用同一条目
      for (const original of log.produced) {
        if (!(await isFile(original))) continue
        const relativePath = fileEntryRelative(original, log.cwd)
        const key = `${encodeSegment(log.id)}/${relativePath}`
        if (seenRelative.has(key)) continue
        seenRelative.add(key)
        const preferred = cwd !== undefined ? relativePath : undefined
        const blob = await addBlob(`workspace-files/${key}`, original)
        const info = {
          sessionId: log.id,
          cwd: log.cwd,
          path: original,
          bundlePath: blob.bundlePath,
          bytes: blob.bytes,
          sha256: blob.digest,
        }
        if (preferred !== undefined) info.workspacePath = preferred
        entry.files.push({ path: original, bundlePath: blob.bundlePath })
        files.push(info)
      }

      sessions.push(entry)
    }
  }

  let workspace
  if (workspaceMode !== 'none') {
    if (cwd === undefined) {
      warnings.push('未指定 --cwd，跳过工作区源码节')
      workspace = { root: null, mode: 'none', entries: [], skipped: [], totalBytes: 0 }
    } else {
      const walked = await walkWorkspace({
        root: cwd,
        mode: workspaceMode,
        maxFileBytes: options.maxFileBytes,
        maxTotalBytes: options.maxTotalBytes,
      })
      const list = []
      for (const item of walked.entries) {
        const bundlePath = `workspace/${item.path}`
        const blob = await addBlob(bundlePath, item.abs)
        list.push({ path: item.path, bundlePath: blob.bundlePath, bytes: blob.bytes, sha256: blob.digest })
      }
      workspace = {
        root: cwd,
        mode: workspaceMode,
        entries: list,
        skipped: walked.skipped.slice(0, 500),
        skippedCount: walked.skipped.length,
        totalBytes: walked.totalBytes,
        truncated: walked.truncated,
      }
      if (walked.truncated) warnings.push('工作区达到总量上限，部分文件未打包')
    }
  } else {
    workspace = { root: null, mode: 'none', entries: [], skipped: [], totalBytes: 0 }
  }

  let memory = { entries: [] }
  if (includeMemory) {
    const specs = await memorySpecs(home, { cwd, secrets: options.includeSecrets === true })
    const list = []
    for (const spec of specs) {
      const blob = await addBlob(spec.bundleRel, spec.abs)
      list.push({
        bundlePath: blob.bundlePath,
        target: spec.targetRel,
        mode: spec.mode,
        bytes: blob.bytes,
        sha256: blob.digest,
      })
    }
    memory = { entries: list }
  }

  const manifest = {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_VERSION,
    tool: 'dsh-port plugin',
    createdAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    source: {
      home,
      cwd: cwd ?? null,
      platform: `${process.platform} ${process.arch}`,
      node: process.version,
    },
    sections: {
      sessions: includeSessions,
      attachments: includeAttachments,
      workspace: workspaceMode,
      memory: includeMemory,
      secrets: options.includeSecrets === true,
    },
    sessions,
    attachments,
    files,
    workspace,
    memory,
    warnings,
  }

  const readme = buildReadme(manifest)
  entries.unshift({ name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })
  entries.unshift({ name: 'README.txt', data: Buffer.from(readme, 'utf8') })
  return { buffer: writeZip(entries), manifest, warnings }
}

function buildReadme(manifest) {
  const lines = [
    'DeepSeek Harness 整机迁移包（dsh-port v2）',
    `导出时间：${manifest.createdAt}`,
    `来源：${manifest.source.home}  工作区：${manifest.source.cwd ?? '（未指定）'}`,
    '',
    `会话 ${manifest.sessions.length} 个 · 附件 ${manifest.attachments.length} 个`,
    `工作区文件 ${manifest.workspace.entries.length} 个（${manifest.workspace.mode} 模式）· 记忆条目 ${manifest.memory.entries.length} 个`,
    '',
    '导入（目标机器）：',
    '  /port import <本文件路径> --cwd <目标工作区绝对路径> --restore-memory --restore-workspace',
    '  或 python dsh-port.py import <本文件> --cwd ... --restore-memory --restore-workspace',
    '',
    '包内结构：',
    '  sessions/<id>/session.v<N>.jsonl.zstd   会话日志',
    '  attachments/…                           对话引用的图片与文件',
    '  workspace/<相对路径>                     工作区源码树',
    '  memory/…                                记忆与配置（提示词/AGENTS.md/预设/知识库/skills）',
  ]
  return lines.join('\n') + '\n'
}

/* ------------------------------------------------------------------ 读包/校验 */

/** 读取迁移包（兼容 v1）。 */
export function openBundle(buffer) {
  const entries = readZip(buffer)
  const manifestRaw = entries.get(MANIFEST_NAME)
  if (manifestRaw === undefined) throw new Error(`不是 dsh-port 迁移包（缺少 ${MANIFEST_NAME}）`)
  const manifest = JSON.parse(manifestRaw.toString('utf8'))
  if (manifest.format !== BUNDLE_FORMAT) throw new Error(`迁移包格式未知：${String(manifest.format)}`)
  const version = Number(manifest.formatVersion ?? 1)
  if (version > BUNDLE_VERSION) throw new Error('迁移包比本插件新，请更新 dsh-port 插件')
  // v1 包没有 sections/workspace/memory，补齐空结构方便后续逻辑统一处理
  manifest.formatVersion = version
  manifest.sections = manifest.sections ?? { sessions: true, attachments: true, workspace: 'none', memory: false }
  manifest.workspace = manifest.workspace ?? { root: null, mode: 'none', entries: [], skipped: [] }
  manifest.memory = manifest.memory ?? { entries: [] }
  manifest.sessions = manifest.sessions ?? []
  manifest.attachments = manifest.attachments ?? []
  manifest.files = manifest.files ?? []
  return { entries, manifest }
}

/** 校验迁移包完整性。 */
export function verifyBundle(buffer) {
  const { entries, manifest } = openBundle(buffer)
  const problems = []
  let checked = 0
  for (const item of manifest.sessions) {
    const data = entries.get(item.bundleLog)
    if (data === undefined) {
      problems.push(`${item.id}: 包内缺少 ${item.bundleLog}`)
      continue
    }
    if (sha256(data) !== item.sha256) {
      problems.push(`${item.id}: 日志 sha256 不匹配`)
      continue
    }
    try {
      const log = parseSessionLog(data, item.bundleLog)
      if (log.id !== item.id) problems.push(`${item.id}: 头内 id 为 ${log.id}，与清单不符`)
      if (log.frames !== item.frames) problems.push(`${item.id}: 帧数 ${log.frames} != 清单 ${item.frames}`)
      if (log.torn) problems.push(`${item.id}: 日志尾部被截断`)
    } catch (error) {
      problems.push(`${item.id}: 无法解析：${String(error.message ?? error)}`)
      continue
    }
    checked += 1
  }
  for (const attachment of manifest.attachments) {
    const data = entries.get(attachment.bundlePath)
    if (data === undefined) problems.push(`${attachment.id}: 缺少 ${attachment.bundlePath}`)
    else if (sha256(data) !== attachment.sha256) problems.push(`${attachment.id}: 内容与摘要不符`)
  }
  for (const file of manifest.files) {
    const data = entries.get(file.bundlePath)
    if (data === undefined) problems.push(`${file.bundlePath}: 缺少产物`)
    else if (sha256(data) !== file.sha256) problems.push(`${file.bundlePath}: 产物 sha256 不符`)
  }
  for (const entry of manifest.workspace.entries ?? []) {
    const data = entries.get(entry.bundlePath)
    if (data === undefined) problems.push(`${entry.path}: 缺少工作区文件`)
    else if (sha256(data) !== entry.sha256) problems.push(`${entry.path}: 工作区文件 sha256 不符`)
  }
  for (const entry of manifest.memory.entries ?? []) {
    const data = entries.get(entry.bundlePath)
    if (data === undefined) problems.push(`${entry.target}: 缺少记忆文件`)
    else if (sha256(data) !== entry.sha256) problems.push(`${entry.target}: 记忆文件 sha256 不符`)
  }
  return { checked, problems, manifest }
}

/* ------------------------------------------------------------------ 导入 */

async function writeAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const temp = join(dirname(path), `.dsh-port-${randomUUID()}.tmp`)
  const handle = await open(temp, 'w')
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, path)
}

function rewriteHeader(text, cwd, preset) {
  const buffer = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8')
  const breakAt = buffer.indexOf(0x0a)
  const head = breakAt < 0 ? buffer : buffer.subarray(0, breakAt)
  const tail = breakAt < 0 ? Buffer.from('\n') : buffer.subarray(breakAt)
  const header = JSON.parse(head.toString('utf8'))
  if (cwd !== undefined) header.cwd = cwd
  if (preset !== undefined) {
    if (preset === '') delete header.agentPreset
    else header.agentPreset = preset
  }
  const body = Buffer.concat([Buffer.from(JSON.stringify(header), 'utf8'), tail])
  return body.length > 0 && body[body.length - 1] === 0x0a ? body : Buffer.concat([body, Buffer.from('\n')])
}

async function backupThenWrite(path, data, options) {
  if (await isFile(path)) {
    const existing = await readFile(path)
    if (existing.equals(data)) return 'unchanged'
    const backup = `${path}.dsh-port.bak`
    if (!(await isFile(backup))) await writeAtomic(backup, existing)
    if (options.overwriteMemory === false) {
      await writeAtomic(`${path}.dsh-port-imported`, data)
      return 'sidecar'
    }
    await writeAtomic(path, data)
    return 'replaced'
  }
  await writeAtomic(path, data)
  return 'created'
}

function mergeWorkspaceStore(existingRaw, incomingRaw, targetCwd, sessionIds) {
  const existing = existingRaw === undefined ? { unit: { name: 'workspace', version: 2 }, global: {}, tables: { workspaces: {} } } : JSON.parse(existingRaw.toString('utf8'))
  const incoming = JSON.parse(incomingRaw.toString('utf8'))
  existing.global = existing.global ?? {}
  existing.tables = existing.tables ?? {}
  const target = existing.tables.workspaces = existing.tables.workspaces ?? {}
  const incomingWs = incoming.tables?.workspaces ?? {}
  const pathKey = targetCwd === undefined ? undefined : resolve(targetCwd)
  let workspaceId
  for (const [id, record] of Object.entries(target)) {
    if (pathKey !== undefined && resolve(record.path ?? '') === pathKey) {
      workspaceId = id
      break
    }
  }
  if (workspaceId === undefined) {
    for (const [id, record] of Object.entries(incomingWs)) {
      if (pathKey !== undefined && resolve(record.path ?? '') === pathKey) {
        workspaceId = id
        break
      }
    }
  }
  if (workspaceId === undefined) {
    workspaceId = randomUUID()
    const sourceRecord = Object.values(incomingWs)[0] ?? {}
    target[workspaceId] = {
      path: pathKey ?? sourceRecord.path,
      title: sourceRecord.title ?? (pathKey === undefined ? 'workspace' : basename(pathKey)),
      sessionIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
  }
  const record = target[workspaceId]
  record.sessionIds = record.sessionIds ?? []
  const incomingOrder = Object.values(incomingWs).flatMap(item => item.sessionIds ?? [])
  const merged = [...new Set([...incomingOrder, ...record.sessionIds, ...(sessionIds ?? [])])]
  record.sessionIds = merged
  record.updatedAt = new Date().toISOString()
  existing.global.workspaceIds = existing.global.workspaceIds ?? []
  if (!existing.global.workspaceIds.includes(workspaceId)) existing.global.workspaceIds.push(workspaceId)
  existing.global.defaultWorkspaceId = existing.global.defaultWorkspaceId ?? workspaceId
  existing.global.initialized = true
  return { data: Buffer.from(JSON.stringify(existing, null, 2), 'utf8'), workspaceId }
}

/**
 * 把迁移包导入 DSH home。
 * @param {object} options - 导入选项。
 * @param {string} options.home - 目标 DSH home。
 * @param {Buffer} options.buffer - 迁移包字节。
 * @param {string} [options.cwd] - 目标工作目录。
 * @param {boolean} [options.keepCwd] - 保留原 cwd。
 * @param {boolean} [options.overwrite] - 覆盖已存在的同 id 会话。
 * @param {string} [options.preset] - 覆盖 agentPreset。
 * @param {'workspace'|'subdir'|'skip'} [options.filesTarget] - 会话产物落盘策略。
 * @param {'source'|'none'|'restore'} [options.workspaceMode] - 是否还原工作区源码树。
 * @param {boolean} [options.restoreMemory] - 是否还原记忆。
 * @param {boolean} [options.overwriteMemory] - 记忆冲突时是否覆盖（false 则旁挂）。
 * @param {boolean} [options.overwriteWorkspace] - 工作区文件冲突时是否覆盖。
 * @param {'zstd'|'none'} [options.compression] - 目标日志压缩方式。
 * @param {string[]} [options.sessionIds] - 只导入这些会话。
 * @returns {Promise<object>} 导入摘要。
 */
export async function importBundle(options) {
  const home = resolveHome(options.home)
  const { entries, manifest } = openBundle(options.buffer)
  const keepCwd = options.keepCwd === true
  const targetCwd = keepCwd ? undefined : resolve(options.cwd ?? process.cwd())
  const filesTarget = options.filesTarget ?? 'workspace'
  const compression = options.compression ?? await detectCompression(home)
  const wanted = options.sessionIds === undefined ? undefined : new Set(options.sessionIds)
  const restoreWorkspace = (options.workspaceMode ?? 'restore') !== 'none' && (manifest.workspace.entries ?? []).length > 0
  const restoreMemory = options.restoreMemory !== false && (manifest.memory.entries ?? []).length > 0

  const imported = []
  const skipped = []
  const warnings = [...(manifest.warnings ?? [])]
  const restoredFiles = []

  /* ---- 会话 ---- */
  const selected = manifest.sessions.filter(item => wanted === undefined || wanted.has(item.id))
  for (const item of selected) {
    const itemCwd = item.cwd
    const cwd = targetCwd !== undefined && itemCwd !== undefined ? targetCwd : itemCwd
    const filename = logBasename(item.logFormatVersion ?? 4) + (compression === 'zstd' ? '.zstd' : '')
    const dest = join(sessionDir(home, cwd, item.id), filename)
    if (await isFile(dest) && options.overwrite !== true) {
      skipped.push(item.id)
      continue
    }
    const data = entries.get(item.bundleLog)
    if (data === undefined) throw new Error(`${item.id}: 包内缺少 ${item.bundleLog}`)
    if (sha256(data) !== item.sha256) throw new Error(`${item.id}: 迁移包日志校验失败`)

    const rewriteCwd = targetCwd !== undefined && itemCwd !== undefined
    let out = data
    if (rewriteCwd || options.preset !== undefined) {
      const plain = rewriteHeader(decompressLog(data).text, rewriteCwd ? targetCwd : undefined, options.preset)
      out = compression === 'zstd' ? compressLog(plain) : plain
    }
    await writeAtomic(dest, out)
    const check = parseSessionLog(await readFile(dest), dest)
    if (check.id !== item.id) throw new Error(`${item.id}: 写入后回读不一致（${dest}）`)
    await rm(join(home, 'storages', 'session_projcache', 'sessions', `${item.id}.json`), { force: true })
    imported.push(item.id)
  }

  /* ---- 附件 ---- */
  let restoredAttachments = 0
  for (const attachment of manifest.attachments) {
    const data = entries.get(attachment.bundlePath)
    if (data === undefined) {
      warnings.push(`${attachment.id}: 包内附件缺失，跳过`)
      continue
    }
    const target = attachment.kind === 'image'
      ? imagePath(home, attachment.sha256)
      : fileObjectPath(home, attachment.sha256)
    if (!(await isFile(target)) || sha256(await readFile(target)) !== attachment.sha256) {
      await writeAtomic(target, data)
      restoredAttachments += 1
    }
    if (attachment.kind === 'file') {
      for (const alias of attachment.aliasPaths ?? []) {
        const name = basename(alias)
        const dest = fileAliasPath(home, attachment.sha256, name)
        if (!(await isFile(dest))) await writeAtomic(dest, data)
      }
    }
  }

  /* ---- 会话产物（v1 兼容 + 不在工作区树里的外部文件） ---- */
  if (filesTarget !== 'skip') {
    for (const file of manifest.files) {
      const original = resolve(file.path)
      const data = entries.get(file.bundlePath)
      if (data === undefined) {
        warnings.push(`${file.bundlePath}: 缺少产物`)
        continue
      }
      let dest
      if (targetCwd !== undefined) {
        if (filesTarget === 'subdir') {
          dest = join(targetCwd, options.filesDir ?? 'dsh-imported', basename(file.bundlePath))
        } else if (file.cwd !== undefined) {
          const rel = relative(resolve(file.cwd), original)
          dest = rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep)
            ? join(targetCwd, rel)
            : join(targetCwd, 'dsh-imported', fileEntryRelative(original, undefined))
        } else {
          dest = join(targetCwd, 'dsh-imported', fileEntryRelative(original, undefined))
        }
      } else {
        dest = original
      }
      if (await isFile(dest)) {
        if (sha256(await readFile(dest)) === file.sha256) continue
        if (options.overwriteWorkspace !== true) {
          let index = 1
          for (;;) {
            const candidate = `${dest}.imported${index}`
            if (!(await isFile(candidate))) {
              dest = candidate
              break
            }
            index += 1
          }
        }
      }
      await writeAtomic(dest, data)
      restoredFiles.push(dest)
    }
  }

  /* ---- 工作区源码树 ---- */
  let restoredWorkspace = 0
  const workspaceConflicts = []
  if (restoreWorkspace) {
    for (const entry of manifest.workspace.entries) {
      const data = entries.get(entry.bundlePath)
      if (data === undefined) {
        warnings.push(`${entry.path}: 缺少工作区文件`)
        continue
      }
      const dest = targetCwd !== undefined ? join(targetCwd, entry.path) : join(manifest.workspace.root ?? process.cwd(), entry.path)
      if (await isFile(dest)) {
        if (sha256(await readFile(dest)) === entry.sha256) continue
        if (options.overwriteWorkspace !== true) {
          let index = 1
          let candidate
          for (;;) {
            candidate = `${dest}.imported${index}`
            if (!(await isFile(candidate))) break
            index += 1
          }
          workspaceConflicts.push(entry.path)
          await writeAtomic(candidate, data)
          restoredFiles.push(candidate)
          continue
        }
      }
      await writeAtomic(dest, data)
      restoredWorkspace += 1
    }
  }

  /* ---- 记忆 ---- */
  const memoryResult = { restored: 0, sidecar: 0, merged: 0, targets: [], workspaceId: null }
  if (restoreMemory) {
    for (const entry of manifest.memory.entries) {
      const data = entries.get(entry.bundlePath)
      if (data === undefined) {
        warnings.push(`${entry.target}: 缺少记忆文件`)
        continue
      }
      if (entry.mode === 'merge' && entry.target === 'storages/workspace.json') {
        const storePath = join(home, entry.target)
        const existing = await isFile(storePath) ? await readFile(storePath) : undefined
        const merged = mergeWorkspaceStore(existing, data, targetCwd, imported)
        await writeAtomic(storePath, merged.data)
        memoryResult.merged += 1
        memoryResult.workspaceId = merged.workspaceId
        memoryResult.targets.push(entry.target)
        continue
      }
      const dest = join(home, entry.target)
      const outcome = await backupThenWrite(dest, data, { overwriteMemory: options.overwriteMemory !== false })
      if (outcome === 'sidecar') memoryResult.sidecar += 1
      else if (outcome !== 'unchanged') memoryResult.restored += 1
      memoryResult.targets.push(entry.target + (outcome === 'sidecar' ? '.dsh-port-imported' : ''))
    }
  }

  return {
    home,
    cwd: targetCwd,
    compression,
    imported,
    skipped,
    attachments: restoredAttachments,
    files: restoredFiles,
    workspace: { restored: restoredWorkspace, conflicts: workspaceConflicts.slice(0, 50), total: (manifest.workspace.entries ?? []).length },
    memory: memoryResult,
    warnings,
  }
}

/** 探测目标 home 使用的日志压缩方式。 */
export async function detectCompression(home) {
  const logs = await findSessionLogs(home)
  let plain = 0
  let compressed = 0
  for (const path of logs) {
    if (path.endsWith('.zstd')) compressed += 1
    else plain += 1
  }
  if (plain > 0 && compressed === 0) return 'none'
  return 'zstd'
}

/** 默认导出目录：与 home 同级，避免把包塞进会话目录。 */
export function defaultOutputDir(home) {
  return join(home, 'port-bundles')
}

export { unlink }
