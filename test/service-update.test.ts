import { describe, expect, it } from 'vitest'
import { parseRequest, parseResult, pickPackage } from '../src/cli/serviceUpdate'
import type { ReleaseInfo } from '../src/shared/version'

const ID = '0123456789abcdef0123456789abcdef'

describe('parseRequest（依頼のファイルから ID だけを読む）', () => {
  it('ID を読む', () => {
    expect(parseRequest(JSON.stringify({ id: ID }))).toBe(ID)
  })

  it('形の違う ID・JSON でないもの・ほかの値は読まない', () => {
    expect(parseRequest(JSON.stringify({ id: '../../etc/passwd' }))).toBeNull()
    expect(parseRequest(JSON.stringify({ id: ID.toUpperCase() }))).toBeNull()
    expect(parseRequest('root:x:0:0:root:/root:/bin/bash')).toBeNull()
    expect(parseRequest('null')).toBeNull()
    expect(parseRequest(JSON.stringify({ version: '9.9.9' }))).toBeNull()
  })
})

describe('parseResult（root の側が書いた結果を読む）', () => {
  it('結果を読む', () => {
    expect(parseResult(JSON.stringify({ id: ID, ok: true, version: '2.3.0', message: '2.3.0 を入れました' }))).toEqual({
      id: ID,
      ok: true,
      version: '2.3.0',
      message: '2.3.0 を入れました',
    })
  })

  it('壊れたものは読まない', () => {
    expect(parseResult('{')).toBeNull()
    expect(parseResult(JSON.stringify({ id: ID, ok: 'yes', message: '' }))).toBeNull()
  })
})

describe('pickPackage（入れ方に合う添付を選ぶ）', () => {
  const rpm = { name: 'nagaya-service-2.3.0-1.x86_64.rpm', url: 'u', size: 1, sha256: 'ab'.repeat(32) }
  const deb = { name: 'nagaya-service_2.3.0-1_amd64.deb', url: 'u', size: 1, sha256: null }
  const release: ReleaseInfo = { version: '2.3.0', url: 'p', winZip: null, serviceRpm: rpm, serviceDeb: deb }

  it('rpm なら rpm を選ぶ', () => {
    expect(pickPackage(release, 'rpm')).toBe(rpm)
  })

  it('SHA-256 のないものは使わない', () => {
    expect(pickPackage(release, 'deb')).toBeNull()
  })
})
