/**
 * 端末で 1 行を聞く（nagaya-service と nagaya-oya で共通）。
 */

/** 1 行を聞く。hidden なら打った文字を出さない（パスワード・合言葉） */
export function ask(question: string, opts: { hidden?: boolean; def?: string } = {}): Promise<string> {
  const { stdin, stdout } = process
  const prompt = `${question}${opts.def ? `（空なら ${opts.def}）` : ''}: `
  return new Promise((done, fail) => {
    stdout.write(prompt)
    if (!stdin.isTTY) {
      // 端末でなければ、1 行読む
      let buf = ''
      const onData = (d: Buffer): void => {
        buf += d.toString('utf8')
        const i = buf.indexOf('\n')
        if (i < 0) return
        stdin.off('data', onData)
        stdin.pause()
        done(buf.slice(0, i).replace(/\r$/, '') || opts.def || '')
      }
      stdin.on('data', onData)
      stdin.resume()
      return
    }
    let value = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const onKey = (s: string): void => {
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onKey)
          stdout.write('\n')
          return done(value || opts.def || '')
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false)
          stdout.write('\n')
          return fail(new Error('やめました'))
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value) {
            value = [...value].slice(0, -1).join('')
            if (!opts.hidden) stdout.write('\b \b')
          }
          continue
        }
        value += ch
        if (!opts.hidden) stdout.write(ch)
      }
    }
    stdin.on('data', onKey)
  })
}
