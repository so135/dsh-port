import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  exportBundle, importBundle, verifyBundle, resolveHome, openBundle, walkWorkspace, memorySpecs,
} from '../lib/port.js'

const home = resolveHome()
const cwd = join(home, '..', 'Documents', 'deepseek-harness', 'default-workspace')
const dir = await mkdtemp(join(tmpdir(), 'dsh-port-v2-'))
console.log('workspace root', cwd)

console.log('--- memory specs')
const specs = await memorySpecs(home, { cwd })
const byMode = {}
for (const spec of specs) byMode[spec.mode] = (byMode[spec.mode] ?? 0) + 1
console.log('count', specs.length, byMode)
console.log(specs.slice(0, 6).map(s => `${s.mode} ${s.targetRel}`).join('\n'))

console.log('--- walk workspace (source)')
const walk = await walkWorkspace({ root: cwd, mode: 'source' })
console.log('entries', walk.entries.length, 'bytes', walk.totalBytes, 'skipped', walk.skipped.length, 'truncated', walk.truncated)

console.log('--- export (sessions: 1, workspace: source, memory on)')
const out = join(dir, 'bundle.zip')
const exported = await exportBundle({
  home,
  cwd,
  sessionIds: ['session-d77eb7c0-576a-474f-b6a9-c1aac3dd3321'],
  workspace: 'source',
  includeMemory: true,
})
await writeFile(out, exported.buffer)
console.log('size', (exported.buffer.length / 1048576).toFixed(2), 'MiB')
console.log('sessions', exported.manifest.sessions.length,
  'att', exported.manifest.attachments.length,
  'files', exported.manifest.files.length,
  'workspace', exported.manifest.workspace.entries.length,
  'memory', exported.manifest.memory.entries.length)

console.log('--- verify')
const verify = verifyBundle(exported.buffer)
console.log('checked', verify.checked, 'problems', verify.problems.length, verify.problems.slice(0, 3))

console.log('--- import into temp home + temp work')
const targetHome = join(dir, 'home')
const work = join(dir, 'work')
await mkdir(work, { recursive: true })
const imported = await importBundle({
  home: targetHome,
  buffer: exported.buffer,
  cwd: work,
  restoreMemory: true,
  workspaceMode: 'restore',
})
console.log('sessions', imported.imported.length, 'workspace', imported.workspace.restored,
  'memory', imported.memory.restored, 'sidecar', imported.memory.sidecar, 'merged', imported.memory.merged)
console.log('memory targets sample', imported.memory.targets.slice(0, 5))

// 记忆落位检查
for (const rel of ['prompt-inject.md', 'storages/workspace.json']) {
  try {
    const size = (await readFile(join(targetHome, rel))).length
    console.log('  ok', rel, size, 'bytes')
  } catch (error) {
    console.log('  MISSING', rel, String(error.message))
  }
}
const ws = JSON.parse(await readFile(join(targetHome, 'storages/workspace.json'), 'utf8'))
const record = Object.values(ws.tables.workspaces)[0]
console.log('  workspace path', record.path, 'sessions', record.sessionIds.length)

// 工作区源码抽查
const probe = join(work, 'dsh-port', 'dsh-port.py')
const probeBytes = (await readFile(probe)).length
console.log('  workspace file ok', probeBytes, 'bytes')

console.log('--- re-export from imported home (sanity)')
const round = await exportBundle({ home: targetHome, cwd: work, workspace: 'none', includeMemory: true })
console.log('round sessions', round.manifest.sessions.length,
  'memory', round.manifest.memory.entries.length,
  'events', round.manifest.sessions.reduce((s, x) => s + x.events, 0))

await rm(dir, { recursive: true, force: true })
console.log('ok')
