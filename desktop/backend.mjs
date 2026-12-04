import { createReadStream } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { loadEnvFile } from 'node:process'
import { pathToFileURL } from 'node:url'

const project = process.cwd()
const port = Number(process.argv[2])
const dist = join(project, 'dist')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

try {
  try {
    if (process.env.SAGENT_DEV_ENV_FILE) loadEnvFile(process.env.SAGENT_DEV_ENV_FILE)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const { createLocalApi } = await import(pathToFileURL(join(project, 'server', 'api.ts')).href)
  const { middleware, recover } = createLocalApi({})
  const server = createServer((request, response) => {
    void middleware(request, response, () => {
      const name = request.url === '/' ? 'index.html' : request.url?.slice(1)
      const type = name && types[extname(name)]
      if (request.method !== 'GET' || !type || !/^(?:assets\/)?[a-z0-9_.-]+$/i.test(name) || name.includes('..')) {
        response.writeHead(404).end()
        return
      }
      const file = createReadStream(join(dist, name))
      file.once('open', () => {
        response.setHeader('Content-Type', type)
        response.setHeader('X-Content-Type-Options', 'nosniff')
        file.pipe(response)
      })
      file.once('error', () => response.writeHead(404).end())
      response.once('close', () => file.destroy())
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const stop = () => {
    server.closeAllConnections()
    server.close(() => process.exit(0))
  }
  process.on('message', (message) => { if (message?.stop === true) stop() })
  process.on('disconnect', stop)
  recover()
  process.send?.({ ready: true })
} catch (error) {
  if (process.send) process.send({ error: error instanceof Error ? error.message : String(error) }, () => process.exit(1))
  else throw error
}
