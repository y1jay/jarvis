// 캘린더 읽기 — 구글·네이버·아웃룩·애플 캘린더가 모두 주는 "비공개 iCal 주소"(ICS 구독)나 .ics 파일을 읽는다.
// OAuth 앱 등록이 필요 없고, 읽기 전용이다 (일정 추가·수정은 하지 않는다).
import { readFileSync } from 'node:fs'

export interface CalEvent {
  uid: string
  summary: string
  start: number
  end: number
  allDay: boolean
  location?: string
}

// ── ICS 파싱 ────────────────────────────────────────────────
interface Prop {
  name: string
  params: Record<string, string>
  value: string
}

/** 줄 이어붙이기(RFC 5545: 다음 줄이 공백/탭으로 시작하면 이어진 줄) + 속성 분해 */
export function parseLines(ics: string): Prop[] {
  const raw = ics.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '').split('\n')
  const out: Prop[] = []
  for (const line of raw) {
    if (!line.trim()) continue
    // 따옴표 안의 ':' 는 건너뛰고 첫 ':' 에서 나눈다
    let q = false
    let idx = -1
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') q = !q
      else if (line[i] === ':' && !q) {
        idx = i
        break
      }
    }
    if (idx < 0) continue
    const head = line.slice(0, idx)
    const value = line.slice(idx + 1)
    const [name, ...ps] = head.split(';')
    const params: Record<string, string> = {}
    for (const p of ps) {
      const eq = p.indexOf('=')
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '')
    }
    out.push({ name: name.toUpperCase(), params, value })
  }
  return out
}

const unescapeText = (s: string): string => s.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\')

/** 윈도우(아웃룩) 시간대 이름 → IANA */
const WIN_TZ: Record<string, string> = {
  'Korea Standard Time': 'Asia/Seoul',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'China Standard Time': 'Asia/Shanghai',
  'Pacific Standard Time': 'America/Los_Angeles',
  'Mountain Standard Time': 'America/Denver',
  'Central Standard Time': 'America/Chicago',
  'Eastern Standard Time': 'America/New_York',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'UTC': 'UTC'
}

function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function tzOffsetMs(epoch: number, tz: string): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(new Date(epoch))) if (x.type !== 'literal') p[x.type] = parseInt(x.value, 10)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(epoch / 1000) * 1000
}

export interface Wall {
  y: number
  m: number
  d: number
  h: number
  mi: number
  s: number
}
/** 'UTC' | 'local' | IANA 시간대 */
export type Zone = string

/** 그 시간대의 벽시계 시각 → epoch (서머타임 경계 포함) */
export function wallToEpoch(w: Wall, zone: Zone): number {
  if (zone === 'UTC') return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s)
  if (zone === 'local') return new Date(w.y, w.m - 1, w.d, w.h, w.mi, w.s).getTime()
  const guess = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s)
  let t = guess - tzOffsetMs(guess, zone)
  t = guess - tzOffsetMs(t, zone)
  return t
}

interface DateVal {
  wall: Wall
  zone: Zone
  allDay: boolean
}

function parseDate(p: Prop): DateVal | null {
  const v = p.value.trim()
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v)
  if (m) return { wall: { y: +m[1], m: +m[2], d: +m[3], h: 0, mi: 0, s: 0 }, zone: 'local', allDay: true }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v)
  if (!m) return null
  const wall = { y: +m[1], m: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] }
  if (m[7]) return { wall, zone: 'UTC', allDay: false }
  const tzid = p.params.TZID
  if (tzid) {
    const iana = WIN_TZ[tzid] ?? tzid
    if (validTz(iana)) return { wall, zone: iana, allDay: false }
  }
  return { wall, zone: 'local', allDay: false }
}

// ── 반복 규칙 ──────────────────────────────────────────────
interface Rule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval: number
  count?: number
  until?: number
  byday: Array<{ n?: number; d: number }>
  bymonthday: number[]
  bymonth: number[]
  wkst: number
}
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

