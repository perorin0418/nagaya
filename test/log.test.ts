import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { configureLog, describeError, logFile, logger } from '../src/main/log'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nagaya-log-'))
})
afterEach(() => {
  configureLog({ file: null })
  rmSync(dir, { recursive: true, force: true })
})

describe('ログ', () => {
  it('ファイルに、時刻・重さ・区分・本文を 1 行で書く（フォルダーがなければ作る）', () => {
    const file = join(dir, 'logs', 'a.log')
    configureLog({ file })
    logger('update').info('始めます')
    logger('remote').warn('切れました')
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n')
    expect(logFile()).toBe(file)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z INFO  \[update\] 始めます$/)
    expect(lines[1]).toMatch(/ WARN  \[remote\] 切れました$/)
  })

  it('エラーはスタック・code・原因（cause）を続く行に字下げして書く', () => {
    const file = join(dir, 'a.log')
    configureLog({ file })
    const cause = Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    logger('update').error('置き換えに失敗しました', new Error('app.asar の名前を変えられませんでした', { cause }))
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('ERROR [update] 置き換えに失敗しました\n    Error: app.asar の名前を変えられませんでした\n    ')
    expect(text).toContain('Caused by: Error: resource busy')
    expect(text).toContain('(code EBUSY)')
  })

  it('大きさを超えたら .1・.2 に送り、keep より古いものは消す', () => {
    const file = join(dir, 'a.log')
    configureLog({ file, maxBytes: 200, keep: 2 })
    const log = logger('x')
    for (let i = 0; i < 20; i++) log.info(`${i} ${'あ'.repeat(20)}`)
    expect(existsSync(`${file}.1`)).toBe(true)
    expect(existsSync(`${file}.2`)).toBe(true)
    expect(existsSync(`${file}.3`)).toBe(false)
    expect(readFileSync(file, 'utf8')).toContain('19 ')
  })

  it('describeError: Error でないものは文字列にする', () => {
    expect(describeError('だめ')).toBe('だめ')
    expect(describeError(42)).toBe('42')
  })
})
