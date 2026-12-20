/**
 * 最小 ZIP 读写实现（无第三方依赖）。
 *
 * 只支持单卷 ZIP：deflate(8) / store(0)，UTF-8 文件名，不使用 ZIP64。
 * 迁移包体积远小于 4 GiB，因此够用；超过上限时明确报错而不是写出坏包。
 *
 * @module dsh-port/lib/zip
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const UTF8_FLAG = 0x0800
const MAX32 = 0xffffffff

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let i = 0; i < 256; i++) {
    let value = i
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
    table[i] = value
  }
  return table
})()

/**
 * 计算 CRC-32。
 * @param {Buffer} buffer - 待校验字节。
 * @returns {number} 无符号 CRC-32。
 */
export function crc32(buffer) {
  let crc = -1
  for (let i = 0; i < buffer.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff]
  return (crc ^ -1) >>> 0
}

/**
 * 打包一个 ZIP 缓冲。
 * @param {Array<{ name: string, data: Buffer, store?: boolean }>} entries - 条目；`store` 跳过压缩。
 * @returns {Buffer} 完整 ZIP 字节。
 */
export function writeZip(entries) {
  const chunks = []
  const central = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
    const data = entry.data
    const store = entry.store === true || data.length < 64
    const body = store ? data : deflateRawSync(data, { level: 6 })
    if (body.length > MAX32 || data.length > MAX32 || offset > MAX32) {
      throw new Error(`ZIP 条目过大（不支持 ZIP64）：${entry.name}`)
    }
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_SIG, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(UTF8_FLAG, 6)
    local.writeUInt16LE(store ? 0 : 8, 8)
    local.writeUInt16LE(0, 10) // 时间
    local.writeUInt16LE(0x21, 12) // 日期：1980-01-01
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)

    chunks.push(local, name, body)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(CENTRAL_SIG, 0)
    record.writeUInt16LE(20, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(UTF8_FLAG, 8)
    record.writeUInt16LE(store ? 0 : 8, 10)
    record.writeUInt16LE(0, 12)
    record.writeUInt16LE(0x21, 14)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(body.length, 20)
    record.writeUInt32LE(data.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt16LE(0, 30) // extra
    record.writeUInt16LE(0, 32) // comment
    record.writeUInt16LE(0, 34) // disk
    record.writeUInt16LE(0, 36) // internal attrs
    record.writeUInt32LE(0o644 << 16, 38) // external attrs
    record.writeUInt32LE(offset, 42)
    central.push(record, name)

    offset += local.length + name.length + body.length
  }

  const centralStart = offset
  const centralSize = central.reduce((sum, item) => sum + item.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(centralStart, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, ...central, eocd])
}

/**
 * 读取 ZIP：返回 文件名 → 解压后字节。
 * @param {Buffer} buffer - 完整 ZIP 字节。
 * @returns {Map<string, Buffer>} 条目表。
 */
export function readZip(buffer) {
  if (buffer.length < 22) throw new Error('不是 ZIP：文件过短')
  let eocd = -1
  const floor = Math.max(0, buffer.length - 0x10000 - 22)
  for (let i = buffer.length - 22; i >= floor; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是 ZIP：找不到中央目录结尾')
  const count = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralStart = buffer.readUInt32LE(eocd + 16)
  if (centralStart + centralSize > buffer.length) throw new Error('ZIP 中央目录越界（可能被截断）')

  const entries = new Map()
  let offset = centralStart
  for (let index = 0; index < count; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIG) {
      throw new Error('ZIP 中央目录条目损坏')
    }
    const method = buffer.readUInt16LE(offset + 10)
    const crc = buffer.readUInt32LE(offset + 16)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
    offset += 46 + nameLength + extraLength + commentLength

    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIG) throw new Error(`ZIP 条目头损坏：${name}`)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw)
    else throw new Error(`ZIP 条目使用了不支持的压缩方式 ${method}：${name}`)
    if (crc32(data) !== crc) throw new Error(`ZIP 条目 CRC 校验失败：${name}`)
    entries.set(name, data)
  }
  return entries
}
