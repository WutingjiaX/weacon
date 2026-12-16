import { trustWeacon } from './codex-trust.mjs'

try {
  let data = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    data += chunk
    if (data.length > 32768) throw new Error()
  }
  await trustWeacon(JSON.parse(data))
  console.log(JSON.stringify({ ok: true }))
} catch {
  console.log(JSON.stringify({ ok: false }))
}