function parseRule(v: string): Rule | null {
  const kv: Record<string, string> = {}
  for (const part of v.split(';')) {
    const [k, val] = part.split('=')
    if (k && val) kv[k.toUpperCase()] = val
  }
  const freq = kv.FREQ as Rule['freq']
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return null
  let until: number | undefined
  if (kv.UNTIL) {
    const d = parseDate({ name: 'UNTIL', params: {}, value: kv.UNTIL.length === 8 ? kv.UNTIL : kv.UNTIL })
    if (d) until = d.allDay ? wallToEpoch({ ...d.wall, h: 23, mi: 59, s: 59 }, 'local') : wallToEpoch(d.wall, d.zone)
  }
  const byday = (kv.BYDAY ?? '')
    .split(',')
    .filter(Boolean)
    .map((x) => {
      const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(x)
      return m ? { n: m[1] ? parseInt(m[1], 10) : undefined, d: WD.indexOf(m[2]) } : { d: -1 }
    })
    .filter((x) => x.d >= 0)
  return {
    freq,
    interval: Math.max(1, parseInt(kv.INTERVAL ?? '1', 10) || 1),
    count: kv.COUNT ? parseInt(kv.COUNT, 10) : undefined,
    until,
    byday,
    bymonthday: (kv.BYMONTHDAY ?? '').split(',').filter(Boolean).map(Number),
    bymonth: (kv.BYMONTH ?? '').split(',').filter(Boolean).map(Number),
    wkst: Math.max(0, WD.indexOf(kv.WKST ?? 'MO'))
  }
}

const dim = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate()
const dow = (y: number, m: number, d: number): number => new Date(Date.UTC(y, m - 1, d)).getUTCDay()
const addDays = (y: number, m: number, d: number, n: number): { y: number; m: number; d: number } => {
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}

/** 한 달 안에서 BYDAY(예: 첫째 월요일, 마지막 금요일) 에 해당하는 날들 */
function monthDays(y: number, m: number, byday: Rule['byday']): number[] {
  const out: number[] = []
  const n = dim(y, m)
  for (const b of byday) {
    const all: number[] = []
    for (let d = 1; d <= n; d++) if (dow(y, m, d) === b.d) all.push(d)
    if (b.n === undefined) out.push(...all)
    else {
      const pick = b.n > 0 ? all[b.n - 1] : all[all.length + b.n]
      if (pick) out.push(pick)
    }
  }
  return out
}

const MAX_ITER = 4000

/** 반복 규칙을 펼쳐 [from, to] 안에 시작하는 날짜(벽시계) 목록을 만든다 */
function expandDates(start: Wall, rule: Rule, toEpochLimit: (w: Wall) => number, from: number, to: number): Wall[] {
  const out: Wall[] = []
  let count = 0
  const push = (y: number, m: number, d: number): boolean => {
    const w = { ...start, y, m, d }
    const t = toEpochLimit(w)
    if (t < toEpochLimit(start)) return true
    if (rule.until !== undefined && t > rule.until) return false
    count++
    if (rule.count !== undefined && count > rule.count) return false
    if (t > to) return false
    out.push(w)
    return true
  }
  const monthOk = (m: number): boolean => !rule.bymonth.length || rule.bymonth.includes(m)
  // COUNT 가 없으면 조회 구간 근처로 건너뛴다 (몇 년 전에 시작한 반복 일정도 바로 찾도록). 긴 일정을 위해 두 주기 앞에서 시작
  let k0 = 0
  if (rule.count === undefined) {
    const s0 = toEpochLimit(start)
    if (from > s0) {
      const dayMs = 86400_000
      if (rule.freq === 'DAILY') k0 = Math.floor((from - s0) / (dayMs * rule.interval))
      else if (rule.freq === 'WEEKLY') k0 = Math.floor((from - s0) / (7 * dayMs * rule.interval))
      else {
        const f = new Date(from)
        const months = (f.getUTCFullYear() - start.y) * 12 + (f.getUTCMonth() + 1 - start.m)
        k0 = rule.freq === 'MONTHLY' ? Math.floor(months / rule.interval) : Math.floor(months / 12 / rule.interval)
      }
      k0 = Math.max(0, k0 - 2)
    }
  }
  for (let k = k0, iter = 0; iter < MAX_ITER; k++, iter++) {
    if (rule.freq === 'DAILY') {
      const dt = addDays(start.y, start.m, start.d, k * rule.interval)
      if (!monthOk(dt.m)) continue
      if (rule.byday.length && !rule.byday.some((b) => b.d === dow(dt.y, dt.m, dt.d))) continue
      if (rule.bymonthday.length && !rule.bymonthday.includes(dt.d)) continue
      if (!push(dt.y, dt.m, dt.d)) break
    } else if (rule.freq === 'WEEKLY') {
      const sd = dow(start.y, start.m, start.d)
      const back = (sd - rule.wkst + 7) % 7
      const ws = addDays(start.y, start.m, start.d, -back + k * rule.interval * 7)
      const days = rule.byday.length ? rule.byday.map((b) => b.d) : [sd]
      const cands = days.map((d) => addDays(ws.y, ws.m, ws.d, (d - rule.wkst + 7) % 7)).sort((a, b) => Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d))
      let stop = false
      for (const c of cands) {
        if (!monthOk(c.m)) continue
        if (!push(c.y, c.m, c.d)) stop = true
      }
      if (stop) break
    } else if (rule.freq === 'MONTHLY') {
      const mm = start.m - 1 + k * rule.interval
      const y = start.y + Math.floor(mm / 12)
      const m = (((mm % 12) + 12) % 12) + 1
      if (!monthOk(m)) continue
      let days: number[]
      if (rule.bymonthday.length) days = rule.bymonthday.map((d) => (d < 0 ? dim(y, m) + d + 1 : d))
      else if (rule.byday.length) days = monthDays(y, m, rule.byday)
      else days = [start.d]
      days = [...new Set(days.filter((d) => d >= 1 && d <= dim(y, m)))].sort((a, b) => a - b)
      let stop = false
      for (const d of days) if (!push(y, m, d)) stop = true
      if (stop) break
    } else {
      const y = start.y + k * rule.interval
      const months = rule.bymonth.length ? rule.bymonth : [start.m]
      let stop = false
      for (const m of [...months].sort((a, b) => a - b)) {
        let days: number[]
        if (rule.bymonthday.length) days = rule.bymonthday.map((d) => (d < 0 ? dim(y, m) + d + 1 : d))
        else if (rule.byday.length) days = monthDays(y, m, rule.byday)
        else days = [start.d]
        for (const d of [...new Set(days.filter((x) => x >= 1 && x <= dim(y, m)))].sort((a, b) => a - b)) if (!push(y, m, d)) stop = true
      }
      if (stop) break
    }
  }
  return out
}

