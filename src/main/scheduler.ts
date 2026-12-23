// 예약·타이머·반복 작업 저장소 + 실행기.
// PC 가 켜져 있을 때만 돈다 (24시간 서버 없음). 꺼져 있는 동안 지난 작업은 켜질 때 한 번 처리한다 (놓친 작업).
// 모든 추가·실행·취소·놓침은 이력(audit)으로 남긴다.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { nextOccurrence, type Repeat, type ScheduleSpec } from './schedparse'

export type ScheduleVia = 'voice' | 'text' | 'telegram' | 'tool' | 'ui'

export interface ScheduledTask {
  id: string
  kind: 'reminder' | 'prompt'
  text: string
  timer?: boolean
  /** 다음에 울릴 시각 (epoch ms) */
  at: number
  repeat?: Repeat
  label: string
  createdAt: number
  via: ScheduleVia
  status: 'active' | 'done' | 'cancelled'
  firedCount: number
  lastFiredAt?: number
}

export type ScheduleAuditAction = 'schedule.add' | 'schedule.fire' | 'schedule.cancel' | 'schedule.missed'

export interface FireContext {
  /** 원래 시각보다 얼마나 늦게 처리되는지 (ms). 꺼져 있었으면 큼 */
  lateMs: number
  missed: boolean
}

export interface SchedulerOptions {
  file: string
  now?: () => number
  /** 시각이 됐을 때 (알림 표시·말하기·시킨 일 실행). 실패해도 다른 작업에 영향 없음 */
  fire: (task: ScheduledTask, ctx: FireContext) => void | Promise<void>
  audit: (action: ScheduleAuditAction, task: ScheduledTask, detail?: Record<string, unknown>) => void
}

/** 이 정도 이상 늦으면 "놓친 작업"으로 본다 (앱이 꺼져 있었거나 잠자기 중이었음) */
export const MISSED_AFTER_MS = 90_000
const KEEP_FINISHED_MS = 30 * 24 * 3600_000

export class Scheduler {
  private tasks: ScheduledTask[] = []
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private readonly now: () => number

  constructor(private readonly opts: SchedulerOptions) {
    this.now = opts.now ?? Date.now
    mkdirSync(dirname(opts.file), { recursive: true })
    if (existsSync(opts.file)) {
      try {
        const raw = JSON.parse(readFileSync(opts.file, 'utf8')) as ScheduledTask[]
        if (Array.isArray(raw)) this.tasks = raw.filter((t) => t && typeof t.id === 'string' && typeof t.at === 'number')
      } catch {
        this.tasks = []
      }
    }
    const cut = this.now() - KEEP_FINISHED_MS
    this.tasks = this.tasks.filter((t) => t.status === 'active' || (t.lastFiredAt ?? t.createdAt) > cut)
  }

  private save(): void {
    writeFileSync(this.opts.file, JSON.stringify(this.tasks, null, 2), 'utf8')
  }

  add(spec: ScheduleSpec, via: ScheduleVia): ScheduledTask {
    const task: ScheduledTask = {
      id: randomUUID(),
      kind: spec.kind,
      text: spec.text,
      timer: spec.timer,
      at: spec.at,
      repeat: spec.repeat,
      label: spec.label,
      createdAt: this.now(),
      via,
      status: 'active',
      firedCount: 0
    }
    this.tasks.push(task)
    this.save()
    this.opts.audit('schedule.add', task, { via, at: new Date(task.at).toISOString(), repeat: task.repeat ?? null })
    return task
  }

  /** 앞으로 울릴 작업 (가까운 순) */
  list(): ScheduledTask[] {
    return this.tasks.filter((t) => t.status === 'active').sort((a, b) => a.at - b.at)
  }

  /** 지난 작업까지 포함한 전체 (화면의 "최근 실행" 용, 최근 순) */
  recent(limit = 20): ScheduledTask[] {
    return this.tasks.filter((t) => t.status !== 'active').sort((a, b) => (b.lastFiredAt ?? b.createdAt) - (a.lastFiredAt ?? a.createdAt)).slice(0, limit)
  }

  /** 'all' 전부 / 'last' 가장 최근에 만든 것 / id / 문구 일부 */
  cancel(target: 'all' | 'last' | string, via: ScheduleVia = 'voice'): ScheduledTask[] {
    const active = this.list()
    let hit: ScheduledTask[]
    if (target === 'all') hit = active
    else if (target === 'last') hit = [...active].sort((a, b) => b.createdAt - a.createdAt).slice(0, 1)
    else {
      const byId = active.filter((t) => t.id === target)
      const q = target.trim()
      // 빈 문구는 모든 예약에 "포함"되므로 아무것도 취소하지 않는다
      hit = byId.length ? byId : q ? active.filter((t) => t.text.includes(q) || (t.text.length > 1 && q.includes(t.text))) : []
    }
    for (const t of hit) {
      t.status = 'cancelled'
      this.opts.audit('schedule.cancel', t, { via })
    }
    if (hit.length) this.save()
    return hit
  }

  /** 시각이 지난 작업을 처리. 반복 작업은 다음 시각으로 넘긴다 (밀린 횟수만큼 쌓아서 울리지 않고 한 번만) */
  async tick(): Promise<number> {
    if (this.ticking) return 0
    this.ticking = true
    try {
      const now = this.now()
      const due = this.tasks.filter((t) => t.status === 'active' && t.at <= now)
      for (const t of due) {
        const lateMs = now - t.at
        const missed = lateMs >= MISSED_AFTER_MS
        t.firedCount++
        t.lastFiredAt = now
        if (t.repeat) t.at = nextOccurrence(t.repeat, now)
        else t.status = 'done'
        this.save()
        this.opts.audit(missed ? 'schedule.missed' : 'schedule.fire', t, { lateMs, nextAt: t.repeat ? new Date(t.at).toISOString() : null })
        try {
          await this.opts.fire(t, { lateMs, missed })
        } catch (e) {
          this.opts.audit('schedule.fire', t, { error: (e as Error).message.slice(0, 200) })
        }
      }
      return due.length
    } finally {
      this.ticking = false
    }
  }

  start(intervalMs = 1000): void {
    this.stop()
    this.timer = setInterval(() => void this.tick(), intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

/** 말로 읽어 줄 문구 */
export function spokenFor(t: ScheduledTask, ctx: FireContext): string {
  const late = ctx.missed ? `${t.label} 알림인데 컴퓨터가 꺼져 있어서 이제야 알려 드려요. ` : ''
  if (t.timer) return `${late}타이머가 끝났어요.`
  if (t.kind === 'prompt') return `${late}예약해 두신 일을 시작할게요. ${t.text}`
  return `${late}알림이에요. ${t.text || '시간이 됐어요.'}`
}
