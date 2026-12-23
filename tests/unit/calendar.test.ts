import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CalendarService, dueAlerts, eventsBetween, parseAgendaIntent, speakAgenda, wallToEpoch } from '../../src/main/calendar'

const utc = (y: number, m: number, d: number, h = 0, mi = 0): number => Date.UTC(y, m - 1, d, h, mi)
const wrap = (...ev: string[]): string => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//KR', ...ev, 'END:VCALENDAR'].join('\r\n')
const ev = (...lines: string[]): string => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n')

describe('ICS 파싱', () => {
  it('UTC / TZID(서울) / 윈도우 시간대 이름 / 줄 접기·이스케이프', () => {
    const ics = wrap(
      ev('UID:a', 'DTSTART:20261225T010000Z', 'DTEND:20261225T020000Z', 'SUMMARY:UTC 회의'),
      ev('UID:b', 'DTSTART;TZID=Asia/Seoul:20261225T090000', 'DTEND;TZID=Asia/Seoul:20261225T100000', 'SUMMARY:서울 회의', 'LOCATION:강남 사무실'),
      ev('UID:c', 'DTSTART;TZID=Korea Standard Time:20261225T140000', 'DTEND;TZID=Korea Standard Time:20261225T150000', 'SUMMARY:아웃룩 회의'),
      ev('UID:d', 'DTSTART:20261225T030000Z', 'DTEND:20261225T040000Z', 'SUMMARY:쉼표\\, 세미콜론\\; 줄', ' 접기')
    )
    const r = eventsBetween(ics, utc(2026, 12, 24), utc(2026, 12, 27))
    const by = Object.fromEntries(r.map((e) => [e.uid, e]))
    expect(by.a.start).toBe(utc(2026, 12, 25, 1))
    expect(by.b.start).toBe(utc(2026, 12, 25, 0)) // 서울 09:00 = UTC 00:00
    expect(by.b.end).toBe(utc(2026, 12, 25, 1))
    expect(by.b.location).toBe('강남 사무실')
    expect(by.c.start).toBe(utc(2026, 12, 25, 5)) // 14:00 KST
    expect(by.d.summary).toBe('쉼표, 세미콜론; 줄접기')
    expect(r.map((e) => e.uid)).toEqual(['b', 'a', 'd', 'c']) // 시작 순
  })

  it('종일 일정(VALUE=DATE) — 끝 날짜는 포함하지 않는다', () => {
    const ics = wrap(ev('UID:x', 'DTSTART;VALUE=DATE:20261225', 'DTEND;VALUE=DATE:20261227', 'SUMMARY:휴가'))
    const L = (d: number): number => new Date(2026, 11, d).getTime()
    expect(eventsBetween(ics, L(24), L(25))).toHaveLength(0)
    const r = eventsBetween(ics, L(25), L(26))
    expect(r).toHaveLength(1)
    expect(r[0].allDay).toBe(true)
    expect(r[0].end).toBe(L(27))
    expect(eventsBetween(ics, L(26), L(27))).toHaveLength(1)
    expect(eventsBetween(ics, L(27), L(28))).toHaveLength(0)
  })

  it('취소된 일정은 제외', () => {
    const ics = wrap(ev('UID:x', 'DTSTART:20261225T010000Z', 'DTEND:20261225T020000Z', 'SUMMARY:취소됨', 'STATUS:CANCELLED'))
    expect(eventsBetween(ics, utc(2026, 12, 25), utc(2026, 12, 26))).toHaveLength(0)
  })

  it('구간 밖 일정은 제외', () => {
    const ics = wrap(ev('UID:x', 'DTSTART:20261225T010000Z', 'DTEND:20261225T020000Z', 'SUMMARY:s'))
    expect(eventsBetween(ics, utc(2026, 12, 26), utc(2026, 12, 27))).toHaveLength(0)
  })
})