// ── 일정 만들기 ────────────────────────────────────────────
interface RawEvent {
  uid: string
  summary: string
  location?: string
  start: DateVal
  end?: DateVal
  durationMs?: number
  rule?: Rule
  exdates: number[]
  recurrenceId?: number
  cancelled: boolean
}

function parseDuration(v: string): number | undefined {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim())
  if (!m) return undefined
  const sec = (+(m[2] ?? 0) * 7 * 24 + +(m[3] ?? 0) * 24 + +(m[4] ?? 0)) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)
  return (m[1] === '-' ? -1 : 1) * sec * 1000
}

function rawEvents(ics: string): RawEvent[] {
  const props = parseLines(ics)
  const out: RawEvent[] = []
  let cur: Prop[] | null = null
  for (const p of props) {
    if (p.name === 'BEGIN' && p.value === 'VEVENT') cur = []
    else if (p.name === 'END' && p.value === 'VEVENT' && cur) {
      const get = (n: string): Prop | undefined => cur!.find((x) => x.name === n)
      const ds = get('DTSTART')
      const start = ds && parseDate(ds)
      if (start) {
        const de = get('DTEND')
        const dur = get('DURATION')
        const rr = get('RRULE')
        const rid = get('RECURRENCE-ID')
        const ridv = rid && parseDate(rid)
        out.push({
          uid: get('UID')?.value ?? `${out.length}`,
          summary: unescapeText(get('SUMMARY')?.value ?? '(제목 없음)'),
          location: get('LOCATION')?.value ? unescapeText(get('LOCATION')!.value) : undefined,
          start,
          end: (de && parseDate(de)) || undefined,
          durationMs: dur ? parseDuration(dur.value) : undefined,
          rule: rr ? (parseRule(rr.value) ?? undefined) : undefined,
          exdates: cur
            .filter((x) => x.name === 'EXDATE')
            .flatMap((x) => x.value.split(',').map((v) => parseDate({ ...x, value: v })))
            .filter((x): x is DateVal => !!x)
            .map((x) => wallToEpoch(x.wall, x.zone)),
          recurrenceId: ridv ? wallToEpoch(ridv.wall, ridv.zone) : undefined,
          cancelled: /CANCELLED/i.test(get('STATUS')?.value ?? '')
        })
      }
      cur = null
    } else if (cur) cur.push(p)
  }
  return out
}

