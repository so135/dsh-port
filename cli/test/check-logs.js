// 用 DSH 自己的运行时（Node zstd）验证导入后的会话日志：帧结构、checksum、头、事件数。
const fs = require('node:fs');
const path = require('node:path');
const { zstdDecompressSync } = require('node:zlib');

const ZSTD_MAGIC = 0xFD2FB528;

function scanFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) throw new Error('truncated at ' + offset);
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('bad magic at ' + offset);
    offset += 4;
    if (offset === buffer.length) throw new Error('truncated header at ' + offset);
    const descriptor = buffer.readUInt8(offset); offset += 1;
    if ((descriptor & 0x18) !== 0) throw new Error('reserved bits');
    const csFlag = descriptor >>> 6;
    const single = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const csBytes = csFlag === 0 ? (single ? 1 : 0) : 1 << csFlag;
    offset += (single ? 0 : 1) + dictBytes + csBytes;
    for (;;) {
      const header = buffer.readUIntLE(offset, 3); offset += 3;
      const last = (header & 1) !== 0;
      const type = (header >>> 1) & 0x03;
      const size = header >>> 3;
      if (type === 3) throw new Error('reserved block type');
      offset += type === 1 ? 1 : size;
      if (last) break;
    }
    if (checksum) offset += 4;
    frames.push({ start, end: offset, checksum });
  }
  return frames;
}

const root = process.argv[2];
const logs = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/^session(\.v\d+)?\.jsonl/.test(entry.name)) logs.push(full);
  }
})(root);

let ok = 0;
const problems = [];
for (const file of logs) {
  try {
    const buffer = fs.readFileSync(file);
    const frames = scanFrames(buffer);
    const noChecksum = frames.filter(f => !f.checksum).length;
    const text = frames.map(f => zstdDecompressSync(buffer.subarray(f.start, f.end)).toString('utf8')).join('');
    const lines = text.split('\n').filter(l => l.trim().length > 0);
    const header = JSON.parse(lines[0]);
    const events = lines.length - 1;
    const ids = new Set([header.id]);
    const dirId = path.basename(path.dirname(file));
    if (!header.id.startsWith(dirId)) problems.push(`${file}: 目录名与会话 id 不一致`);
    ok += 1;
    console.log(`${path.basename(path.dirname(file)).slice(0, 46).padEnd(48)} frames=${frames.length} noChecksum=${noChecksum} events=${events} v=${header.version} cwd=${header.cwd}`);
  } catch (error) {
    problems.push(`${file}: ${error.message}`);
  }
}
console.log(`\nchecked ${ok} logs, problems ${problems.length}`);
for (const p of problems) console.log('! ' + p);
process.exit(problems.length === 0 ? 0 : 1);
