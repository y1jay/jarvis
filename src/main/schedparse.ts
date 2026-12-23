// 예약·타이머·알림 말 해석 (AI 없이, 순수 함수) — "10분 뒤에 알려줘", "내일 아침 9시에 회의", "매일 오전 8시에 일정 정리해줘"
// 시각은 모두 이 컴퓨터의 현지 시간 기준.

export type Repeat =
  | { type: 'daily'; hour: number; minute: number }
  | { type: 'weekly'; days: number[]; hour: number; minute: number }
  | { type: 'monthly'; day: number; hour: number; minute: number }
  | { type: 'interval'; ms: number }

export interface ScheduleSpec {
  /** 처음 울릴 시각 (epoch ms) */
  at: number
  repeat?: Repeat
  /** reminder: 알려주기만, prompt: 그 시각에 JARVIS 가 시킨 일을 처리 */
  kind: 'reminder' | 'prompt'
  /** 알림 문구 또는 시킬 일 */
  text: string
  /** "10분 타이머" 처럼 길이만 정한 타이머 */
  timer?: boolean
  /** 사람이 읽는 시각 ("내일 오전 9시") */
  label: string
}

export type ScheduleIntent =
  | { action: 'add'; spec: ScheduleSpec }
  | { action: 'list' }
  | { action: 'cancel'; target: 'all' | 'last' | string }

const KNUM: Record<string, number> = { 한: 1, 하나: 1, 두: 2, 둘: 2, 세: 3, 셋: 3, 네: 4, 넷: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10, 열한: 11, 열두: 12 }
const KNUM_RE = '(?:\\d+|열두|열한|열|아홉|여덟|일곱|여섯|다섯|넷|네|셋|세|둘|두|하나|한)'
const DAYS = ['일', '월', '화', '수', '목', '금', '토']

const toNum = (s: string): number => (/^\d+$/.test(s) ? parseInt(s, 10) : (KNUM[s] ?? NaN))

function at(base: Date, dayOffset: number, hour: number, minute: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hour, minute, 0, 0)
}

/** 반복 규칙에서 after 보다 뒤(엄격히)인 가장 가까운 시각 */
export function nextOccurrence(r: Repeat, after: number): number {
  const base = new Date(after)
  if (r.type === 'interval') return after + r.ms
  if (r.type === 'daily') {
    for (let d = 0; d <= 1; d++) {
      const c = at(base, d, r.hour, r.minute).getTime()
      if (c > after) return c
    }
  }
  if (r.type === 'weekly') {
    for (let d = 0; d <= 7; d++) {
      const c = at(base, d, r.hour, r.minute)
      if (c.getTime() > after && r.days.includes(c.getDay())) return c.getTime()
    }
  }
  if (r.type === 'monthly') {
    for (let m = 0; m <= 13; m++) {
      const c = new Date(base.getFullYear(), base.getMonth() + m, r.day, r.hour, r.minute, 0, 0)
      // 31일 같은 날이 없는 달은 건너뛴다 (다음 달로 밀리지 않게)
      if (c.getDate() === r.day && c.getTime() > after) return c.getTime()
    }
  }
  return after + 24 * 3600_000
}

function clock(h: number, m: number): string {
  const ap = h < 12 ? '오전' : '오후'
  const hh = h % 12 === 0 ? 12 : h % 12
  return `${ap} ${hh}시${m ? ` ${m}분` : ''}`
}

export function durationLabel(ms: number): string {
  const s = Math.round(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const parts: string[] = []
  if (h) parts.push(`${h}시간`)
  if (m) parts.push(`${m}분`)
  if (sec && !h) parts.push(`${sec}초`)
  return parts.join(' ') || '0초'
}

/** 사람이 읽는 "언제" */
export function whenLabel(atMs: number, repeat: Repeat | undefined, now: number): string {
  const d = new Date(atMs)
  const t = clock(d.getHours(), d.getMinutes())
  if (repeat) {
    if (repeat.type === 'daily') return `매일 ${clock(repeat.hour, repeat.minute)}`
    if (repeat.type === 'weekly') {
      const days = repeat.days.length === 5 && !repeat.days.includes(0) && !repeat.days.includes(6) ? '평일' : repeat.days.map((x) => DAYS[x]).join('·') + '요일'
      return `매주 ${days} ${clock(repeat.hour, repeat.minute)}`
    }
    if (repeat.type === 'monthly') return `매달 ${repeat.day}일 ${clock(repeat.hour, repeat.minute)}`
    return `${durationLabel(repeat.ms)}마다`
  }
  const n = new Date(now)
  const dayDiff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()) / 86400_000)
  const day = dayDiff === 0 ? '오늘' : dayDiff === 1 ? '내일' : dayDiff === 2 ? '모레' : `${d.getMonth() + 1}월 ${d.getDate()}일`
  return `${day} ${t}`
}

