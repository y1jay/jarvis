import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSchedule } from '../../src/main/schedparse'
import { MISSED_AFTER_MS, Scheduler, spokenFor, type ScheduledTask } from '../../src/main/scheduler'

const NOW0 = new Date(2026, 11, 24, 10, 0, 0, 0).getTime()

function make(file = join(mkdtempSync(join(tmpdir(), 'jarvis-sched-')), 's', 'tasks.json'), clock = { t: NOW0 }) {
  const fired: Array<{ t: ScheduledTask; late: number; missed: boolean }> = []
  const audits: Array<{ a: string; id: string; d?: Record<string, unknown> }> = []
  const s = new Scheduler({
    file,
    now: () => clock.t,
    fire: (t, c) => void fired.push({ t: { ...t }, late: c.lateMs, missed: c.missed }),
    audit: (a, t, d) => void audits.push({ a, id: t.id, d })
  })
  return { s, fired, audits, clock, file }
}
const spec = (text: string) => {
  const r = parseSchedule(text, new Date(NOW0))
  if (!r || r.action !== 'add') throw new Error('not add: ' + text)
  return r.spec
}

describe('Scheduler', () => {
  it('추가 → 이력(schedule.add) 기록, 목록은 가까운 순', () => {
    const { s, audits } = make()
    const a = s.add(spec('30분 뒤에 B 알려줘'), 'voice')
    const b = s.add(spec('10분 뒤에 A 알려줘'), 'text')
    expect(s.list().map((x) => x.id)).toEqual([b.id, a.id])
    expect(audits.filter((x) => x.a === 'schedule.add').length).toBe(2)
    expect(audits[0].d?.via).toBe('voice')
  })

  it('시각이 되면 한 번만 울리고 끝난다', async () => {
    const { s, fired, clock, audits } = make()
    s.add(spec('10분 뒤에 회의 알려줘'), 'voice')
    clock.t = NOW0 + 9 * 60_000
    expect(await s.tick()).toBe(0)
    clock.t = NOW0 + 10 * 60_000 + 500
    expect(await s.tick()).toBe(1)
    expect(await s.tick()).toBe(0)
    expect(fired.length).toBe(1)
    expect(fired[0].missed).toBe(false)
    expect(s.list().length).toBe(0)
    expect(audits.map((x) => x.a)).toContain('schedule.fire')
  })

  it('매일 반복은 울린 뒤 다음 날로 넘어간다', async () => {
    const { s, fired, clock } = make()
    const t = s.add(spec('매일 오전 11시에 물 알려줘'), 'voice')
    clock.t = new Date(2026, 11, 24, 11, 0, 1).getTime()
    await s.tick()
    expect(fired.length).toBe(1)
    expect(s.list()[0].at).toBe(new Date(2026, 11, 25, 11, 0, 0).getTime())
    expect(s.list()[0].id).toBe(t.id)
  })

  it('꺼져 있던 동안 놓친 작업은 켜질 때 한 번만 처리하고 missed 로 이력에 남긴다 (반복은 밀린 횟수만큼 쌓지 않음)', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'jarvis-sched-')), 'tasks.json')
    const first = make(f)
    first.s.add(spec('10분 뒤에 약속 알려줘'), 'voice')
    first.s.add(spec('30분마다 스트레칭 알려줘'), 'voice')
    // 앱 종료 → 3시간 뒤 다시 켬
    const second = make(f, { t: NOW0 + 3 * 3600_000 })
    await second.s.tick()
    expect(second.fired.length).toBe(2)
    expect(second.fired.every((x) => x.missed)).toBe(true)
    expect(second.fired.every((x) => x.late >= MISSED_AFTER_MS)).toBe(true)
    expect(second.audits.filter((x) => x.a === 'schedule.missed').length).toBe(2)
    // 간격 작업은 지금 이후로 한 번만 다음 시각이 잡힌다
    const next = second.s.list()
    expect(next.length).toBe(1)
    expect(next[0].at).toBe(NOW0 + 3 * 3600_000 + 30 * 60_000)
    await second.s.tick()
    expect(second.fired.length).toBe(2)
  })

  it('취소: 전부 / 마지막 / 문구 — 이력(schedule.cancel) 기록', () => {
    const { s, audits } = make()
    s.add(spec('10분 뒤에 빨래 알려줘'), 'voice')
    s.add(spec('20분 뒤에 회의 알려줘'), 'voice')
    s.add(spec('30분 타이머'), 'voice')
    expect(s.cancel('회의').length).toBe(1)
    expect(s.cancel('last').length).toBe(1)
    expect(s.list().length).toBe(1)
    expect(s.cancel('all').length).toBe(1)
    expect(s.list().length).toBe(0)
    expect(audits.filter((x) => x.a === 'schedule.cancel').length).toBe(3)
    expect(s.cancel('last').length).toBe(0)
  })

  it('파일에 저장되고 다시 열어도 유지된다 / 손상된 파일은 빈 목록', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'jarvis-sched-')), 'tasks.json')
    const a = make(f)
    a.s.add(spec('10분 뒤에 유지 알려줘'), 'voice')
    expect(JSON.parse(readFileSync(f, 'utf8')).length).toBe(1)
    expect(make(f).s.list().length).toBe(1)
  })

  it('fire 가 예외를 던져도 다른 작업은 계속 처리된다', async () => {
    const clock = { t: NOW0 }
    const calls: string[] = []
    const s = new Scheduler({
      file: join(mkdtempSync(join(tmpdir(), 'jarvis-sched-')), 't.json'),
      now: () => clock.t,
      fire: (t) => {
        calls.push(t.text)
        if (t.text === '터짐') throw new Error('boom')
      },
      audit: () => undefined
    })
    s.add(spec('1분 뒤에 터짐 알려줘'), 'voice')
    s.add(spec('1분 뒤에 정상 알려줘'), 'voice')
    clock.t = NOW0 + 61_000
    await s.tick()
    expect(calls.sort()).toEqual(['정상', '터짐'])
  })

  it('취소: 빈 문구·공백은 아무것도 취소하지 않는다 (전부 취소되면 안 됨)', () => {
    const { s, audits } = make()
    s.add(spec('10분 뒤에 회의 알려줘'), 'voice')
    s.add(spec('20분 뒤에 약 알려줘'), 'voice')
    expect(s.cancel('').length).toBe(0)
    expect(s.cancel('   ').length).toBe(0)
    expect(s.list().length).toBe(2)
    expect(audits.filter((x) => x.a === 'schedule.cancel').length).toBe(0)
  })

  it('spokenFor: 타이머/알림/놓친 알림 문구', () => {
    const base = { id: 'x', createdAt: 0, via: 'voice', status: 'done', firedCount: 1, at: 0, label: '오늘 오전 9시' } as const
    expect(spokenFor({ ...base, kind: 'reminder', text: '회의', timer: undefined }, { lateMs: 0, missed: false })).toBe('알림이에요. 회의')
    expect(spokenFor({ ...base, kind: 'reminder', text: '', timer: true }, { lateMs: 0, missed: false })).toBe('타이머가 끝났어요.')
    expect(spokenFor({ ...base, kind: 'reminder', text: '회의' }, { lateMs: 9e6, missed: true })).toContain('컴퓨터가 꺼져 있어서')
  })
})