/** ICS 텍스트 → [from, to] 와 겹치는 일정들 (반복 일정은 펼침, 취소·예외 반영). 시작 순 */
export function eventsBetween(ics: string, from: number, to: number): CalEvent[] {
  const raws = rawEvents(ics)
  const overrides = new Set(raws.filter((r) => r.recurrenceId !== undefined).map((r) => `${r.uid}|${r.recurrenceId}`))
  const out: CalEvent[] = []
  const make = (r: RawEvent, startEpoch: number, startWall: Wall): CalEvent => {
    let end: number
    if (r.start.allDay) {
      const days = r.end ? Math.max(1, Math.round((Date.UTC(r.end.wall.y, r.end.wall.m - 1, r.end.wall.d) - Date.UTC(r.start.wall.y, r.start.wall.m - 1, r.start.wall.d)) / 86400_000)) : 1
      const e = addDays(startWall.y, startWall.m, startWall.d, days)
      end = wallToEpoch({ ...startWall, ...e }, 'local')
    } else if (r.end) end = startEpoch + (wallToEpoch(r.end.wall, r.end.zone) - wallToEpoch(r.start.wall, r.start.zone))
    else end = startEpoch + (r.durationMs ?? 0)
    return { uid: r.uid, summary: r.summary, start: startEpoch, end, allDay: r.start.allDay, location: r.location }
  }
  for (const r of raws) {
    if (r.cancelled) continue
    const zone = r.start.zone
    if (!r.rule) {
      const s = wallToEpoch(r.start.wall, zone)
      const e = make(r, s, r.start.wall)
      if (e.end > from && e.start < to || (e.end === e.start && e.start >= from && e.start < to)) out.push(e)
      continue
    }
    const startEpochOf = (w: Wall): number => wallToEpoch(w, zone)
    // 겹침 판정을 위해 앞쪽 하루 여유 (진행 중인 긴 일정)
    const dates = expandDates(r.start.wall, r.rule, startEpochOf, from, to)
    for (const w of dates) {
      const s = startEpochOf(w)
      if (r.exdates.includes(s) || overrides.has(`${r.uid}|${s}`)) continue
      const e = make(r, s, w)
      if (e.end > from && e.start < to) out.push(e)
    }
  }
  return out.sort((a, b) => a.start - b.start || a.summary.localeCompare(b.summary))
}

// ── 가져오기 ───────────────────────────────────────────────
export interface CalSource {
  name: string
  /** https(또는 webcal) 주소 또는 로컬 .ics 경로 */
  url: string
}

