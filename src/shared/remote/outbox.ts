/**
 * 送るメッセージを少し溜めてから、まとめて発行する。
 * AppSync Events の発行は 1 回につき最大 5 件・1.2 MB、1 接続あたり毎秒 25 回までなので、
 * 件数・大きさ・回数をその内側に収める。発行は 1 つずつ順に行う（順番を崩さないため）
 */
import { byteLength, MAX_EVENTS_PER_PUBLISH } from './protocol'

export interface OutboxOptions {
  /**
   * 続けて来たときに、まとめるために待つ時間。
   * 混んでいない（直前の発行から 1000 / maxPerSecond ミリ秒以上たっている）ときは待たずに送る（入力の遅延を減らすため）
   */
  batchMs?: number
  /** 毎秒の発行の上限 */
  maxPerSecond?: number
  /** 1 回の発行の大きさの上限（バイト） */
  maxPublishBytes?: number
  /** 直前のメッセージに続けられるならまとめたものを返す（できなければ null） */
  merge?: (prev: object, next: object) => object | null
  /** 送る直前に、メッセージを仕上げる（連番を振るなど。送る順に呼ばれる） */
  prepare?: (msg: object) => object
  onError?: (e: Error, dropped: number) => void
}

export class Outbox {
  private queue: object[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private busy = false
  private sent: number[] = []
  private readonly batchMs: number
  private readonly gapMs: number
  private readonly maxPerSecond: number
  private readonly maxPublishBytes: number

  constructor(
    private readonly publish: (events: object[]) => Promise<void>,
    private readonly opts: OutboxOptions = {},
    private readonly now: () => number = Date.now,
  ) {
    this.batchMs = opts.batchMs ?? 50
    this.maxPerSecond = opts.maxPerSecond ?? 20
    this.gapMs = Math.ceil(1000 / this.maxPerSecond)
    this.maxPublishBytes = opts.maxPublishBytes ?? 1_000_000
  }

  /** 溜まっている件数 */
  get size(): number {
    return this.queue.length
  }

  push(msg: object): void {
    const last = this.queue[this.queue.length - 1]
    const merged = last && this.opts.merge ? this.opts.merge(last, msg) : null
    if (merged) this.queue[this.queue.length - 1] = merged
    else this.queue.push(msg)
    const lastSent = this.sent[this.sent.length - 1]
    const idle = !this.busy && (lastSent === undefined || this.now() - lastSent >= this.gapMs)
    this.schedule(idle ? 0 : this.batchMs)
  }

  /** 溜まっているものを捨てる */
  clear(): void {
    this.queue = []
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private schedule(delay: number): void {
    if (this.timer || this.busy) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.pump()
    }, delay)
  }

  /** 毎秒の上限まで送ったなら、次に送れるまでの時間 */
  private waitForRate(): number {
    const t = this.now()
    this.sent = this.sent.filter((s) => t - s < 1000)
    if (this.sent.length < this.maxPerSecond) return 0
    return 1000 - (t - this.sent[0]) + 1
  }

  private take(): object[] {
    const batch: object[] = []
    let bytes = 0
    while (this.queue.length && batch.length < MAX_EVENTS_PER_PUBLISH) {
      const b = byteLength(JSON.stringify(this.queue[0])) + 8
      if (batch.length && bytes + b > this.maxPublishBytes) break
      const msg = this.queue.shift()!
      batch.push(this.opts.prepare ? this.opts.prepare(msg) : msg)
      bytes += b
    }
    return batch
  }

  private async pump(): Promise<void> {
    if (this.busy || !this.queue.length) return
    const wait = this.waitForRate()
    if (wait > 0) return this.schedule(wait)
    this.busy = true
    const batch = this.take()
    this.sent.push(this.now())
    try {
      await this.publish(batch)
    } catch (e) {
      this.opts.onError?.(e as Error, batch.length)
    } finally {
      this.busy = false
    }
    if (this.queue.length) this.schedule(this.gapMs)
  }
}