interface TimeOfDay {
  hour: number
  minute: number
  explicitMeridiem: boolean
  span: [number, number]
}

const PART_DEFAULT: Record<string, number> = { 새벽: 6, 아침: 8, 점심: 12, 저녁: 18, 밤: 21 }

function findTimeOfDay(t: string): TimeOfDay | null {
  if (/자정/.test(t)) {
    const m = /자정/.exec(t)!
    return { hour: 0, minute: 0, explicitMeridiem: true, span: [m.index, m.index + 2] }
  }
  if (/정오/.test(t)) {
    const m = /정오/.exec(t)!
    return { hour: 12, minute: 0, explicitMeridiem: true, span: [m.index, m.index + 2] }
  }
  const re = new RegExp(`(오전|오후|아침|점심|저녁|밤|새벽)?\\s*(${KNUM_RE})\\s*시(?!간)(?:\\s*(?:(\\d{1,2})\\s*분|(반)))?`)
  const m = re.exec(t)
  if (m) {
    let h = toNum(m[2])
    if (!Number.isFinite(h) || h > 24) return null
    const min = m[4] ? 30 : m[3] ? parseInt(m[3], 10) : 0
    if (min > 59) return null
    const part = m[1]
    let explicit = false
    if (part) {
      explicit = true
      if ((part === '오후' || part === '저녁' || part === '밤') && h < 12) h += 12
      // 밤 12시 = 자정
      if (part === '밤' && h === 12) h = 0
      if ((part === '오전' || part === '아침' || part === '새벽') && h === 12) h = 0
    }
    return { hour: h % 24, minute: min, explicitMeridiem: explicit, span: [m.index, m.index + m[0].length] }
  }
  // 시각 없이 때만 ("내일 아침에")
  const p = /(새벽|아침|점심|저녁|밤)(?!\s*(?:\d|한|두|세|네))/.exec(t)
  if (p && /(내일|모레|오늘|매일|매주|매달|평일)/.test(t)) return { hour: PART_DEFAULT[p[1]], minute: 0, explicitMeridiem: true, span: [p.index, p.index + p[0].length] }
  return null
}

interface DayPick {
  /** 오늘 기준 며칠 뒤 (정해졌을 때) */
  offset?: number
  /** 달·일 (예: 12월 25일) */
  date?: { month: number; day: number }
  span: [number, number]
}

function findDay(t: string, now: Date): DayPick | null {
  let m = /(오늘|내일|모레|글피)/.exec(t)
  if (m) return { offset: { 오늘: 0, 내일: 1, 모레: 2, 글피: 3 }[m[1]], span: [m.index, m.index + m[0].length] }
  m = /(이번|다음|담)\s*주\s*([월화수목금토일])요일/.exec(t)
  if (m) {
    const want = DAYS.indexOf(m[2])
    const cur = now.getDay()
    // 이번 주 = 오늘 이후의 그 요일 (지났으면 다음 주 — 말하는 사람은 앞으로 올 날을 뜻한다), 다음 주 = 다음 주 월~일 안의 그 요일
    let off = (want - cur + 7) % 7
    if (m[1] !== '이번') {
      const toNextMon = ((8 - cur) % 7) || 7
      off = toNextMon + ((want + 6) % 7)
    }
    return { offset: off, span: [m.index, m.index + m[0].length] }
  }
  m = /(\d{1,2})\s*월\s*(\d{1,2})\s*일/.exec(t)
  if (m) return { date: { month: parseInt(m[1], 10), day: parseInt(m[2], 10) }, span: [m.index, m.index + m[0].length] }
  m = /(?<![\d월])(\d{1,2})\s*일(?!\s*(?:마다|간격))/.exec(t)
  if (m && !/(매달|매월)/.test(t)) return { date: { month: now.getMonth() + 1, day: parseInt(m[1], 10) }, span: [m.index, m.index + m[0].length] }
  m = /([월화수목금토일])요일/.exec(t)
  if (m && !/(매주|마다)/.test(t)) {
    const off = (DAYS.indexOf(m[1]) - now.getDay() + 7) % 7
    return { offset: off, span: [m.index, m.index + m[0].length] }
  }
  return null
}

