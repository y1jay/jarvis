import { describe, expect, it } from 'vitest'
import { nextOccurrence, parseSchedule, whenLabel } from '../../src/main/schedparse'

// 2026-12-24 (목) 10:00 현지 시간
const NOW = new Date(2026, 11, 24, 10, 0, 0, 0)
const t = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi, 0, 0).getTime()
const add = (s: string) => {
  const r = parseSchedule(s, NOW)
  if (!r || r.action !== 'add') throw new Error(`추가로 해석되지 않음: ${s} → ${JSON.stringify(r)}`)
  return r.spec
}

describe('parseSchedule — 한 번 울리는 알림·타이머', () => {
  it('"10분 뒤에 알려줘" → 10분 뒤 알림', () => {
    const s = add('10분 뒤에 알려줘')
    expect(s.at).toBe(NOW.getTime() + 10 * 60_000)
    expect(s.kind).toBe('reminder')
    expect(s.repeat).toBeUndefined()
  })
  it('"30분 타이머" → 타이머', () => {
    const s = add('30분 타이머')
    expect(s.at).toBe(NOW.getTime() + 30 * 60_000)
    expect(s.timer).toBe(true)
  })
  it('"1시간 30분 뒤에 빨래 꺼내라고 알려줘" → 90분 뒤, 문구 보존', () => {
    const s = add('1시간 30분 뒤에 빨래 꺼내라고 알려줘')
    expect(s.at).toBe(NOW.getTime() + 90 * 60_000)
    expect(s.text).toContain('빨래')
    expect(s.kind).toBe('reminder')
  })
  it('"한 시간 반 뒤에 알려줘", "반 시간 뒤"', () => {
    expect(add('한 시간 반 뒤에 알려줘').at).toBe(NOW.getTime() + 90 * 60_000)
    expect(add('반 시간 뒤에 알려줘').at).toBe(NOW.getTime() + 30 * 60_000)
  })
  it('"3시간 뒤" 의 "3시"를 시각으로 오해하지 않는다', () => {
    expect(add('3시간 뒤에 알려줘').at).toBe(NOW.getTime() + 3 * 3600_000)
  })
  it('"10초 뒤에 알려줘"', () => {
    expect(add('10초 뒤에 알려줘').at).toBe(NOW.getTime() + 10_000)
  })
  it('"내일 오전 9시에 회의 알려줘"', () => {
    const s = add('내일 오전 9시에 회의 알려줘')
    expect(s.at).toBe(t(2026, 12, 25, 9, 0))
    expect(s.text).toBe('회의')
    expect(s.label).toBe('내일 오전 9시')
  })
  it('"오후 3시 30분에 약 먹으라고 알려줘" → 오늘 15:30', () => {
    const s = add('오후 3시 30분에 약 먹으라고 알려줘')
    expect(s.at).toBe(t(2026, 12, 24, 15, 30))
    expect(s.text).toContain('약')
  })
  it('오전/오후를 안 말하면 앞으로 올 가장 가까운 시각 ("5시에" → 17시)', () => {
    expect(add('5시에 알려줘').at).toBe(t(2026, 12, 24, 17, 0))
    expect(add('11시 반에 알려줘').at).toBe(t(2026, 12, 24, 11, 30))
  })
  it('이미 지난 시각이면 내일로 ("오전 9시에 알려줘")', () => {
    expect(add('오전 9시에 알려줘').at).toBe(t(2026, 12, 25, 9, 0))
  })
  it('"모레 저녁 7시", "12월 25일 오전 10시", "다음 주 월요일 오전 10시"', () => {
    expect(add('모레 저녁 7시에 약속 알려줘').at).toBe(t(2026, 12, 26, 19, 0))
    expect(add('12월 25일 오전 10시에 크리스마스 알려줘').at).toBe(t(2026, 12, 25, 10, 0))
    expect(add('다음 주 월요일 오전 10시에 회의 알려줘').at).toBe(t(2026, 12, 28, 10, 0))
  })
  it('"내일 아침에 알려줘" → 내일 08:00', () => {
    expect(add('내일 아침에 알려줘').at).toBe(t(2026, 12, 25, 8, 0))
  })
})

