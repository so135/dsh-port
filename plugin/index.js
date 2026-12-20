/**
 * dsh-port Host 半边：把「会话 + 附件 + 工作区源码 + 记忆」的整机迁移挂进 Harness。
 *
 * - `/port export|import|list|verify` 斜杠命令
 * - `port_export` / `port_import` 两个 Agent 工具
 * - `api/dsh-port.export` 浏览器下载路由（会话头部菜单用它）
 *
 * 包格式与 `dsh-port/dsh-port.py` 共用；v1 包仍可导入。
 *
 * @module dsh-port
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  defaultOutputDir, exportBundle, importBundle, openBundle, resolveHome, verifyBundle,
} from './lib/port.js'

export const name = 'dsh-port'
export const inject = ['commands', 'connection', 'tools']

const EXPORT_PATH = '/api/dsh-port.export'

function tokenize(raw) {
  const tokens = []
  let current = ''
  let quote = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote !== '') {
      if (ch === quote) quote = ''
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      if (current !== '') { tokens.push(current); current = '' }
      continue
    }
    current += ch
  }
  if (current !== '') tokens.push(current)
  return tokens
}

function parseFlags(tokens) {
  const flags = {}
  const positional = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.startsWith('--')) {
      const name = token.slice(2)
      const next = tokens[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next
        i += 1
      } else {
        flags[name] = true
      }
    } else {
      positional.push(token)
    }
  }
  return { flags, positional }
}

function flagList(flags, name) {
  const value = flags[name]
  if (value === undefined) return undefined
  return Array.isArray(value) ? value : [String(value)]
}

function stamp() {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

function mib(bytes) {
  return `${(bytes / 1048576).toFixed(1)}MiB`
}

function describeExport(result, path) {
  const manifest = result.manifest
  const lines = [
    `迁移包已生成：${path}`,
    `会话 ${manifest.sessions.length} 个 · 事件 ${manifest.sessions.reduce((sum, item) => sum + item.events, 0)} 条`,
    `附件 ${manifest.attachments.length} 个 · 会话产物 ${manifest.files.length} 个`,
    `工作区源码 ${manifest.workspace.entries.length} 个（${manifest.workspace.mode} 模式，${mib(manifest.workspace.totalBytes ?? 0)}）`,
    `记忆条目 ${manifest.memory.entries.length} 个`,
    `包大小 ${mib(result.buffer.length)}`,
  ]
  if (manifest.workspace.skippedCount > 0) {
    lines.push(`工作区跳过 ${manifest.workspace.skippedCount} 项（二进制/超限/符号链接）`)
  }
  if (result.warnings.length > 0) {
    lines.push(`提示：${result.warnings.length} 条告警`)
    for (const warning of result.warnings.slice(0, 5)) lines.push(`  ! ${warning}`)
  }
  return lines.join('\n')
}

function describeImport(result) {
  const lines = [
    `已导入到 ${result.home}`,
    `会话 ${result.imported.length} 个${result.skipped.length > 0 ? `（已存在跳过 ${result.skipped.length} 个）` : ''}`,
    `工作目录：${result.cwd ?? '（保留原 cwd）'} · 日志压缩：${result.compression}`,
    `附件恢复 ${result.attachments} 个 · 产物落盘 ${result.files.length} 个`,
    `工作区源码还原 ${result.workspace.restored}/${result.workspace.total} 个` +
      (result.workspace.conflicts.length > 0 ? `（${result.workspace.conflicts.length} 个冲突另存为 .importedN）` : ''),
    `记忆还原 ${result.memory.restored} 个` +
      (result.memory.sidecar > 0 ? ` · 旁挂 ${result.memory.sidecar} 个` : '') +
      (result.memory.merged > 0 ? ` · 合并工作区归属 ${result.memory.merged} 处` : ''),
  ]
  if (result.warnings.length > 0) lines.push(`告警 ${result.warnings.length} 条`)
  lines.push('完全退出并重开 DeepSeek Harness 后，历史会话与记忆一起生效。')
  return lines.join('\n')
}

const HELP = [
  '/port export [--cwd <工作区>] [--workspace source|all|none] [--no-memory] [--secrets]',
  '             [--session <id>]... [--out <zip>] [--no-attachments]',
  '/port import <zip> [--cwd <工作区>] [--keep-cwd] [--overwrite] [--preset <名字>]',
  '             [--workspace restore|none] [--no-memory] [--force-memory] [--force-workspace]',
  '             [--files workspace|subdir|skip] [--compression zstd|none]',
  '/port list <zip>',
  '/port verify <zip>',
  '',
  '默认：导出带会话 + 附件 + 工作区源码(source) + 记忆；导入全部还原，冲突旁挂不覆盖。',
].join('\n')

/**
 * 挂载命令、路由与工具。
 * @param {object} ctx - Host 上下文（commands / connection / tools）。
 */