interface Duration {
  ms: number
  span: [number, number]
}

function findDuration(t: string): Duration | null {
  // "1시간 30분", "한 시간 반", "30분", "90초"
  const re = new RegExp(`(?:(${KNUM_RE})\\s*시간(?:\\s*(반))?)?\\s*(?:(${KNUM_RE})\\s*분)?\\s*(?:(${KNUM_RE})\\s*초)?`, 'g')
  let best: Duration | null = null
  for (const m of t.matchAll(re)) {
    if (!m[0].trim()) continue
    const h = m[1] ? toNum(m[1]) : 0
    const min = m[3] ? toNum(m[3]) : 0
    const sec = m[4] ? toNum(m[4]) : 0
    if ([h, min, sec].some((x) => !Number.isFinite(x))) continue
    const ms = ((h * 60 + min + (m[2] ? 30 : 0)) * 60 + sec) * 1000
    if (ms <= 0) continue
    // "반 시간"
    const idx = m.index ?? 0
    const start = idx + (m[0].length - m[0].trimStart().length)
    const cand = { ms, span: [start, idx + m[0].trimEnd().length] as [number, number] }
    if (!best || cand.span[1] - cand.span[0] > best.span[1] - best.span[0]) best = cand
  }
  if (!best && /반\s*시간/.test(t)) {
    const m = /반\s*시간/.exec(t)!
    best = { ms: 30 * 60_000, span: [m.index, m.index + m[0].length] }
  }
  return best
}

const WORK_VERB = /(정리|요약|분석|검색|찾아|확인|보내|전송|조회|작성|읽어|열어|실행|돌려|빌드|배포|커밋|푸시|테스트|브리핑|가져와|써\s*줘|만들어|올려|백업)/
const REMIND_TAIL = /(라고|이라고)?\s*(알려\s*줘|알려\s*주세요|알려|알림(?:\s*(?:해|줘|좀))?|알람(?:\s*(?:해|줘|좀|맞춰))?(?:\s*줘)?|깨워\s*줘?|리마인드(?:\s*해?\s*줘)?|상기\s*시켜\s*줘?|말해\s*줘|말해|불러\s*줘|울려\s*줘|맞춰\s*줘|맞춰|해\s*줘|해줘|해\s*주세요|줘)\s*[.!]*$/

function cleanText(t: string): string {
  let s = t
    .replace(/^((자비스|jarvis)[,\s]*|그럼\s+|이제\s+|지금\s+|일단\s+|좀\s+)+/i, '')
    .replace(/(타이머|알람|알림|리마인더)\s*(를|을)?\s*(맞춰|설정|걸어|등록|예약)?\s*(줘|해\s*줘|해줘|해|주세요)?\s*[.!]*$/, '')
    .replace(REMIND_TAIL, '')
    .replace(/\s+/g, ' ')
    .trim()
  s = s.replace(/^(에는|에서는|에|부터|까지|동안|마다|간격으로|간격|뒤에|후에|뒤|후|이따가|있다가)\s*/g, '').replace(/\s*(에|에는|까지|동안|마다|뒤에|후에)$/g, '').trim()
  s = s.replace(/^(를|을|이|가|은|는|도)\s+/, '').replace(/^(이?라고|하라고)\s*/, '').trim()
  return s
}

/**
 * "10분 뒤에 알려줘" / "30분 타이머" / "내일 오전 9시에 회의 알려줘" / "매일 오전 8시에 오늘 일정 정리해줘" / "5분마다 물 마시라고 알려줘"
 * 예약·타이머 말이 아니면 null.
 */
