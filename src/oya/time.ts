/**
 * 時間の書き方（30m・2h・1d）と、定期の作業の時刻（cron と同じ 5 つの欄: 分 時 日 月 曜日）。
 * 時刻は、大家デーモンが動く PC の地方時で見る。
 */

/** 30・30s・10m・2h・1d を秒にする */
export function parseDuration(v: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(v.trim())
  if (!m) throw new Error(`時間の書き方が違います: ${v}`)
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? 's') as 's' | 'm' | 'h' | 'd']
}

export interface Cron {
  minute: Set<number>
  hour: Set<number>
  day: Set<number>
  month: Set<number>
  weekday: Set<number>
  /** 日と曜日の両方を絞ったか（cron と同じく、そのときはどちらかに合えばよい） */
  dayAndWeekday: boolean
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]

function field(s: string, [lo, hi]: [number, number]): Set<number> {
  const out = new Set<number>()
  for (const part of s.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!m) throw new Error(`時刻の書き方が違います: ${part}`)
    let from = lo
    let to = hi
    if (m[1] !== '*') {
      from = Number(m[2])
      to = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? hi : from
    }
    const step = m[4] !== undefined ? Number(m[4]) : 1
    if (from < lo || to > hi || from > to || step < 1) throw new Error(`時刻の範囲が違います: ${part}（${lo}〜${hi}）`)
    for (let i = from; i <= to; i += step) out.add(i)
  }
  return out
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error(`時刻は「分 時 日 月 曜日」の 5 つの欄で書いてください: ${expr}`)
  const [minute, hour, day, month, weekday] = parts.map((p, i) => field(p, RANGES[i]))
  // 曜日の 7 は日曜（0）と同じ
  if (weekday.has(7)) {
    weekday.delete(7)
    weekday.add(0)
  }
  return { minute, hour, day, month, weekday, dayAndWeekday: parts[2] !== '*' && parts[4] !== '*' }
}

export function cronMatches(c: Cron, d: Date): boolean {
  if (!c.minute.has(d.getMinutes()) || !c.hour.has(d.getHours()) || !c.month.has(d.getMonth() + 1)) return false
  const dayOk = c.day.has(d.getDate())
  const wdOk = c.weekday.has(d.getDay())
  return c.dayAndWeekday ? dayOk || wdOk : dayOk && wdOk
}

/** 1 日に何回動くかの目安として、いちばん短い間隔（分）。間隔が短すぎる案を断るのに使う */
export function minIntervalMinutes(c: Cron): number {
  const mins: number[] = []
  for (const h of [...c.hour].sort((a, b) => a - b)) for (const m of [...c.minute].sort((a, b) => a - b)) mins.push(h * 60 + m)
  if (mins.length <= 1) return 24 * 60
  let best = 24 * 60 - mins[mins.length - 1] + mins[0]
  for (let i = 1; i < mins.length; i++) best = Math.min(best, mins[i] - mins[i - 1])
  return best
}