describe('반복 일정 (RRULE)', () => {
  it('매주 월·수, COUNT, EXDATE 제외', () => {
    const ics = wrap(ev('UID:w', 'DTSTART;TZID=Asia/Seoul:20261221T100000', 'DTEND;TZID=Asia/Seoul:20261221T110000', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=5', 'EXDATE;TZID=Asia/Seoul:20261223T100000', 'SUMMARY:스탠드업'))
    // 12/21(월) 12/23(수, 제외) 12/28(월) 12/30(수) 1/4(월) → COUNT=5 에 제외분도 포함 → 5번째는 1/4
    const r = eventsBetween(ics, utc(2026, 12, 20), utc(2027, 1, 31))
    expect(r.map((e) => e.start)).toEqual([utc(2026, 12, 21, 1), utc(2026, 12, 28, 1), utc(2026, 12, 30, 1), utc(2027, 1, 4, 1)])
  })

  it('매일 + INTERVAL=2 + UNTIL', () => {
    const ics = wrap(ev('UID:d', 'DTSTART:20261201T000000Z', 'DTEND:20261201T010000Z', 'RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261209T235959Z', 'SUMMARY:약'))
    const r = eventsBetween(ics, utc(2026, 12, 1), utc(2026, 12, 31))
    expect(r.map((e) => new Date(e.start).getUTCDate())).toEqual([1, 3, 5, 7, 9])
  })

  it('매월 첫째 월요일 / 마지막 금요일 / 매월 15일', () => {
    const first = wrap(ev('UID:m1', 'DTSTART:20261102T000000Z', 'DTEND:20261102T010000Z', 'RRULE:FREQ=MONTHLY;BYDAY=1MO', 'SUMMARY:첫 월'))
    expect(eventsBetween(first, utc(2026, 12, 1), utc(2027, 1, 31)).map((e) => new Date(e.start).toISOString().slice(0, 10))).toEqual(['2026-12-07', '2027-01-04'])
    const last = wrap(ev('UID:m2', 'DTSTART:20261030T000000Z', 'DTEND:20261030T010000Z', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR', 'SUMMARY:마지막 금'))
    expect(eventsBetween(last, utc(2026, 12, 1), utc(2027, 1, 31)).map((e) => new Date(e.start).toISOString().slice(0, 10))).toEqual(['2026-12-25', '2027-01-29'])
    const d15 = wrap(ev('UID:m3', 'DTSTART:20260115T000000Z', 'DTEND:20260115T010000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=15', 'SUMMARY:급여'))
    expect(eventsBetween(d15, utc(2026, 12, 1), utc(2027, 1, 31)).map((e) => new Date(e.start).toISOString().slice(0, 10))).toEqual(['2026-12-15', '2027-01-15'])
  })

  it('매년 종일 일정 (생일)', () => {
    const ics = wrap(ev('UID:y', 'DTSTART;VALUE=DATE:20200105', 'DTEND;VALUE=DATE:20200106', 'RRULE:FREQ=YEARLY', 'SUMMARY:생일'))
    const r = eventsBetween(ics, new Date(2027, 0, 1).getTime(), new Date(2027, 0, 31).getTime())
    expect(r).toHaveLength(1)
    expect(r[0].start).toBe(new Date(2027, 0, 5).getTime())
  })

  it('수정된 한 회차(RECURRENCE-ID)는 원래 회차를 대체한다', () => {
    const ics = wrap(
      ev('UID:o', 'DTSTART:20261221T010000Z', 'DTEND:20261221T020000Z', 'RRULE:FREQ=WEEKLY;COUNT=3', 'SUMMARY:정기'),
      ev('UID:o', 'RECURRENCE-ID:20261228T010000Z', 'DTSTART:20261228T060000Z', 'DTEND:20261228T070000Z', 'SUMMARY:정기(시간 변경)')
    )
    const r = eventsBetween(ics, utc(2026, 12, 20), utc(2027, 1, 31))
    expect(r.map((e) => [e.summary, e.start])).toEqual([
      ['정기', utc(2026, 12, 21, 1)],
      ['정기(시간 변경)', utc(2026, 12, 28, 6)],
      ['정기', utc(2027, 1, 4, 1)]
    ])
  })

  it('서머타임: 뉴욕 매주 09:00 은 서머타임 시작 뒤 UTC 가 1시간 당겨진다', () => {
    const ics = wrap(ev('UID:n', 'DTSTART;TZID=America/New_York:20260302T090000', 'DTEND;TZID=America/New_York:20260302T100000', 'RRULE:FREQ=WEEKLY;COUNT=2', 'SUMMARY:NY'))
    const r = eventsBetween(ics, utc(2026, 3, 1), utc(2026, 3, 20))
    expect(r.map((e) => e.start)).toEqual([utc(2026, 3, 2, 14), utc(2026, 3, 9, 13)])
    expect(wallToEpoch({ y: 2026, m: 3, d: 9, h: 9, mi: 0, s: 0 }, 'America/New_York')).toBe(utc(2026, 3, 9, 13))
  })

  it('끝없는 반복도 구간만큼만 펼친다 (폭주 방지)', () => {
    const ics = wrap(ev('UID:inf', 'DTSTART:20000101T000000Z', 'DTEND:20000101T010000Z', 'RRULE:FREQ=DAILY', 'SUMMARY:매일'))
    const t0 = Date.now()
    expect(eventsBetween(ics, utc(2026, 12, 24), utc(2026, 12, 27)).length).toBe(3)
    expect(Date.now() - t0).toBeLessThan(2000)
  })
})

describe('CalendarService', () => {
  const ics = wrap(ev('UID:s', 'DTSTART:20261225T010000Z', 'DTEND:20261225T020000Z', 'SUMMARY:서비스 일정'))
  it('주소(webcal→https)와 파일을 함께 읽고, 한쪽이 실패해도 나머지를 보여 준다. 5분 캐시', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jarvis-cal-'))
    const file = join(dir, 'x.ics')
    writeFileSync(file, wrap(ev('UID:f', 'DTSTART:20261225T030000Z', 'DTEND:20261225T040000Z', 'SUMMARY:파일 일정')))
    const urls: string[] = []
    const f = (async (u: string) => {
      urls.push(u)
      if (u.includes('bad')) return new Response('no', { status: 404 })
      return new Response(ics, { status: 200 })
    }) as unknown as typeof fetch
    let now = 1000
    const svc = new CalendarService(() => [{ name: '구글', url: 'webcal://calendar.example/ok.ics' }, { name: '파일', url: file }, { name: '깨짐', url: 'https://calendar.example/bad.ics' }], f, 5 * 60_000, () => now)
    const r = await svc.events(utc(2026, 12, 25), utc(2026, 12, 26))
    expect(r.events.map((e) => e.summary)).toEqual(['서비스 일정', '파일 일정'])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatch(/깨짐.*404/)
    expect(urls[0]).toBe('https://calendar.example/ok.ics')
    const n = urls.length
    await svc.events(utc(2026, 12, 25), utc(2026, 12, 26))
    expect(urls.length).toBe(n + 1) // 성공한 주소는 캐시, 실패한 주소만 다시 시도
    now += 6 * 60_000
    await svc.events(utc(2026, 12, 25), utc(2026, 12, 26))
    expect(urls.length).toBe(n + 3)
  })
  it('iCal 이 아닌 응답은 오류', async () => {
    const svc = new CalendarService(() => [{ name: 'x', url: 'https://a.example/x' }], (async () => new Response('<html>로그인</html>')) as unknown as typeof fetch)
    expect((await svc.events(0, 1)).errors[0]).toMatch(/iCal/)
  })
})

describe('말로 묻기', () => {
  const NOW = new Date(2026, 11, 24, 10, 0) // 목
  const L = (m: number, d: number): number => new Date(2026, m - 1, d).getTime()
  it('범위 해석', () => {
    expect(parseAgendaIntent('오늘 일정 알려줘', NOW)).toMatchObject({ from: L(12, 24), to: L(12, 25), label: '오늘' })
    expect(parseAgendaIntent('내일 일정 뭐 있어', NOW)).toMatchObject({ from: L(12, 25), to: L(12, 26) })
    expect(parseAgendaIntent('이번 주 일정 알려줘', NOW)).toMatchObject({ from: L(12, 21), to: L(12, 28) })
    expect(parseAgendaIntent('다음 주 일정 보여줘', NOW)).toMatchObject({ from: L(12, 28), to: L(1 + 12, 4) })
    expect(parseAgendaIntent('다음 일정 언제야', NOW)?.next).toBe(true)
    expect(parseAgendaIntent('일정 알려줘', NOW)?.label).toBe('오늘')
  })
  it('일정 추가·수정·연결 요청이나 관계없는 말은 null', () => {
    for (const s of ['내일 3시에 회의 일정 추가해줘', '일정 삭제해줘', '캘린더 연결해줘', '오늘 날씨 알려줘', '이 코드 일정 관리 모듈 설명해줘 길게 길게 길게 길게 길게 길게']) expect(parseAgendaIntent(s, NOW)).toBeNull()
  })
  it('읽어 주는 문장', () => {
    const e = [
      { uid: '2', summary: '휴가', start: L(12, 24), end: L(12, 25), allDay: true },
      { uid: '1', summary: '회의', start: new Date(2026, 11, 24, 14, 30).getTime(), end: new Date(2026, 11, 24, 15, 30).getTime(), allDay: false, location: '3층' }
    ]
    const i = parseAgendaIntent('오늘 일정', NOW)!
    expect(speakAgenda(e, i, NOW.getTime())).toBe('오늘 일정은 2건이에요. 종일 휴가, 오후 2시 30분 회의 (3층).')
    expect(speakAgenda([], i)).toBe('오늘 일정은 없어요.')
    expect(speakAgenda(e, parseAgendaIntent('다음 일정 알려줘', NOW)!, NOW.getTime())).toBe('다음 일정은 12월 24일 목요일 종일 휴가입니다.')
  })
  it('dueAlerts: 곧 시작하고 아직 안 알린 일정만, 종일 일정 제외', () => {
    const now = 1_000_000
    const events = [
      { uid: 'a', summary: 'a', start: now + 5 * 60_000, end: now + 9e6, allDay: false },
      { uid: 'b', summary: 'b', start: now + 30 * 60_000, end: now + 9e6, allDay: false },
      { uid: 'c', summary: 'c', start: now + 60_000, end: now + 9e6, allDay: true },
      { uid: 'd', summary: 'd', start: now - 60_000, end: now + 9e6, allDay: false }
    ]
    const done = new Set<string>()
    expect(dueAlerts(events, now, 10 * 60_000, done).map((e) => e.uid)).toEqual(['a'])
    done.add(`a|${events[0].start}`)
    expect(dueAlerts(events, now, 10 * 60_000, done)).toEqual([])
  })
})
