import { link } from './device.mjs'

try {
  let data = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    data += chunk
    if (data.length > 32768) throw new Error()
  }
  console.log(JSON.stringify(await link(JSON.parse(data))))
} catch {
  console.log(JSON.stringify({ state: 'error', message: '无法读取本机连接请求。' }))
}
