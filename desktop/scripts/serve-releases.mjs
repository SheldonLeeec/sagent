import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// 本机更新源：把 releases/ 目录按静态站点提供，安装版从这里取 latest.yml 和差分块。
//   npm --prefix desktop run release:serve
//   npm --prefix desktop run release:serve -- --port 5000
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(desktop, '..', 'releases')
const args = process.argv.slice(2)
const port = Number(args.includes('--port') ? args[args.indexOf('--port') + 1] : 4319) || 4319
const types = {
  '.yml': 'text/yaml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.exe': 'application/octet-stream',
  '.blockmap': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
}

if (!existsSync(join(root, 'latest', 'latest.yml'))) {
  console.error('releases/latest/latest.yml 不存在。先运行 npm --prefix desktop run release。')
  process.exit(1)
}

// 解析 Range 头：没有 Range 返回 null，越界返回 'invalid'，否则给出闭区间列表。
function parseRanges(header, size) {
  if (!header) return null
  const match = /^bytes=(.+)$/i.exec(header.trim())
  if (!match) return null
  const ranges = []
  for (const raw of match[1].split(',').slice(0, 128)) {
    const part = /^\s*(\d*)-(\d*)\s*$/.exec(raw)
    if (!part) return 'invalid'
    const [, from, to] = part
    if (!from && !to) return 'invalid'
    let start, end
    if (!from) {
      const length = Number(to)
      if (!length) return 'invalid'
      start = Math.max(0, size - length)
      end = size - 1
    } else {
      start = Number(from)
      end = to ? Math.min(Number(to), size - 1) : size - 1
    }
    if (start >= size || end < start) return 'invalid'
    ranges.push({ start, end })
  }
  return ranges
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost')
  let path = decodeURIComponent(url.pathname)
  if (path.endsWith('/')) path += 'index.html'
  const file = normalize(join(root, path))
  if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('not found')
    console.log(`404 ${path}`)
    return
  }
  const size = statSync(file).size
  const type = types[extname(file).toLowerCase()] || 'application/octet-stream'
  const headers = {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': `attachment; filename="${encodeURIComponent(file.split(sep).pop())}"`,
  }
  // 差分下载会先发多段 Range（bytes=a-b,c-d）确认服务端能力，再逐段取数据。
  // 不支持多段时会退回整包 200，差分就失效了，所以这里按 RFC 7233 返回 multipart/byteranges。
  const ranges = parseRanges(request.headers.range, size)
  if (ranges === 'invalid') {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` })
    response.end()
    return
  }
  if (Array.isArray(ranges) && ranges.length > 1) {
    const boundary = 'sagent' + Math.random().toString(16).slice(2)
    const parts = ranges.map(({ start, end }) => ({
      head: Buffer.from(`\r\n--${boundary}\r\nContent-Type: ${type}\r\nContent-Range: bytes ${start}-${end}/${size}\r\n\r\n`),
      start, end, length: end - start + 1,
    }))
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
    const total = parts.reduce((sum, part) => sum + part.head.length + part.length, 0) + tail.length
    response.writeHead(206, {
      ...headers,
      'Content-Type': `multipart/byteranges; boundary=${boundary}`,
      'Content-Length': total,
    })
    console.log(`206 ${path} ${ranges.length} 段 ${ranges.reduce((sum, r) => sum + r.end - r.start + 1, 0)} 字节`)
    for (const part of parts) {
      response.write(part.head)
      for await (const chunk of createReadStream(file, { start: part.start, end: part.end })) response.write(chunk)
    }
    response.end(tail)
    return
  }
  if (Array.isArray(ranges) && ranges.length === 1) {
    const [{ start, end }] = ranges
    response.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1,
    })
    console.log(`206 ${path} ${start}-${end}/${size}`)
    createReadStream(file, { start, end }).pipe(response)
    return
  }
  response.writeHead(200, { ...headers, 'Content-Length': size })
  console.log(`200 ${path} ${(size / 1048576).toFixed(1)} MB`)
  createReadStream(file).pipe(response)
})

server.listen(port, '0.0.0.0', () => {
  const addresses = Object.values(networkInterfaces()).flat()
    .filter((item) => item && item.family === 'IPv4' && !item.internal).map((item) => item.address)
  console.log(`更新源已启动，目录 ${root}`)
  console.log(`  本机  http://127.0.0.1:${port}/latest`)
  for (const address of addresses) console.log(`  局域网 http://${address}:${port}/latest`)
  console.log('把这个地址填进「角色与 API 设置 → 更新 → 更新源」即可。Ctrl+C 停止。')
})