export function apply(ctx) {
  ctx.effect(() => ctx.commands.register({
    definitionId: 'dsh-port',
    name: 'port',
    description: '整机迁移：导出/导入历史对话、附件、工作区源码与记忆（dsh-port 迁移包）',
    handler: async (invocation) => {
      const raw = String(invocation.rawInput ?? '').trim()
      if (raw === '' || raw === 'help') return { kind: 'success', text: HELP }
      const { flags, positional } = parseFlags(tokenize(raw))
      const sub = positional.shift()
      try {
        if (sub === 'export') {
          const home = resolveHome()
          const out = typeof flags.out === 'string'
            ? flags.out
            : join(defaultOutputDir(home), `dsh-port-${stamp()}.zip`)
          const result = await exportBundle({
            home,
            cwd: typeof flags.cwd === 'string' ? flags.cwd : undefined,
            sessionIds: flagList(flags, 'session'),
            includeAttachments: flags['no-attachments'] === undefined,
            workspace: typeof flags.workspace === 'string' ? flags.workspace : 'source',
            includeMemory: flags['no-memory'] === undefined,
            includeSecrets: flags.secrets !== undefined,
          })
          await mkdir(join(out, '..'), { recursive: true })
          await writeFile(out, result.buffer)
          return { kind: 'success', text: describeExport(result, out) }
        }
        if (sub === 'import') {
          const bundlePath = positional[0]
          if (bundlePath === undefined) return { kind: 'error', text: '缺少迁移包路径。\n' + HELP }
          const buffer = await readFile(bundlePath)
          const result = await importBundle({
            home: resolveHome(),
            buffer,
            cwd: typeof flags.cwd === 'string' ? flags.cwd : undefined,
            keepCwd: flags['keep-cwd'] !== undefined,
            overwrite: flags.overwrite !== undefined,
            preset: typeof flags.preset === 'string' ? flags.preset : undefined,
            filesTarget: typeof flags.files === 'string' ? flags.files : 'workspace',
            workspaceMode: typeof flags.workspace === 'string' ? flags.workspace : 'restore',
            restoreMemory: flags['no-memory'] === undefined,
            overwriteMemory: flags['force-memory'] !== undefined,
            overwriteWorkspace: flags['force-workspace'] !== undefined,
            compression: typeof flags.compression === 'string' ? flags.compression : undefined,
          })
          return { kind: 'success', text: describeImport(result) }
        }
        if (sub === 'list') {
          const bundlePath = positional[0]
          if (bundlePath === undefined) return { kind: 'error', text: '缺少迁移包路径。' }
          const { manifest } = openBundle(await readFile(bundlePath))
          const lines = [
            `${manifest.tool} · v${manifest.formatVersion} · ${manifest.createdAt} · 来源 ${manifest.source?.home ?? '未知'}`,
            `会话 ${manifest.sessions.length} · 附件 ${manifest.attachments.length} · 产物 ${manifest.files.length}` +
              ` · 工作区 ${manifest.workspace.entries.length}(${manifest.workspace.mode}) · 记忆 ${manifest.memory.entries.length}`,
          ]
          for (const item of manifest.sessions) {
            const when = new Date(item.updatedAt).toISOString().slice(0, 16).replace('T', ' ')
            lines.push(`${when}  ${String(item.events).padStart(5)}条  ${item.title}  [${item.id}]`)
          }
          if (manifest.memory.entries.length > 0) {
            lines.push('记忆：' + manifest.memory.entries.map(e => e.target).join(', '))
          }
          return { kind: 'success', text: lines.join('\n') }
        }
        if (sub === 'verify') {
          const bundlePath = positional[0]
          if (bundlePath === undefined) return { kind: 'error', text: '缺少迁移包路径。' }
          const result = verifyBundle(await readFile(bundlePath))
          const head = `校验完成：${result.checked} 个会话 · ${result.manifest.attachments.length} 个附件 · ` +
            `${result.manifest.files.length} 个产物 · ${result.manifest.workspace.entries.length} 个工作区文件 · ` +
            `${result.manifest.memory.entries.length} 个记忆文件`
          if (result.problems.length === 0) return { kind: 'success', text: `${head}\n全部通过` }
          return { kind: 'error', text: [head, ...result.problems.map(p => `! ${p}`)].join('\n') }
        }
        return { kind: 'error', text: `未知子命令 ${String(sub)}\n${HELP}` }
      } catch (error) {
        return { kind: 'error', text: `dsh-port: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }), 'dsh-port: /port command')

  ctx.effect(() => ctx.connection.fetch.register({
    path: EXPORT_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const params = new URL(request.url).searchParams
      const sessionId = params.get('sessionId')
      try {
        const result = await exportBundle({
          home: resolveHome(),
          cwd: params.get('cwd') ?? undefined,
          sessionIds: sessionId === null || sessionId === '' ? undefined : [sessionId],
          includeAttachments: params.get('attachments') !== '0',
          workspace: params.get('workspace') ?? 'source',
          includeMemory: params.get('memory') !== '0',
        })
        const filename = `dsh-port-${(sessionId ?? 'all').replace(/[^A-Za-z0-9_-]/g, '_')}.zip`
        const headers = {
          'content-type': 'application/zip',
          'content-length': String(result.buffer.length),
          'content-disposition': `attachment; filename="${filename}"`,
          'cache-control': 'no-store',
        }
        if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
        return new Response(result.buffer, { status: 200, headers })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return new Response(`dsh-port export failed: ${message}`, { status: 500 })
      }
    },
  }), 'dsh-port: browser download route')

  ctx.tools.register({
    name: 'port_export',
    description: '整机迁移导出：把 DSH 会话、附件、工作区源码与记忆（提示词/AGENTS.md/预设/知识库/skills）打包成 dsh-port 迁移包（ZIP）。默认 source 模式只收文本与代码。',
    parameters: {
      session_ids: { type: 'array', items: { type: 'string' }, description: '只导出这些会话 id；省略表示全部。' },
      workspace_cwd: { type: 'string', description: '工作区根目录绝对路径；省略则跳过工作区源码节。' },
      workspace: { type: 'string', description: '工作区模式：source（默认，仅文本/代码）/ all（全量含二进制）/ none。' },
      include_memory: { type: 'boolean', description: '是否导出记忆与配置，默认 true。' },
      include_secrets: { type: 'boolean', description: '是否把 .credentials.yaml 也打进去（默认 false）。' },
      include_attachments: { type: 'boolean', description: '是否导出图片与文件附件，默认 true。' },
      output_path: { type: 'string', description: '迁移包输出路径；省略时写到 DSH home 的 port-bundles 目录。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'bytes', 'sessions', 'attachments', 'workspace_files', 'memory_files', 'summary'],
        properties: {
          path: { type: 'string' },
          bytes: { type: 'number' },
          sessions: { type: 'number' },
          attachments: { type: 'number' },
          workspace_files: { type: 'number' },
          memory_files: { type: 'number' },
          warnings: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string' },
        },
      },
      render: (args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
    },
    async execute(args) {
      const home = resolveHome()
      const sessions = args?.session_ids
      const out = typeof args?.output_path === 'string' && args.output_path !== ''
        ? args.output_path
        : join(defaultOutputDir(home), `dsh-port-${stamp()}.zip`)
      const result = await exportBundle({
        home,
        cwd: typeof args?.workspace_cwd === 'string' ? args.workspace_cwd : undefined,
        sessionIds: Array.isArray(sessions) && sessions.length > 0 ? sessions : undefined,
        includeAttachments: args?.include_attachments !== false,
        workspace: typeof args?.workspace === 'string' ? args.workspace : 'source',
        includeMemory: args?.include_memory !== false,
        includeSecrets: args?.include_secrets === true,
      })
      await mkdir(join(out, '..'), { recursive: true })
      await writeFile(out, result.buffer)
      return {
        path: out,
        bytes: result.buffer.length,
        sessions: result.manifest.sessions.length,
        attachments: result.manifest.attachments.length,
        workspace_files: result.manifest.workspace.entries.length,
        memory_files: result.manifest.memory.entries.length,
        warnings: result.warnings.slice(0, 20),
        summary: describeExport(result, out),
      }
    },
  })

  ctx.tools.register({
    name: 'port_import',
    description: '整机迁移导入：还原会话、附件、工作区源码与记忆。默认冲突旁挂不覆盖目标机器已有文件。导入后需重启 DeepSeek Harness。',
    parameters: {
      bundle_path: { type: 'string', required: true, description: '迁移包（ZIP）绝对路径。' },
      cwd: { type: 'string', description: '目标工作区绝对路径；省略则保留原 cwd。' },
      overwrite_sessions: { type: 'boolean', description: '覆盖已存在的同 id 会话，默认跳过。' },
      restore_memory: { type: 'boolean', description: '是否还原记忆，默认 true。' },
      restore_workspace: { type: 'boolean', description: '是否还原工作区源码树，默认 true。' },
      force_overwrite: { type: 'boolean', description: '记忆与工作区冲突时直接覆盖，默认 false（旁挂 .dsh-port-imported / .importedN）。' },
      preset: { type: 'string', description: '改写会话的 agentPreset；空串表示清除。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['home', 'cwd', 'imported', 'skipped', 'attachments', 'files', 'workspace_restored', 'memory_restored', 'summary'],
        properties: {
          home: { type: 'string' },
          cwd: { type: 'string' },
          imported: { type: 'array', items: { type: 'string' } },
          skipped: { type: 'array', items: { type: 'string' } },
          attachments: { type: 'number' },
          files: { type: 'number' },
          workspace_restored: { type: 'number' },
          memory_restored: { type: 'number' },
          warnings: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string' },
        },
      },
      render: (args, value) => [{ type: 'text', text: String(value?.summary ?? '') }],
    },
    async execute(args) {
      const bundlePath = typeof args?.bundle_path === 'string' ? args.bundle_path : ''
      if (bundlePath === '') throw new Error('bundle_path 必填')
      const buffer = await readFile(bundlePath)
      const force = args?.force_overwrite === true
      const result = await importBundle({
        home: resolveHome(),
        buffer,
        cwd: typeof args?.cwd === 'string' && args.cwd !== '' ? args.cwd : undefined,
        keepCwd: typeof args?.cwd !== 'string' || args.cwd === '',
        overwrite: args?.overwrite_sessions === true,
        workspaceMode: args?.restore_workspace === false ? 'none' : 'restore',
        restoreMemory: args?.restore_memory !== false,
        overwriteMemory: force,
        overwriteWorkspace: force,
        preset: typeof args?.preset === 'string' ? args.preset : undefined,
      })
      return {
        home: result.home,
        cwd: result.cwd ?? '',
        imported: result.imported,
        skipped: result.skipped,
        attachments: result.attachments,
        files: result.files.length,
        workspace_restored: result.workspace.restored,
        memory_restored: result.memory.restored + result.memory.merged,
        warnings: result.warnings.slice(0, 20),
        summary: describeImport(result),
      }
    },
  })
}