export function parseSchedule(text: string, nowDate: Date = new Date()): ScheduleIntent | null {
  const raw = text.trim().replace(/[.!?]+$/, '')
  const t = raw.replace(/^((자비스|jarvis)[,\s]*)+/i, '').trim()
  if (!t || t.length > 120) return null
  const now = nowDate.getTime()

  const subject = /(타이머|알람|알림|리마인더|예약\s*(?:작업|된|목록|한\s*거|한\s*것))/
  const hasSubject = subject.test(t)

  // ── 취소 ──
  if (hasSubject && /(취소|지워|삭제|없애|그만|꺼\s*줘|꺼줘|꺼$|해제|멈춰)/.test(t) && t.length <= 40 && !/(설정|화면|소리|볼륨|켜)/.test(t)) {
    if (/(전부|다\s|다$|모두|싹|전체)/.test(t)) return { action: 'cancel', target: 'all' }
    const q = t.replace(subject, ' ').replace(/(취소|지워|삭제|없애|그만|꺼\s*줘|꺼줘|꺼|해제|멈춰|해\s*줘|해줘|줘|주세요|하지\s*마|좀|을|를|은|는|이|가|\s)+/g, ' ').trim()
    return { action: 'cancel', target: q || 'last' }
  }

  // ── 목록 ──
  if (hasSubject && /(목록|뭐\s*있|뭐\s*걸|있어|있나|얼마나\s*남|남았|보여|알려\s*줘|확인|리스트|몇\s*개)/.test(t) && !findTimeOfDay(t) && !findDuration(t.replace(/\d+\s*(분|시간|초)\s*(뒤|후)/, '')) ) {
    if (!/(몇\s*시|뒤에|후에|마다)/.test(t)) return { action: 'list' }
  }
  if (/^(남은\s*시간|타이머\s*얼마나\s*남|알람\s*언제)/.test(t)) return { action: 'list' }

  // ── 추가 ──
  const hasTrigger = /(알려|알림|알람|타이머|깨워|리마인드|상기|뒤에|후에|이따가|있다가|마다|매일|매주|매달|매월|평일|말해\s*줘|울려|부탁)/.test(t)
  if (!hasTrigger) return null

  // 반복
  let repeat: Repeat | undefined
  const intervalM = new RegExp(`(${KNUM_RE})\\s*(분|시간)\\s*(?:마다|간격)`).exec(t)
  const hasDaily = /(매일|날마다|하루마다|매일매일)/.test(t)
  const weekdayWords = [...t.matchAll(/([월화수목금토일])\s*요일/g)].map((x) => DAYS.indexOf(x[1]))
  const hasWeekly = /(매주|주마다|마다\s*[월화수목금토일]요일)/.test(t) || (weekdayWords.length > 0 && /(마다|매)/.test(t))
  const hasWeekdays = /(평일|월\s*[~\-–]\s*금)/.test(t)
  const monthlyM = /(?:매달|매월|달마다)\s*(\d{1,2})\s*일/.exec(t)

  const tod = findTimeOfDay(t)
  const day = findDay(t, nowDate)

  if (intervalM) {
    const n = toNum(intervalM[1])
    if (!Number.isFinite(n) || n <= 0) return null
    const ms = n * (intervalM[2] === '시간' ? 3600_000 : 60_000)
    if (ms < 60_000) return null
    repeat = { type: 'interval', ms }
  }

  let firstAt: number | null = null
  let textSpans: Array<[number, number]> = []
  let timer = false

  if (repeat?.type === 'interval') {
    firstAt = now + repeat.ms
    textSpans.push(intervalM!.index !== undefined ? [intervalM!.index, intervalM!.index + intervalM![0].length] : [0, 0])
  } else if (hasDaily || hasWeekly || hasWeekdays || monthlyM) {
    if (!tod) return null
    if (monthlyM) repeat = { type: 'monthly', day: parseInt(monthlyM[1], 10), hour: tod.hour, minute: tod.minute }
    else if (hasWeekdays && !weekdayWords.length) repeat = { type: 'weekly', days: [1, 2, 3, 4, 5], hour: tod.hour, minute: tod.minute }
    else if (hasWeekly || weekdayWords.length) repeat = { type: 'weekly', days: weekdayWords.length ? [...new Set(weekdayWords)].sort() : [nowDate.getDay()], hour: tod.hour, minute: tod.minute }
    else repeat = { type: 'daily', hour: tod.hour, minute: tod.minute }
    firstAt = nextOccurrence(repeat, now)
    textSpans.push(tod.span)
  } else {
    // 한 번만: "N분 뒤" / 절대 시각
    const dur = findDuration(t)
    const relWord = /(뒤|(?<!오)후|있다가|이따가|지나면)/.test(t)
    if (dur && (relWord || /타이머/.test(t)) && !(tod && !relWord && !/타이머/.test(t))) {
      firstAt = now + dur.ms
      textSpans.push(dur.span)
      timer = /타이머/.test(t)
    } else if (tod) {
      let base = at(nowDate, 0, tod.hour, tod.minute)
      if (day?.offset !== undefined) base = at(nowDate, day.offset, tod.hour, tod.minute)
      else if (day?.date) {
        let y = nowDate.getFullYear()
        let c = new Date(y, day.date.month - 1, day.date.day, tod.hour, tod.minute)
        if (c.getTime() <= now) c = new Date(++y, day.date.month - 1, day.date.day, tod.hour, tod.minute)
        base = c
      }
      // 오전/오후를 안 말했으면 (1~12시): 날짜를 정했다면 낮 시간대로, 안 정했다면 가장 가까운 앞으로 올 시각
      if (!tod.explicitMeridiem && tod.hour >= 1 && tod.hour <= 12) {
        const h12 = tod.hour % 12
        const cands = [h12, h12 + 12].map((h) => (day?.offset !== undefined ? at(nowDate, day.offset, h, tod.minute) : day?.date ? new Date(base.getFullYear(), day.date.month - 1, day.date.day, h, tod.minute) : at(nowDate, 0, h, tod.minute)))
        if (day) base = tod.hour >= 1 && tod.hour <= 6 ? cands[1] : cands[0] > new Date(now) || tod.hour >= 7 ? cands[0] : cands[1]
        else {
          const future = cands.filter((c) => c.getTime() > now)
          base = future.length ? future[0] : new Date(cands[0].getTime() + 86400_000)
        }
      }
      // 이미 지난 시각이면 (날짜를 안 말했을 때만) 내일로
      if (base.getTime() <= now && !day) base = new Date(base.getTime() + 86400_000)
      if (base.getTime() <= now) return null
      firstAt = base.getTime()
      textSpans.push(tod.span)
      if (day) textSpans.push(day.span)
    } else if (/타이머/.test(t)) {
      return null
    } else {
      return null
    }
  }
  if (firstAt === null || firstAt <= now - 1000) return null

  // 문구: 시간 표현을 걷어낸 나머지
  const spans = textSpans.filter((s) => s[1] > s[0]).sort((a, b) => b[0] - a[0])
  let body = t
  for (const [a, b] of spans) body = body.slice(0, a) + ' ' + body.slice(b)
  body = body
    .replace(/(오늘|내일|모레|글피|매일|매주|매달|매월|평일|날마다|하루마다|이따가|있다가|뒤에|(?<!오)후에|뒤|(?<!오)후|타이머|알람|알림|리마인더)/g, ' ')
    .replace(/(이번|다음|담)\s*주\s*[월화수목금토일]요일/g, ' ')
    .replace(/[월화수목금토일]\s*요일(마다)?/g, ' ')
    .replace(/(오전|오후|아침|점심|저녁|밤|새벽)(?=\s|에|$)/g, ' ')
    .replace(/\s+/g, ' ')
  const content = cleanText(body)

  const prompt = !timer && WORK_VERB.test(content) && !/(라고\s*(알려|말해))/.test(t)
  const spec: ScheduleSpec = {
    at: firstAt,
    repeat,
    kind: prompt ? 'prompt' : 'reminder',
    text: content,
    timer: timer || undefined,
    label: repeat ? whenLabel(firstAt, repeat, now) : timer || (!tod && !day) ? `${durationLabel(firstAt - now)} 뒤 (${clock(new Date(firstAt).getHours(), new Date(firstAt).getMinutes())})` : whenLabel(firstAt, undefined, now)
  }
  // 알릴 말도, 시킬 일도 없는 타이머가 아닌 요청은 예약 말이 아님 ("매일" 만 말한 경우 등)
  if (!spec.text && !timer && !/(알려|알림|알람|깨워|리마인드|상기|울려)/.test(t)) return null
  return { action: 'add', spec }
}