export function normalizeSourceUrl(u: string): string {
  const t = u.trim().replace(/^webcal:\/\//i, 'https://')
  return t
}

export function isIcsUrl(u: string): boolean {
  return /^https:\/\//i.test(u) || /^webcal:\/\//i.test(u)
}

export class CalendarService {
  private cache = new Map<string, { at: number; text: string }>()
  constructor(
    private readonly sources: () => CalSource[],
    private readonly f: typeof fetch = fetch,
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now
  ) {}

  private async load(src: CalSource): Promise<string> {
    const c = this.cache.get(src.url)
    if (c && this.now() - c.at < this.ttlMs) return c.text
    let text: string
    if (isIcsUrl(src.url)) {
      const r = await this.f(normalizeSourceUrl(src.url), { signal: AbortSignal.timeout(20_000), redirect: 'follow' })
      if (!r.ok) throw new Error(`캘린더를 가져오지 못했습니다 (${r.status})`)
      text = await r.text()
    } else text = readFileSync(src.url, 'utf8')
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('캘린더 형식(iCal)이 아닙니다. 주소를 다시 확인해 주세요.')
    this.cache.set(src.url, { at: this.now(), text })
    return text
  }

  clear(): void {
    this.cache.clear()
  }

  /** 연결 점검: 받아 와서 이름과 앞으로 30일 일정 수를 돌려준다 (실패하면 예외) */
  async probe(src: CalSource, now: number = this.now()): Promise<{ name?: string; count: number }> {
    this.cache.delete(src.url)
    const text = await this.load(src)
    const name = parseLines(text).find((p) => p.name === 'X-WR-CALNAME')?.value
    return { name: name ? unescapeText(name) : undefined, count: eventsBetween(text, now, now + 30 * 86400_000).length }
  }

  /** 모든 캘린더의 일정을 합쳐서. 하나가 실패해도 나머지는 보여준다 */
  async events(from: number, to: number): Promise<{ events: CalEvent[]; errors: string[] }> {
    const events: CalEvent[] = []
    const errors: string[] = []
    for (const s of this.sources()) {
      try {
        events.push(...eventsBetween(await this.load(s), from, to))
      } catch (e) {
        errors.push(`${s.name}: ${(e as Error).message}`)
      }
    }
    return { events: events.sort((a, b) => a.start - b.start), errors }
  }
}

// ── 말로 묻기 ──────────────────────────────────────────────
export interface AgendaIntent {
  from: number
  to: number
  label: string
  /** "다음 일정" — 가장 가까운 하나만 */
  next?: boolean
}

const dayStart = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** "오늘 일정 알려줘" / "내일 뭐 있어" / "이번 주 일정" / "다음 일정" — 일정 추가·수정 요청은 null */
export function parseAgendaIntent(text: string, now: Date = new Date()): AgendaIntent | null {
  const t = text.trim().replace(/[.!?]+$/, '')
  if (t.length > 30) return null
  const about = /(일정|스케줄|캘린더|달력|약속)/.test(t) || /(오늘|내일|모레).{0,6}(뭐\s*있|뭐\s*해|할\s*일)/.test(t)
  if (!about) return null
  if (/(추가|등록|잡아|만들|넣어|삭제|지워|취소|옮겨|바꿔|수정|변경|연결|연동|로그인|설정)/.test(t)) return null
  // 코드·파일 같은 다른 대상의 "일정 관리" 이야기는 캘린더 질문이 아니다
  if (/(코드|모듈|함수|파일|프로젝트|개발|구현|설명|분석|리뷰|앱|서버)/.test(t)) return null
  if (!/(알려|뭐|있|보여|확인|읽어|말해|어때|어떻게|몇|언제|\?)/.test(text) && t.length > 12) return null
  const base = dayStart(now)
  const D = 86400_000
  if (/다음\s*(일정|약속)|가장\s*가까운|곧\s*있는/.test(t)) return { from: now.getTime(), to: base + 14 * D, label: '다음 일정', next: true }
  if (/다음\s*주/.test(t)) {
    const toMon = ((8 - now.getDay()) % 7) || 7
    return { from: base + toMon * D, to: base + (toMon + 7) * D, label: '다음 주' }
  }
  if (/이번\s*주|금주/.test(t)) {
    const sinceMon = (now.getDay() + 6) % 7
    return { from: base - sinceMon * D, to: base - sinceMon * D + 7 * D, label: '이번 주' }
  }
  if (/이번\s*달|이달/.test(t)) return { from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(), to: new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime(), label: '이번 달' }
  if (/모레/.test(t)) return { from: base + 2 * D, to: base + 3 * D, label: '모레' }
  if (/내일/.test(t)) return { from: base + D, to: base + 2 * D, label: '내일' }
  return { from: base, to: base + D, label: '오늘' }
}

function clock(ms: number): string {
  const d = new Date(ms)
  const h = d.getHours()
  const m = d.getMinutes()
  return `${h < 12 ? '오전' : '오후'} ${h % 12 === 0 ? 12 : h % 12}시${m ? ` ${m}분` : ''}`
}

/** 일정 목록 → 소리 내어 읽기 좋은 문장 */
export function speakAgenda(events: CalEvent[], intent: AgendaIntent, now: number = Date.now()): string {
  let list = events
  if (intent.next) list = events.filter((e) => e.end > now).slice(0, 1)
  if (!list.length) return intent.next ? '앞으로 2주 안에 잡힌 일정이 없어요.' : `${intent.label} 일정은 없어요.`
  const days = ['일', '월', '화', '수', '목', '금', '토']
  const multiDay = intent.to - intent.from > 86400_000 * 1.5
  const line = (e: CalEvent): string => {
    const d = new Date(e.start)
    const when = e.allDay ? `${multiDay || intent.next ? `${d.getMonth() + 1}월 ${d.getDate()}일 ${days[d.getDay()]}요일 ` : ''}종일` : `${multiDay || intent.next ? `${d.getMonth() + 1}월 ${d.getDate()}일 ${days[d.getDay()]}요일 ` : ''}${clock(e.start)}`
    return `${when} ${e.summary}${e.location ? ` (${e.location})` : ''}`
  }
  if (intent.next) return `다음 일정은 ${line(list[0])}입니다.`
  const shown = list.slice(0, 8)
  return `${intent.label} 일정은 ${list.length}건이에요. ${shown.map(line).join(', ')}${list.length > shown.length ? ` 외 ${list.length - shown.length}건` : ''}.`
}

/** 곧 시작하는 일정 (알림용): [now, now+lead] 안에 시작하고 아직 알리지 않은 것 */
export function dueAlerts(events: CalEvent[], now: number, leadMs: number, alerted: Set<string>): CalEvent[] {
  return events.filter((e) => !e.allDay && e.start > now && e.start - now <= leadMs && !alerted.has(`${e.uid}|${e.start}`))
}