describe('parseSchedule — 반복', () => {
  it('"매일 오전 8시에 오늘 일정 정리해줘" → 매일, 시킬 일(prompt)', () => {
    const s = add('매일 오전 8시에 오늘 일정 정리해줘')
    expect(s.repeat).toEqual({ type: 'daily', hour: 8, minute: 0 })
    expect(s.at).toBe(t(2026, 12, 25, 8, 0))
    expect(s.kind).toBe('prompt')
    expect(s.text).toContain('일정')
  })
  it('"매주 월요일 오전 9시에 주간 보고 알려줘" → 다음 월요일', () => {
    const s = add('매주 월요일 오전 9시에 주간 보고 알려줘')
    expect(s.repeat).toEqual({ type: 'weekly', days: [1], hour: 9, minute: 0 })
    expect(s.at).toBe(t(2026, 12, 28, 9, 0))
    expect(s.kind).toBe('reminder')
  })
  it('"평일 오전 8시 30분에 출근 알려줘" → 월~금', () => {
    const s = add('평일 오전 8시 30분에 출근 알려줘')
    expect(s.repeat).toEqual({ type: 'weekly', days: [1, 2, 3, 4, 5], hour: 8, minute: 30 })
    expect(s.at).toBe(t(2026, 12, 25, 8, 30))
  })
  it('"매달 25일 오전 10시에 월급 확인 알려줘"', () => {
    const s = add('매달 25일 오전 10시에 월급 확인 알려줘')
    expect(s.repeat).toEqual({ type: 'monthly', day: 25, hour: 10, minute: 0 })
    expect(s.at).toBe(t(2026, 12, 25, 10, 0))
  })
  it('"30분마다 물 마시라고 알려줘" → 간격', () => {
    const s = add('30분마다 물 마시라고 알려줘')
    expect(s.repeat).toEqual({ type: 'interval', ms: 30 * 60_000 })
    expect(s.at).toBe(NOW.getTime() + 30 * 60_000)
    expect(s.text).toContain('물')
  })
  it('nextOccurrence: 31일 없는 달은 건너뛰고, 평일 반복은 주말을 건너뛴다', () => {
    expect(nextOccurrence({ type: 'monthly', day: 31, hour: 9, minute: 0 }, t(2026, 1, 31, 10, 0))).toBe(t(2026, 3, 31, 9, 0))
    // 금요일 저녁 이후 → 월요일
    expect(nextOccurrence({ type: 'weekly', days: [1, 2, 3, 4, 5], hour: 9, minute: 0 }, t(2026, 12, 25, 10, 0))).toBe(t(2026, 12, 28, 9, 0))
  })
})

describe('parseSchedule — 목록·취소', () => {
  it('목록', () => {
    expect(parseSchedule('타이머 목록 보여줘', NOW)).toEqual({ action: 'list' })
    expect(parseSchedule('예약된 작업 뭐 있어', NOW)).toEqual({ action: 'list' })
    expect(parseSchedule('알람 뭐 걸려 있어', NOW)).toEqual({ action: 'list' })
  })
  it('취소', () => {
    expect(parseSchedule('타이머 취소해줘', NOW)).toEqual({ action: 'cancel', target: 'last' })
    expect(parseSchedule('알람 다 취소해줘', NOW)).toEqual({ action: 'cancel', target: 'all' })
    expect(parseSchedule('회의 알림 취소해줘', NOW)).toEqual({ action: 'cancel', target: '회의' })
  })
})

describe('parseSchedule — 예약 말이 아닌 것은 null', () => {
  it.each(['오늘 날씨 알려줘', '지금 몇 시야', '크롬 열어줘', '3시에 회의 있어?', '비행기 예약 취소해줘', '이 코드 설명해줘', '매일 열심히 해', '타이머'])('%s', (s) => {
    expect(parseSchedule(s, NOW)).toBeNull()
  })
})

describe('whenLabel', () => {
  it('반복·오늘/내일 표기', () => {
    expect(whenLabel(t(2026, 12, 24, 15, 30), undefined, NOW.getTime())).toBe('오늘 오후 3시 30분')
    expect(whenLabel(t(2026, 12, 25, 9, 0), undefined, NOW.getTime())).toBe('내일 오전 9시')
    expect(whenLabel(0, { type: 'weekly', days: [1, 4], hour: 9, minute: 0 }, NOW.getTime())).toBe('매주 월·목요일 오전 9시')
    expect(whenLabel(0, { type: 'interval', ms: 90 * 60_000 }, NOW.getTime())).toBe('1시간 30분마다')
  })
})
