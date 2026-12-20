import { apply, name, inject } from '../index.js'

const calls = []
let handler
let route
const tools = []

const ctx = {
  effect(fn, label) { const out = fn(); calls.push(['effect', label, typeof out]); return () => {} },
  commands: { register(def) { calls.push(['command', def.name, typeof def.handler]); handler = def.handler; return () => {} } },
  connection: { fetch: { register(def) { calls.push(['route', def.path, def.methods.join(',')]); route = def; return () => {} } } },
  tools: { register(def) { calls.push(['tool', def.name, Object.keys(def.parameters ?? {})]); tools.push(def); return () => {} } },
}

apply(ctx)
console.log('plugin', name, inject)
for (const call of calls) console.log(' ', call.join(' | '))

// 命令冒烟：help / list / verify / import 缺参
console.log('--- help')
console.log((await handler({ rawInput: '' })).text.split('\n')[0])
console.log('--- export 参数解析（不落盘，只测未知子命令与缺少路径）')
console.log((await handler({ rawInput: 'nope' })).text.split('\n')[0])
console.log((await handler({ rawInput: 'import' })).text.split('\n')[0])
console.log('--- tools')
for (const tool of tools) console.log(' ', tool.name, JSON.stringify(Object.keys(tool.parameters ?? {})))
console.log('--- route declares buffered body:', route.requestBody)
