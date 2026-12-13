/**
 * ひな形・定期の作業・案・返事のファイルを読み書きする（大家デーモンと nagaya-oya の承認のコマンドで共通）。
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml, stringify as toYaml } from 'yaml'
import { postResult } from './chat'
import { listNames, readJson, writeAtomic, writeJson, type OyaPaths } from './files'
import { OyaError, parseJob, parseTemplate, type Job, type Template } from './template'

export type ResultStatus = 'started' | 'done' | 'failed' | 'pending' | 'approved' | 'declined' | 'rejected' | 'sent' | 'expired'

export interface Result {
  id: string
  status: ResultStatus
  reason?: string
  session?: string
  tab?: string
  template?: string
  job?: string
  updated: string
  [k: string]: unknown
}

export interface Proposal {
  id: string
  kind: 'propose-job' | 'propose-template'
  name: string
  remove?: boolean
  reason: string
  created: string
  /** jobs/<名前>.yaml か templates/<名前>.yaml に書く中身 */
  body?: unknown
}

export interface Loaded<T> {
  items: Map<string, T>
  /** 読めなかったファイルと理由 */
  errors: { name: string; error: string }[]
}

function loadYamlDir<T>(dir: string, parse: (name: string, raw: unknown) => T): Loaded<T> {
  const items = new Map<string, T>()
  const errors: { name: string; error: string }[] = []
  for (const name of listNames(dir, '.yaml')) {
    try {
      items.set(name, parse(name, parseYaml(readFileSync(join(dir, `${name}.yaml`), 'utf8'))))
    } catch (e) {
      errors.push({ name, error: (e as Error).message })
    }
  }
  return { items, errors }
}

export class OyaStore {
  constructor(
    readonly paths: OyaPaths,
    private readonly now: () => Date = () => new Date(),
  ) {}

  templates(): Loaded<Template> {
    return loadYamlDir(this.paths.templates, parseTemplate)
  }

  jobs(): Loaded<Job> {
    return loadYamlDir(this.paths.jobs, parseJob)
  }

  // ---- 返事 ----

  resultPath(id: string): string {
    return join(this.paths.results, `${id}.json`)
  }

  readResult(id: string): Result | null {
    return readJson<Result>(this.resultPath(id))
  }

  writeResult(id: string, status: ResultStatus, extra: Omit<Partial<Result>, 'id' | 'status' | 'updated'> = {}): Result {
    const prev = this.readResult(id)
    const r: Result = { ...(prev ?? {}), ...extra, id, status, updated: this.now().toISOString() }
    if (status !== 'rejected' && status !== 'declined' && status !== 'failed' && status !== 'expired' && extra.reason === undefined) delete r.reason
    writeJson(this.resultPath(id), r)
    // チャットのスレッドから出た依頼なら、状態が変わったときに、そのスレッドに知らせを書く
    if (prev?.status !== status) {
      try {
        postResult(this.paths, r)
      } catch (e) {
        this.log(`スレッドに知らせを書けなかった: ${id}: ${(e as Error).message}`)
      }
    }
    return r
  }

  results(): Result[] {
    return listNames(this.paths.results, '.json')
      .map((id) => this.readResult(id))
      .filter((r): r is Result => r !== null)
  }

  // ---- 案 ----

  proposalPath(id: string): string {
    return join(this.paths.proposals, `${id}.yaml`)
  }

  proposalIds(): string[] {
    return listNames(this.paths.proposals, '.yaml')
  }

  readProposal(id: string): Proposal {
    const path = this.proposalPath(id)
    if (!existsSync(path)) throw new OyaError(`案が見つかりません: ${id}`)
    return parseYaml(readFileSync(path, 'utf8')) as Proposal
  }

  writeProposal(p: Proposal): void {
    writeAtomic(this.proposalPath(p.id), toYaml(p))
  }

  /** 今ある同じ名前のひな形・定期の作業のファイルの中身（なければ null） */
  currentText(p: Pick<Proposal, 'kind' | 'name'>): string | null {
    const dir = p.kind === 'propose-job' ? this.paths.jobs : this.paths.templates
    try {
      return readFileSync(join(dir, `${p.name}.yaml`), 'utf8')
    } catch {
      return null
    }
  }

  log(line: string): void {
    const at = this.now().toISOString()
    try {
      appendFileSync(join(this.paths.log, 'oya.log'), `${at} ${line}\n`)
    } catch {
      // ログが書けなくても止めない
    }
  }
}

export { toYaml }
