/**
 * 案の承認と却下（人がホストで nagaya-oya approve・reject を打つ。docs/oya.md の「案と承認」）。
 * 承認は、案の中身をもう一度確かめてから、templates/<名前>.yaml か jobs/<名前>.yaml に書く。
 */
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomic } from './files'
import { OyaStore, toYaml, type Proposal } from './store'
import { OyaError, parseJob, parseTemplate } from './template'

export interface ProposalView extends Proposal {
  /** 今ある同じ名前のファイルの中身（なければ null） */
  current: string | null
  /** 承認したときに書く中身（消す案なら null） */
  next: string | null
}

export function listProposals(store: OyaStore): ProposalView[] {
  return store.proposalIds().map((id) => showProposal(store, id))
}

export function showProposal(store: OyaStore, id: string): ProposalView {
  const p = store.readProposal(id)
  return { ...p, current: store.currentText(p), next: p.remove ? null : toYaml(p.body) }
}

/** 処理し終えた案を done/proposals/ に移す */
function archive(store: OyaStore, id: string): void {
  const dir = join(store.paths.done, 'proposals')
  mkdirSync(dir, { recursive: true })
  renameSync(store.proposalPath(id), join(dir, `${id}.yaml`))
}

export function approveProposal(store: OyaStore, id: string): string {
  const p = store.readProposal(id)
  const dir = p.kind === 'propose-job' ? store.paths.jobs : store.paths.templates
  const file = join(dir, `${p.name}.yaml`)
  let what: string
  if (p.kind === 'propose-job' && p.remove) {
    rmSync(file, { force: true })
    what = `定期の作業 ${p.name} を消しました`
  } else {
    // 案のファイルはホストにしかないが、承認の前にもう一度形を確かめる
    if (p.kind === 'propose-job') parseJob(p.name, p.body)
    else if (p.kind === 'propose-template') parseTemplate(p.name, p.body)
    else throw new OyaError(`知らない種類の案です: ${String(p.kind)}`)
    mkdirSync(dir, { recursive: true })
    writeAtomic(file, `# 案 ${p.id} を承認して書いた（${new Date().toISOString()}）\n${toYaml(p.body)}`)
    what = `${p.kind === 'propose-job' ? '定期の作業' : 'ひな形'} ${p.name} を書きました（${file}）`
  }
  archive(store, id)
  store.writeResult(id, 'approved', { kind: p.kind, name: p.name })
  store.log(`承認した: ${id}: ${what}`)
  return what
}

export function rejectProposal(store: OyaStore, id: string, reason: string): void {
  const p = store.readProposal(id)
  archive(store, id)
  store.writeResult(id, 'declined', { kind: p.kind, name: p.name, reason: reason || '理由は書かれていません' })
  store.log(`断った（人）: ${id}${reason ? `: ${reason}` : ''}`)
}
