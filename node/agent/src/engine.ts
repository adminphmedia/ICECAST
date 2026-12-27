import { connect } from 'node:net'

/** One command over the engine's local socket. Answers end with a line "END". */
export function engineCommand(socket: string, command: string, ms = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(socket)
    let text = ''
    const end = (e?: Error) => { clearTimeout(t); s.destroy(); e ? reject(e) : resolve(text.replace(/\r?\nEND\r?\n[\s\S]*$/, '')) }
    const t = setTimeout(() => end(new Error('The engine did not answer')), ms)
    s.on('error', end)
    s.on('data', d => { text += d; if (/\r?\nEND\r?\n/.test(text)) end() })
    s.on('close', () => end())
    s.write(command.replaceAll(/[\r\n]+/g, ' ') + '\n')
  })
}
