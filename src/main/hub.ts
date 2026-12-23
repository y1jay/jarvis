// 비서 허브 — 예약·타이머 / 캘린더 / 메일 / 텔레그램 / 로컬 모델(오프라인) / 로컬 화면 보기를 한 곳에서 묶는다.
// index.ts 에는 연결 지점만 두고, 기능 로직과 이력(audit) 기록은 모두 여기서 한다.
//  - PC 가 켜져 있을 때만 동작한다 (24시간 서버 없음). 꺼져 있던 동안의 예약·텔레그램은 켜질 때 이어서 처리
//  - 새 기능은 모두 이력을 남긴다 (schedule.* / calendar.* / mail.* / telegram.* / local.*)
//  - 외부로 나가는 동작(메일 보내기)은 항상 사용자 승인. 비밀번호·토큰은 키체인 암호화 저장, 이력·AI 에는 안 남김
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AuditInput } from './audit'
import { CalendarService, dueAlerts, parseAgendaIntent, speakAgenda, type CalSource } from './calendar'
import { DEV, parseHubIntent, type HubIntent } from './hubIntents'
import { checkMail, isUnsupportedMailDomain, listMail, MAIL_PRESETS, presetFor, sendMail, buildMessage, type MailAccount, type MailQuery, type MailSummary } from './mail'
import { describeImage, DEFAULT_OLLAMA_URL, localStatus, OllamaClient, RECOMMENDED_LOCAL_MODEL, runLocalAgent, type ChatMessage, type LocalStatus, type LocalTool } from './ollama'
import { parseSchedule, durationLabel } from './schedparse'
import { Scheduler, spokenFor, type ScheduledTask, type ScheduleVia } from './scheduler'
import type { SecretStore } from './secrets'
import type { SettingsStore } from './settings'
import { TelegramBot, type TgIncoming } from './telegram'
import type { ApprovalRequest, ApprovalResponse, JarvisSettings } from '../shared/types'
import type { AssistantToolApi } from './jarvisTools'

export interface HubHost {
  userData: string
  settings: SettingsStore
  secrets: SecretStore
  audit: (i: AuditInput) => void
  send: (channel: string, payload: unknown) => void
  speak: (text: string) => void
  notify: (title: string, body: string) => void
  ask: (question: string, opts?: { kind?: 'text' | 'secret' | 'choice'; options?: string[] }) => Promise<string | null>
  approve: (title: string, detail: string) => Promise<boolean>
  startJob: (prompt: string, via: 'voice' | 'text', opts?: { silent?: boolean }) => { jobId: string }
  interrupt: () => Promise<void>
  respondApproval: (r: ApprovalResponse) => void
  pendingQuestions: () => Array<{ id: string; text: string; kind: string; options?: string[] }>
  answerQuestion: (id: string, value: string | null) => Promise<boolean> | boolean
  screenshot: () => Promise<{ ok: boolean; path?: string; message: string }>
  openApp: (name: string) => Promise<string>
  openFolder: (name: string) => Promise<string>
  openUrl: (url: string) => Promise<string>
  assistantName: () => string
  memory: () => string
  /** 로그인된 클라우드 모델이 하나라도 있는지 */
  hasCloud: () => Promise<boolean>
  now?: () => number
  fetchImpl?: typeof fetch
  ollamaUrl?: string
  telegramApi?: string
  telegramPollSec?: number
}

const KEY_TG = 'telegram.token'
const KEY_MAIL = 'mail.password'
const KEY_CAL = 'calendar.sources'

/** 로컬 모델이 도구를 꼭 불러야 하는 요청처럼 보이는지 (말로만 "하겠다"고 하는 것을 막으려고) */
const ACTION_HINT = /(열어|닫아|실행|띄워|켜\s*줘|꺼\s*줘|알려\s*줘|알림|알람|타이머|일정|메일|화면|검색|찾아|보여\s*줘|읽어\s*줘)/

export class AssistantHub {
  readonly scheduler: Scheduler
  readonly calendar: CalendarService
  private readonly ollama: OllamaClient
  private tg: TelegramBot
  private status: { at: number; v: LocalStatus } | null = null
  private localHistory: ChatMessage[] = []
  private timers: NodeJS.Timeout[] = []
  private readonly now: () => number
  /** 텔레그램에서 시작한 작업 */
  private tgJobs = new Map<string, { chatId: number; ack: NodeJS.Timeout }>()
  private stale = new Map<string, string>()
  private staleSeq = 0
  private approvalMsgs = new Map<string, { chatId: number; messageId: number; title: string }>()
  private questionMsgs = new Set<string>()
  private alerted = new Set<string>()
  private readonly alertFile: string

  constructor(private readonly h: HubHost) {
    this.now = h.now ?? Date.now
    this.alertFile = join(h.userData, 'schedule', 'calendar-alerted.json')
    this.ollama = new OllamaClient(h.ollamaUrl ?? DEFAULT_OLLAMA_URL, h.fetchImpl)
    this.scheduler = new Scheduler({
      file: join(h.userData, 'schedule', 'tasks.json'),
      now: this.now,
      fire: (t, c) => this.fire(t, c),
      audit: (action, t, detail) => h.audit({ action, provider: 'jarvis', target: t.id, detail: { text: t.text, kind: t.kind, label: t.label, ...detail } })
    })
    this.calendar = new CalendarService(() => this.calSources(), h.fetchImpl, undefined, this.now)
    this.tg = new TelegramBot({
      token: () => h.secrets.get(KEY_TG),
      owner: () => h.settings.get().telegram.ownerChatId,
      stateFile: join(h.userData, 'telegram', 'state.json'),
      api: h.telegramApi,
      f: h.fetchImpl,
      now: this.now,
      pollSec: h.telegramPollSec,
      retryMs: h.telegramPollSec === 0 ? 20 : undefined,
      onMessage: (m) => void this.onTgMessage(m),
      onStale: (m) => void this.onTgStale(m),
      onPaired: (id, name) => void this.onTgPaired(id, name),
      onCallback: (d, c, m) => void this.onTgCallback(d, c, m),
      audit: (action, detail) => h.audit({ action, provider: 'jarvis', detail })
    })
    try {
      this.alerted = new Set(JSON.parse(readFileSync(this.alertFile, 'utf8')) as string[])
    } catch {
      this.alerted = new Set()
    }
  }

  // ── 시작 · 종료 ─────────────────────────────────────────
  start(): void {
    this.scheduler.start()
    // 켜지자마자 꺼져 있던 동안 지난 예약부터 처리 (놓친 작업)
    void this.scheduler.tick()
    const tg = this.h.settings.get().telegram
    if (tg.enabled && this.h.secrets.has(KEY_TG)) {
      this.tg.start()
      void this.tg.verify().catch(() => undefined)
    }
    this.timers.push(setInterval(() => void this.calendarTick(), 60_000))
    this.timers.push(setTimeout(() => void this.calendarTick(), 5_000))
  }

  stop(): void {
    this.scheduler.stop()
    this.tg.stop()
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    for (const j of this.tgJobs.values()) clearTimeout(j.ack)
  }

  /** 오프라인 모드면 클라우드 모델(번역·학습·빠른 대화 등)을 쓰지 않는다 */
  cloudAllowed(): boolean {
    return this.h.settings.get().local.mode !== 'always'
  }

  isIntent(text: string): boolean {
    return parseHubIntent(text, new Date(this.now())) !== null
  }

  // ── 말 명령 처리 ────────────────────────────────────────
  /** 비서 기능 명령이면 처리해서 답을 돌려주고, 아니면 null (기존 흐름으로) */
  async tryHandle(text: string, job: { id: string; via: 'voice' | 'text' }): Promise<string | null> {
    const intent = parseHubIntent(text, new Date(this.now()))
    if (!intent) return null
    const via: ScheduleVia = this.tgJobs.has(job.id) ? 'telegram' : job.via
    return this.run(intent, via)
  }

  async run(intent: HubIntent, via: ScheduleVia): Promise<string | null> {
    switch (intent.kind) {
      case 'schedule': {
        const s = intent.intent
        if (s.action === 'list') return this.scheduleListText()
        if (s.action === 'cancel') return this.scheduleCancelText(s.target, via)
        const t = this.scheduler.add(s.spec, via)
        this.h.send('schedule:changed', this.scheduleSnapshot())
        return this.addedText(t)
      }
      case 'agenda': {
        if (this.calSources().length === 0) return null // 연결 전이면 에이전트(브라우저)가 알아서
        return this.agendaText(intent.intent)
      }
      case 'telegram':
        return intent.action === 'connect' ? this.connectTelegram() : intent.action === 'disconnect' ? this.disconnectTelegram() : this.telegramStatusText()
      case 'calendar':
        return intent.action === 'connect' ? this.connectCalendar() : intent.action === 'disconnect' ? this.disconnectCalendar() : this.calendarStatusText()
      case 'mail':
        return intent.action === 'connect' ? this.connectMail() : intent.action === 'disconnect' ? this.disconnectMail() : this.mailStatusText()
      case 'mail-read':
        return this.mailReadText(intent.query, intent.label)
      case 'local':
        return this.localAction(intent.action)
      case 'screen': {
        const st = await this.localState()
        if (!st.visionModel) return null // 로컬 비전 모델이 없으면 기존 흐름(클라우드 모델이 화면을 봄)
        return this.describeScreen(intent.question)
      }
    }
  }

  // ── 예약 · 타이머 ───────────────────────────────────────
  private addedText(t: ScheduledTask): string {
    if (t.timer) return `${t.label} — 타이머를 맞췄어요.`
    if (t.kind === 'prompt') return `${t.label}에 "${t.text}" 일을 해 둘게요. (PC 가 켜져 있을 때 실행해요)`
    return `${t.label}에 ${t.text ? `"${t.text}" ` : ''}알려 드릴게요.`
  }

  private scheduleListText(): string {
    const l = this.scheduler.list()
    if (!l.length) return '걸려 있는 알림·타이머가 없어요.'
    const now = this.now()
    return `걸려 있는 예약이 ${l.length}개예요.\n` + l.map((t, i) => `${i + 1}. ${t.label}${t.repeat ? '' : ` (${durationLabel(t.at - now)} 남음)`} — ${t.timer ? '타이머' : t.kind === 'prompt' ? `할 일: ${t.text}` : t.text || '알림'}`).join('\n')
  }

  private scheduleCancelText(target: 'all' | 'last' | string, via: ScheduleVia): string {
    const hit = this.scheduler.cancel(target, via)
    this.h.send('schedule:changed', this.scheduleSnapshot())
    if (!hit.length) return target === 'all' || target === 'last' ? '취소할 알림·타이머가 없어요.' : `"${target}" 에 해당하는 예약을 찾지 못했어요.`
    return hit.length === 1 ? `"${hit[0].text || (hit[0].timer ? '타이머' : '알림')}" (${hit[0].label}) 예약을 취소했어요.` : `예약 ${hit.length}개를 취소했어요.`
  }

  scheduleSnapshot(): { active: ScheduledTask[]; recent: ScheduledTask[] } {
    return { active: this.scheduler.list(), recent: this.scheduler.recent(15) }
  }

  private async fire(t: ScheduledTask, ctx: { lateMs: number; missed: boolean }): Promise<void> {
    this.h.send('schedule:changed', this.scheduleSnapshot())
    const msg = spokenFor(t, ctx)
    this.h.notify('JARVIS', t.timer ? '타이머가 끝났어요' : t.text || '알림')
    this.h.speak(msg)
    void this.tg.sendOwner(`⏰ ${t.timer ? '타이머가 끝났어요' : t.text || '알림'}${ctx.missed ? `\n(${t.label} 알림 — PC 가 꺼져 있어서 늦었어요)` : ''}`)
    if (t.kind !== 'prompt') return
    // 시킨 일: 제때 도는 건 바로 실행. 오래 놓친 일은 어제 한 말이 갑자기 실행되지 않게 먼저 묻는다
    if (!ctx.missed || ctx.lateMs < 30 * 60_000) {
      this.h.startJob(t.text, 'text')
      return
    }
    const ans = await this.h.ask(`PC 가 꺼져 있어서 ${t.label}에 못 한 일이 있어요: "${t.text}". 지금 할까요?`, { kind: 'choice', options: ['지금 실행', '건너뛰기'] })
    if (ans === '지금 실행') this.h.startJob(t.text, 'text')
  }

  // ── 캘린더 ──────────────────────────────────────────────
  private calSources(): CalSource[] {
    try {
      const raw = this.h.secrets.get(KEY_CAL)
      return raw ? (JSON.parse(raw) as CalSource[]) : []
    } catch {
      return []
    }
  }

  private saveCalSources(list: CalSource[]): void {
    if (list.length) this.h.secrets.set(KEY_CAL, JSON.stringify(list))
    else this.h.secrets.clear(KEY_CAL)
    this.calendar.clear()
  }

  async agendaText(intent: ReturnType<typeof parseAgendaIntent> & object): Promise<string> {
    const r = await this.calendar.events(intent.from, intent.to)
    this.h.audit({ action: 'calendar.read', provider: 'jarvis', target: intent.label, detail: { events: r.events.length, errors: r.errors.length } })
    const base = speakAgenda(r.events, intent, this.now())
    return r.errors.length ? `${base}\n(읽지 못한 캘린더: ${r.errors.join(' / ')})` : base
  }

  private async connectCalendar(): Promise<string> {
    const url = await this.h.ask('캘린더의 "비공개 iCal 주소"를 붙여 넣어 주세요.\n· 구글: 캘린더 설정 → 내 캘린더 → 캘린더 통합 → "iCal 형식의 비공개 주소"\n· 네이버/애플/아웃룩도 "구독 주소(ICS)"를 복사하면 돼요. (이 주소는 암호화해 이 컴퓨터에만 저장합니다)', { kind: 'secret' })
    if (!url) return '캘린더 연결을 취소했어요.'
    const u = url.trim()
    if (!/^(https:\/\/|webcal:\/\/)/i.test(u) && !(existsSync(u) && /\.ics$/i.test(u))) return 'https:// 로 시작하는 iCal 주소(또는 .ics 파일 경로)가 필요해요. 다시 "캘린더 연결해줘"라고 해 주세요.'
    try {
      const list = this.calSources()
      const probe = await this.calendar.probe({ name: '', url: u })
      const name = probe.name || `캘린더 ${list.length + 1}`
      this.saveCalSources([...list.filter((s) => s.url !== u), { name, url: u }])
      let host = '파일'
      try {
        host = new URL(u.replace(/^webcal:/i, 'https:')).hostname
      } catch {
        /* 파일 경로 */
      }
      this.h.audit({ action: 'calendar.connect', provider: 'jarvis', target: name, detail: { host, upcoming30d: probe.count } })
      return `"${name}" 캘린더를 연결했어요. 앞으로 30일 안에 일정이 ${probe.count}건 있어요. "오늘 일정 알려줘"라고 물어보세요. 일정 ${this.h.settings.get().calendar.alertMinutes}분 전에 미리 알려 드릴게요.`
    } catch (e) {
      return `캘린더를 읽지 못했어요: ${(e as Error).message}`
    }
  }

  private async disconnectCalendar(): Promise<string> {
    const list = this.calSources()
    if (!list.length) return '연결된 캘린더가 없어요.'
    this.saveCalSources([])
    this.h.audit({ action: 'calendar.disconnect', provider: 'jarvis', detail: { names: list.map((s) => s.name) } })
    return `캘린더 ${list.length}개 연결을 해제했어요. (저장된 주소를 지웠어요)`
  }

  private calendarStatusText(): string {
    const l = this.calSources()
    return l.length ? `연결된 캘린더: ${l.map((s) => s.name).join(', ')}. 일정 ${this.h.settings.get().calendar.alertMinutes}분 전에 알려 드려요.` : '연결된 캘린더가 없어요. "캘린더 연결해줘"라고 해 보세요.'
  }

  private async calendarTick(): Promise<void> {
    const mins = this.h.settings.get().calendar.alertMinutes
    if (mins <= 0 || !this.calSources().length) return
    try {
      const now = this.now()
      const r = await this.calendar.events(now, now + (mins + 2) * 60_000)
      const due = dueAlerts(r.events, now, mins * 60_000, this.alerted).slice(0, 3)
      for (const e of due) {
        this.alerted.add(`${e.uid}|${e.start}`)
        const left = Math.max(1, Math.round((e.start - now) / 60_000))
        this.h.speak(`${left}분 뒤에 ${e.summary} 일정이 있어요.`)
        this.h.notify('일정 알림', `${left}분 뒤: ${e.summary}${e.location ? ` (${e.location})` : ''}`)
        void this.tg.sendOwner(`📅 ${left}분 뒤: ${e.summary}${e.location ? ` (${e.location})` : ''}`)
        this.h.audit({ action: 'calendar.alert', provider: 'jarvis', target: e.uid, detail: { summary: e.summary, startsAt: new Date(e.start).toISOString(), inMin: left } })
      }
      if (due.length) {
        mkdirSync(dirname(this.alertFile), { recursive: true })
        writeFileSync(this.alertFile, JSON.stringify([...this.alerted].slice(-300)))
      }
    } catch {
      /* 다음 주기에 다시 */
    }
  }

  // ── 메일 ────────────────────────────────────────────────
  private mailAccount(): MailAccount | null {
    const m = this.h.settings.get().mail
    const pw = this.h.secrets.get(KEY_MAIL)
    if (!m.address || !pw) return null
    const p = presetFor(m.address)
    const imap = m.imapHost ? { host: m.imapHost, port: m.imapPort, secure: true } : p?.imap
    const smtp = m.smtpHost ? { host: m.smtpHost, port: m.smtpPort, secure: true } : p?.smtp
    return imap && smtp ? { address: m.address, password: pw, imap, smtp } : null
  }

  private async connectMail(): Promise<string> {
    const address = (await this.h.ask('메일 주소를 알려 주세요. (Gmail·네이버·다음 메일을 지원해요)', { kind: 'text' }))?.trim()
    if (!address) return '메일 연결을 취소했어요.'
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return '메일 주소 모양이 아니에요. 다시 "메일 연결해줘"라고 해 주세요.'
    if (isUnsupportedMailDomain(address)) return '아웃룩·핫메일은 Microsoft 가 앱 비밀번호 방식 로그인을 막아서 아직 연결할 수 없어요. Gmail·네이버·다음 메일은 가능해요.'
    const preset = presetFor(address)
    let imapHost = ''
    let smtpHost = ''
    if (!preset) {
      imapHost = ((await this.h.ask(`${address} 의 IMAP 서버 주소를 알려 주세요. (예: imap.example.com)`, { kind: 'text' })) ?? '').trim()
      if (!imapHost) return '메일 연결을 취소했어요.'
      smtpHost = imapHost.replace(/^imap\./i, 'smtp.')
    }
    const pw = await this.h.ask(`${preset ? `${preset.label} 앱 비밀번호` : '앱 비밀번호'}를 입력해 주세요. 평소 로그인 비밀번호가 아니라 따로 만든 앱 비밀번호예요.\n${preset?.help ?? ''}\n(암호화해 이 컴퓨터에만 저장하고, AI 에게는 보이지 않아요)`, { kind: 'secret' })
    if (!pw) return '메일 연결을 취소했어요.'
    const imap = preset?.imap ?? { host: imapHost, port: 993, secure: true }
    const smtp = preset?.smtp ?? { host: smtpHost, port: 465, secure: true }
    const r = await checkMail({ address, password: pw.replace(/\s+/g, ''), imap, smtp })
    if (!r.ok) return r.message
    this.h.secrets.set(KEY_MAIL, pw.replace(/\s+/g, ''))
    this.h.settings.update({ mail: { address, imapHost: preset ? '' : imapHost, imapPort: 993, smtpHost: preset ? '' : smtpHost, smtpPort: 465 } })
    this.h.audit({ action: 'mail.connect', provider: 'jarvis', target: address, detail: { service: preset?.id ?? 'custom', imapHost: imap.host } })
    return `${address} 메일을 연결했어요. "새 메일 있어?"라고 물어보세요. 읽을 때 메일의 읽음 표시는 바뀌지 않아요. 메일을 보낼 땐 항상 먼저 확인받을게요.`
  }

  private disconnectMail(): string {
    const m = this.h.settings.get().mail
    if (!m.address) return '연결된 메일이 없어요.'
    this.h.secrets.clear(KEY_MAIL)
    this.h.settings.update({ mail: { address: null, imapHost: '', smtpHost: '' } })
    this.h.audit({ action: 'mail.disconnect', provider: 'jarvis', target: m.address })
    return `${m.address} 메일 연결을 해제했어요. (저장된 앱 비밀번호를 지웠어요)`
  }

  private mailStatusText(): string {
    const a = this.h.settings.get().mail.address
    return a && this.h.secrets.has(KEY_MAIL) ? `연결된 메일: ${a}` : `연결된 메일이 없어요. "메일 연결해줘"라고 해 보세요. (${MAIL_PRESETS.map((p) => p.label).join('·')})`
  }

  private fmtMail(m: MailSummary): string {
    const d = m.date ? new Date(m.date) : null
    const when = d ? `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ''
    return `${m.unread ? '●' : '○'} ${m.from} — ${m.subject}${when ? ` (${when})` : ''}`
  }

  private async mailReadText(q: MailQuery, label: string): Promise<string> {
    const a = this.mailAccount()
    if (!a) return '메일이 연결돼 있지 않아요. "메일 연결해줘"라고 해 주세요.'
    try {
      const list = await listMail(a, q, 8)
      this.h.audit({ action: 'mail.read', provider: 'jarvis', target: a.address, detail: { query: q.kind, count: list.length } })
      if (!list.length) return q.kind === 'unread' ? '안 읽은 메일이 없어요.' : `${label}이 없어요.`
      return `${label} ${list.length}통이에요.\n` + list.map((m) => this.fmtMail(m)).join('\n')
    } catch (e) {
      return `메일을 읽지 못했어요: ${(e as Error).message}`
    }
  }

  // ── 텔레그램 ────────────────────────────────────────────
  private async connectTelegram(): Promise<string> {
    const cur = this.h.settings.get().telegram
    if (cur.ownerChatId !== null && this.h.secrets.has(KEY_TG)) return `이미 텔레그램에 연결돼 있어요 (봇 @${cur.botName ?? '?'}, ${cur.ownerName ?? '내 계정'}). 끊으려면 "텔레그램 연결 끊어줘"라고 하세요.`
    let token = this.h.secrets.get(KEY_TG)
    if (!token) {
      token =
        (
          await this.h.ask('텔레그램에서 @BotFather 에게 /newbot 으로 봇을 만들고, 받은 토큰을 붙여 넣어 주세요.\n(토큰은 암호화해 이 컴퓨터에만 저장하고 AI 에게는 보이지 않아요)', { kind: 'secret' })
        )?.trim() ?? ''
      if (!token) return '텔레그램 연결을 취소했어요.'
      if (!/^\d+:[\w-]{20,}$/.test(token)) return '토큰 모양이 달라요. BotFather 가 준 "123456:ABC…" 형태를 그대로 붙여 넣어 주세요.'
      this.h.secrets.set(KEY_TG, token)
    }
    try {
      const me = await this.tg.verify()
      this.h.settings.update({ telegram: { enabled: true, botName: me.username } })
      this.tg.start()
      const code = this.tg.newPairingCode()
      this.h.audit({ action: 'telegram.connect', provider: 'jarvis', target: me.username, detail: { step: 'token-verified' } })
      return `봇 @${me.username} 을(를) 확인했어요. 이제 내 휴대폰으로 연결해요.\n텔레그램에서 @${me.username} 에게 아래를 그대로 보내 주세요 (10분 안, 한 번만 쓸 수 있어요).\n/start ${code}`
    } catch (e) {
      this.h.secrets.clear(KEY_TG)
      return `토큰을 확인하지 못했어요: ${(e as Error).message}. 다시 "텔레그램 연결해줘"라고 해 주세요.`
    }
  }

  private disconnectTelegram(): string {
    const cur = this.h.settings.get().telegram
    if (!this.h.secrets.has(KEY_TG) && cur.ownerChatId === null) return '텔레그램은 연결돼 있지 않아요.'
    this.tg.stop()
    this.h.secrets.clear(KEY_TG)
    this.h.settings.update({ telegram: { enabled: false, ownerChatId: null, ownerName: null, botName: null } })
    this.h.audit({ action: 'telegram.unpair', provider: 'jarvis', target: cur.botName ?? undefined, detail: { chatId: cur.ownerChatId } })
    return '텔레그램 연결을 끊었어요. (토큰을 지웠어요. 봇 자체를 없애려면 BotFather 에서 /deletebot 하세요)'
  }

  private telegramStatusText(): string {
    const t = this.h.settings.get().telegram
    if (!this.h.secrets.has(KEY_TG)) return '텔레그램이 연결돼 있지 않아요. "텔레그램 연결해줘"라고 해 보세요.'
    if (t.ownerChatId === null) return `봇 @${t.botName ?? '?'} 은(는) 준비됐지만 아직 내 계정과 연결되지 않았어요. "텔레그램 연결해줘"라고 다시 하면 새 연결 코드를 드려요.`
    return `텔레그램 연결됨 — 봇 @${t.botName ?? '?'}, ${t.ownerName ?? '내 계정'}. ${this.tg.active ? '메시지를 받는 중이에요.' : '(지금은 받지 않는 상태예요)'}`
  }

  private async onTgPaired(chatId: number, name: string): Promise<void> {
    this.h.settings.update({ telegram: { ownerChatId: chatId, ownerName: name, enabled: true } })
    this.h.send('hub:changed', {})
    await this.tg.send(chatId, `✅ 연결됐어요, ${name}님. 이제 여기로 말을 걸면 ${this.h.assistantName()}가 PC 에서 처리해요.\n· PC 가 켜져 있을 때만 동작해요\n· /stop 지금 하던 일 멈추기\n· /help 도움말`).catch(() => undefined)
    this.h.speak('텔레그램이 연결됐어요.')
  }

  private async onTgMessage(m: TgIncoming): Promise<void> {
    const text = m.text
    if (/^\/help\b/.test(text)) {
      await this.tg.send(m.chatId, `${this.h.assistantName()} 에게 하듯이 말하면 돼요.\n예) "오늘 일정 알려줘", "새 메일 있어?", "10분 뒤에 알려줘", "크롬 열어줘"\n/stop — 하던 일 멈추기\n위험한 동작(커밋·푸시·메일 보내기 등)은 여기로 승인 버튼이 와요.`)
      return
    }
    if (/^\/(stop|cancel)\b/.test(text) || /^(멈춰|그만|중지)[.!]?$/.test(text)) {
      await this.h.interrupt()
      await this.tg.send(m.chatId, '멈췄어요.')
      return
    }
    // 되묻는 질문이 있으면 그 답으로
    const q = this.h.pendingQuestions().find((x) => x.kind !== 'secret' && x.kind !== 'code')
    if (q) {
      await this.h.answerQuestion(q.id, text)
      return
    }
    const { jobId } = this.h.startJob(text, 'text', { silent: true })
    const ack = setTimeout(() => void this.tg.send(m.chatId, '⏳ 처리하고 있어요…').catch(() => undefined), 7000)
    this.tgJobs.set(jobId, { chatId: m.chatId, ack })
  }

  private async onTgStale(m: TgIncoming): Promise<void> {
    const id = String(++this.staleSeq)
    this.stale.set(id, m.text)
    const ageH = Math.max(1, Math.round((this.now() - m.at) / 3600_000))
    await this.tg.send(m.chatId, `PC 가 꺼져 있는 동안 받은 메시지예요 (약 ${ageH}시간 전):\n"${m.text.slice(0, 300)}"\n지금 실행할까요?`, [[{ text: '실행', data: `st:y:${id}` }, { text: '무시', data: `st:n:${id}` }]]).catch(() => undefined)
  }

  private async onTgCallback(data: string, chatId: number, messageId: number): Promise<void> {
    const [kind, v, id] = data.split(':')
    if (kind === 'st') {
      const text = this.stale.get(id)
      this.stale.delete(id)
      if (!text) return void (await this.tg.edit(chatId, messageId, '이미 처리했거나 만료된 요청이에요.'))
      if (v === 'n') return void (await this.tg.edit(chatId, messageId, `무시했어요: "${text.slice(0, 100)}"`))
      await this.tg.edit(chatId, messageId, `실행해요: "${text.slice(0, 100)}"`)
      await this.onTgMessage({ chatId, messageId, text, at: this.now(), fromName: '' })
    } else if (kind === 'ap') {
      const pending = this.approvalMsgs.get(id)
      if (!pending) return void (await this.tg.edit(chatId, messageId, '이미 처리됐거나 만료된 승인 요청이에요.'))
      this.approvalMsgs.delete(id)
      this.h.respondApproval({ id, approved: v === 'y', via: 'telegram', reason: v === 'y' ? undefined : '텔레그램에서 거절' })
      await this.tg.edit(chatId, messageId, `${v === 'y' ? '✅ 승인했어요' : '🚫 거절했어요'}: ${pending.title}`)
    } else if (kind === 'q') {
      const q = this.h.pendingQuestions().find((x) => x.id === v)
      const idx = Number(id)
      if (!q || !q.options?.[idx]) return void (await this.tg.edit(chatId, messageId, '이미 답했거나 만료된 질문이에요.'))
      this.questionMsgs.delete(q.id)
      await this.h.answerQuestion(q.id, q.options[idx])
      await this.tg.edit(chatId, messageId, `${q.text}\n→ ${q.options[idx]}`)
    }
  }

  /** 승인 요청을 텔레그램에도 보낸다 (텔레그램에서 시작한 작업이 진행 중일 때만) */
  mirrorApproval(req: ApprovalRequest): void {
    const chat = this.tgChatActive()
    if (chat === null) return
    const title = req.title.replace(/^\[[^\]]+\]\s*/, '')
    void this.tg
      .send(chat, `🔐 승인 요청\n${title}\n\n${req.detail.slice(0, 1500)}`, [[{ text: '✅ 승인', data: `ap:y:${req.id}` }, { text: '🚫 거절', data: `ap:n:${req.id}` }]])
      .then((mid) => mid !== null && this.approvalMsgs.set(req.id, { chatId: chat, messageId: mid, title }))
      .catch(() => undefined)
  }

  /** PC 에서 먼저 처리됐으면 텔레그램 메시지도 정리 */
  approvalResolved(id: string, approved: boolean, via: string): void {
    const m = this.approvalMsgs.get(id)
    if (!m) return
    this.approvalMsgs.delete(id)
    if (via !== 'telegram') void this.tg.edit(m.chatId, m.messageId, `${approved ? '✅ 승인됨' : '🚫 거절됨'} (${via === 'voice' ? '음성' : 'PC'}에서): ${m.title}`)
  }

  mirrorQuestion(q: { id: string; text: string; kind: string; options?: string[] }): void {
    const chat = this.tgChatActive()
    if (chat === null || this.questionMsgs.has(q.id)) return
    this.questionMsgs.add(q.id)
    if (q.kind === 'secret' || q.kind === 'code') {
      void this.tg.send(chat, '🔒 비밀번호·인증번호는 안전을 위해 PC 에서 직접 입력해 주세요.').catch(() => undefined)
      return
    }
    const buttons = q.options?.length ? q.options.slice(0, 8).map((o, i) => [{ text: o.slice(0, 40), data: `q:${q.id}:${i}` }]) : undefined
    void this.tg.send(chat, `❓ ${q.text}${buttons ? '' : '\n(이 메시지에 답장하듯 보내 주세요)'}`, buttons).catch(() => undefined)
  }

  private tgChatActive(): number | null {
    const owner = this.h.settings.get().telegram.ownerChatId
    if (owner === null || this.tgJobs.size === 0) return null
    return owner
  }

  /** 작업이 끝났을 때 — 텔레그램에서 시작한 작업이면 답을 보낸다 */
  onJobDone(job: { id: string; answer?: string; status: string }): void {
    const tj = this.tgJobs.get(job.id)
    if (!tj) return
    clearTimeout(tj.ack)
    this.tgJobs.delete(job.id)
    const text = (job.status === 'error' ? '⚠️ ' : '') + (job.answer?.trim() || '(응답이 비어 있어요)')
    this.h.audit({ action: 'telegram.reply', provider: 'jarvis', target: job.id, detail: { chars: text.length, status: job.status } })
    void this.tg.send(tj.chatId, text).catch(() => undefined)
  }

  // ── 로컬 모델 (Ollama) ──────────────────────────────────
  async localState(force = false): Promise<LocalStatus> {
    if (!force && this.status && this.now() - this.status.at < 30_000) return this.status.v
    const l = this.h.settings.get().local
    let v: LocalStatus
    try {
      v = await localStatus(this.ollama, { model: l.model || undefined, vision: l.visionModel || undefined })
    } catch {
      v = { up: false, models: [], textModel: null, toolModel: null, visionModel: null }
    }
    this.status = { at: this.now(), v }
    return v
  }

  private localTools(): LocalTool[] {
    const aud = (name: string, args: Record<string, unknown>): void => this.h.audit({ action: 'local.tool', provider: 'jarvis', target: name, detail: { args: JSON.stringify(args).slice(0, 300) } })
    const str = (a: Record<string, unknown>, k: string): string => String(a[k] ?? '').trim()
    const def = (name: string, description: string, props: Record<string, { type: string; description?: string; enum?: string[] }> = {}, required: string[] = []): LocalTool['def'] => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties: props, required } } })
    const t: LocalTool[] = [
      { def: def('open_app', '컴퓨터의 앱을 연다 (예: 메모장, 크롬, 계산기, 카카오톡)', { name: { type: 'string', description: '앱 이름(한국어 가능)' } }, ['name']), run: async (a) => (aud('open_app', a), this.h.openApp(str(a, 'name'))) },
      { def: def('open_folder', '폴더나 파일을 연다 (예: 다운로드, 문서, 바탕화면)', { path: { type: 'string', description: '폴더 별칭 또는 경로' } }, ['path']), run: async (a) => (aud('open_folder', a), this.h.openFolder(str(a, 'path'))) },
      { def: def('open_url', '웹사이트를 연다 (https 주소만)', { url: { type: 'string' } }, ['url']), run: async (a) => (aud('open_url', a), this.h.openUrl(str(a, 'url'))) },
      { def: def('notify', '데스크톱 알림을 띄운다', { title: { type: 'string' }, body: { type: 'string' } }, ['body']), run: async (a) => (aud('notify', a), this.h.notify(str(a, 'title') || 'JARVIS', str(a, 'body')), '알림을 띄웠습니다') },
      { def: def('schedule_add', '알림·타이머·반복 예약을 만든다. request 에 사용자가 말한 그대로 넣는다 (예: "10분 뒤에 알려줘", "매일 오전 8시에 물 마시라고 알려줘")', { request: { type: 'string' } }, ['request']), run: async (a) => (aud('schedule_add', a), this.toolApi.scheduleAdd(str(a, 'request'))) },
      { def: def('schedule_list', '걸려 있는 알림·타이머 목록'), run: async () => (aud('schedule_list', {}), this.scheduleListText()) },
      { def: def('schedule_cancel', '알림·타이머를 취소한다. target 은 all, last 또는 문구', { target: { type: 'string' } }, ['target']), run: async (a) => (aud('schedule_cancel', a), this.toolApi.scheduleCancel(str(a, 'target') || 'last')) },
      { def: def('get_time', '지금 날짜와 시각'), run: async () => new Date(this.now()).toLocaleString('ko-KR', { dateStyle: 'full', timeStyle: 'short' }) },
      { def: def('screen_describe', '지금 화면을 보고 설명한다 (이 컴퓨터 안에서만 처리)', { question: { type: 'string' } }), run: async (a) => (aud('screen_describe', a), this.toolApi.describeScreenLocal(str(a, 'question') || undefined)) }
    ]
    if (this.calSources().length) t.push({ def: def('calendar_agenda', '일정 확인', { range: { type: 'string', enum: ['today', 'tomorrow', 'week', 'next_week', 'next'] } }, ['range']), run: async (a) => (aud('calendar_agenda', a), this.toolApi.calendarAgenda(str(a, 'range'))) })
    if (this.mailAccount()) t.push({ def: def('mail_unread', '안 읽은 메일 목록 (읽기 전용)'), run: async () => (aud('mail_unread', {}), this.toolApi.mailList('unread', undefined, 8)) })
    return t
  }

  /** 로컬 모델이 답한다 (오프라인). 도구가 필요한 요청은 안전한 도구만으로 직접 수행 */
  async answerLocal(text: string): Promise<string> {
    const st = await this.localState()
    if (!st.up) return '로컬 모델(Ollama)이 꺼져 있어요. Ollama 를 설치해 실행해 주세요. (설치되어 있다면 앱을 켜 주세요)'
    if (!st.textModel) return '로컬 모델이 아직 없어요. "로컬 모델 설치해줘"라고 하시면 가벼운 모델을 받아 드려요.'
    if (DEV.test(text)) return '코드·프로젝트 작업은 클라우드 모델이 필요해요. 지금은 오프라인 모드라 못 해요. "오프라인 모드 꺼줘"라고 하면 다시 할 수 있어요.'
    const t0 = this.now()
    const name = this.h.assistantName()
    const mem = this.h.memory()
    const when = new Date(this.now()).toLocaleString('ko-KR', { dateStyle: 'full', timeStyle: 'short' })
    const system = [
      `너는 ${name}, 사용자의 데스크톱 음성 비서다. 지금은 인터넷 없이 이 컴퓨터 안의 작은 모델로 동작 중이다. 지금은 ${when}.`,
      '항상 한국어로 1~3문장, 귀로 듣기 좋게 짧게 답한다. 마크다운·목록을 쓰지 않는다.',
      '컴퓨터에서 무언가를 해야 하는 요청은 반드시 도구를 호출해서 한다. 도구 없이 한 척하지 않는다. 도구로 못 하는 일(최신 정보·인터넷 검색·코드 수정)은 솔직히 못 한다고 말한다.',
      mem ? `사용자에 대해 알고 있는 것:\n${mem}` : ''
    ]
      .filter(Boolean)
      .join('\n')
    let answer: string
    let mode: 'agent' | 'chat'
    if (st.toolModel) {
      mode = 'agent'
      answer = await runLocalAgent(this.ollama, { model: st.toolModel, system, user: text, history: this.localHistory, tools: this.localTools(), requireTool: ACTION_HINT.test(text) })
    } else {
      mode = 'chat'
      const r = await this.ollama.chat({ model: st.textModel, messages: [{ role: 'system', content: system }, ...this.localHistory.slice(-12), { role: 'user', content: text }], numPredict: 300 })
      answer = r.content || '잘 모르겠어요.'
    }
    this.localHistory.push({ role: 'user', content: text }, { role: 'assistant', content: answer })
    this.localHistory = this.localHistory.slice(-16)
    this.h.audit({ action: 'local.answer', provider: 'jarvis', target: st.toolModel ?? st.textModel, detail: { mode, ms: this.now() - t0, chars: answer.length } })
    return answer
  }

  /** 모델 연결이 없을 때(auto) 로컬 모델이 대신 답할 수 있으면 답을 돌려준다. 못 하면 null (로그인 흐름으로) */
  async offlineFallback(text: string): Promise<string | null> {
    const l = this.h.settings.get().local
    if (l.mode !== 'auto' || DEV.test(text)) return null
    const st = await this.localState()
    if (!st.up || !st.textModel) return null
    return this.answerLocal(text)
  }

  private async localAction(a: 'status' | 'install' | 'offline-on' | 'offline-off' | 'auto' | 'off'): Promise<string> {
    const cur = this.h.settings.get().local.mode
    if (a === 'status') {
      const st = await this.localState(true)
      if (!st.up) return `로컬 모델(Ollama)이 꺼져 있거나 설치되지 않았어요. 현재 모드: ${modeLabel(cur)}.`
      return `로컬 모델 사용 가능 — 대화 ${st.textModel ?? '없음'}, 도구 실행 ${st.toolModel ?? '없음'}, 화면 보기 ${st.visionModel ?? '없음'}. 현재 모드: ${modeLabel(cur)}.`
    }
    if (a === 'install') return this.installLocalModel()
    if (a === 'offline-on') {
      const st = await this.localState(true)
      if (!st.up || !st.textModel) return '오프라인 모드를 쓰려면 로컬 모델이 먼저 필요해요. "로컬 모델 설치해줘"라고 해 주세요.'
      return this.setMode('always', '오프라인 모드를 켰어요. 이제 클라우드 모델이나 외부 서비스로 대화 내용을 보내지 않고, 이 컴퓨터 안의 모델만 써요. 코드 작업 같은 건 못 해요. 끄려면 "오프라인 모드 꺼줘".')
    }
    if (a === 'offline-off') return this.setMode('auto', '오프라인 모드를 껐어요. 평소처럼 클라우드 모델을 쓰고, 모델 연결이 없을 때만 로컬 모델이 대신해요.')
    if (a === 'off') return this.setMode('off', '로컬 모델을 쓰지 않도록 했어요.')
    return this.setMode('auto', '로컬 모델을 켰어요. 모델 연결이 없을 때 로컬 모델이 대신 답해요.')
  }

  private setMode(mode: 'auto' | 'always' | 'off', msg: string): string {
    const before = this.h.settings.get().local.mode
    if (before === mode) return `이미 그 상태예요. (${modeLabel(mode)})`
    const next = this.h.settings.update({ local: { mode } })
    this.h.audit({ action: 'local.mode', provider: 'jarvis', detail: { before, after: mode } })
    this.h.send('settings:changed', next)
    return msg
  }

  async installLocalModel(model = RECOMMENDED_LOCAL_MODEL): Promise<string> {
    if (!(await this.ollama.up())) {
      return process.platform === 'win32'
        ? '먼저 Ollama 가 필요해요. 명령 프롬프트에서 `winget install Ollama.Ollama` 를 실행하거나 ollama.com 에서 받아 설치한 뒤, 다시 "로컬 모델 설치해줘"라고 해 주세요.'
        : '먼저 Ollama 가 필요해요. ollama.com 에서 받아 설치하거나 터미널에서 `brew install ollama` 를 실행한 뒤, 앱을 켜고 다시 "로컬 모델 설치해줘"라고 해 주세요.'
    }
    const have = (await this.ollama.models()).some((m) => m.name === model)
    if (have) {
      this.h.settings.update({ local: { model } })
      return `${model} 모델은 이미 설치돼 있어요. 이걸 쓸게요.`
    }
    const ok = await this.h.approve(`로컬 모델 ${model} 설치 (약 2.7GB)`, `인터넷에서 한 번 내려받아 이 컴퓨터에 저장합니다 (디스크 약 3GB). 이후에는 인터넷 없이 동작합니다.\n출처: ollama.com 모델 저장소`)
    if (!ok) return '설치하지 않았어요.'
    const t0 = this.now()
    try {
      this.h.send('local:state', { state: 'installing', model, pct: 0 })
      let last = -1
      await this.ollama.pull(model, (pct, status) => {
        if (pct !== last) {
          last = pct
          this.h.send('local:state', { state: 'installing', model, pct, status })
        }
      })
      this.h.send('local:state', { state: 'ready', model })
      this.h.settings.update({ local: { model } })
      this.status = null
      this.h.audit({ action: 'local.install', provider: 'jarvis', target: model, detail: { ok: true, seconds: Math.round((this.now() - t0) / 1000) } })
      return `${model} 설치를 마쳤어요. 이제 인터넷이 없어도 간단한 대화와 앱 열기·알림을 할 수 있어요. "오프라인 모드 켜줘"로 외부 연결 없이 쓸 수도 있어요.`
    } catch (e) {
      this.h.send('local:state', { state: 'error', model, message: (e as Error).message })
      this.h.audit({ action: 'local.install', provider: 'jarvis', target: model, detail: { ok: false, error: (e as Error).message.slice(0, 200) } })
      return `설치하지 못했어요: ${(e as Error).message}`
    }
  }

  // ── 로컬 화면 보기 ──────────────────────────────────────
  async describeScreen(question?: string): Promise<string> {
    const st = await this.localState()
    if (!st.visionModel) return '화면을 읽을 수 있는 로컬 모델이 없어요. "로컬 모델 설치해줘"로 받거나 Ollama 에 gemma3·qwen-vl 같은 비전 모델을 설치해 주세요.'
    const shot = await this.h.screenshot()
    if (!shot.ok || !shot.path) return shot.message
    const t0 = this.now()
    try {
      const png = readFileSync(shot.path)
      const out = await describeImage(this.ollama, st.visionModel, png, question || '지금 화면에 뭐가 보여?')
      this.h.audit({ action: 'local.vision', provider: 'jarvis', target: st.visionModel, detail: { ms: this.now() - t0, chars: out.length } })
      return `${out}\n(화면은 이 컴퓨터 밖으로 나가지 않았어요.)`
    } catch (e) {
      return `화면을 읽지 못했어요: ${(e as Error).message}`
    } finally {
      rmSync(shot.path, { force: true })
    }
  }

  // ── Claude 도구용 ───────────────────────────────────────
  readonly toolApi: AssistantToolApi = {
    scheduleAdd: (request) => {
      const r = parseSchedule(request, new Date(this.now()))
      if (!r || r.action !== 'add') return '시간을 알아듣지 못했어요. 예: "10분 뒤에 알려줘", "내일 오전 9시에 회의 알려줘", "매일 오전 8시에 ~ 해줘" 처럼 말해 주세요.'
      const t = this.scheduler.add(r.spec, 'tool')
      this.h.send('schedule:changed', this.scheduleSnapshot())
      return this.addedText(t)
    },
    scheduleList: () => this.scheduleListText(),
    scheduleCancel: (target) => this.scheduleCancelText(target, 'tool'),
    calendarAgenda: async (range) => {
      if (!this.calSources().length) return '연결된 캘린더가 없어요. 사용자에게 "캘린더 연결해줘"라고 말해 달라고 안내하세요.'
      const word = { today: '오늘 일정', tomorrow: '내일 일정', week: '이번 주 일정', next_week: '다음 주 일정', next: '다음 일정' }[range] ?? '오늘 일정'
      const intent = parseAgendaIntent(word, new Date(this.now()))
      return intent ? this.agendaText(intent) : '범위를 알 수 없어요.'
    },
    mailList: async (kind, value, limit) => {
      const a = this.mailAccount()
      if (!a) return '연결된 메일이 없어요. 사용자에게 "메일 연결해줘"라고 말해 달라고 안내하세요.'
      try {
        const q: MailQuery = kind === 'from' || kind === 'text' ? { kind, value: value ?? '' } : { kind }
        const list = await listMail(a, q, Math.min(Math.max(limit, 1), 15))
        this.h.audit({ action: 'mail.read', provider: 'jarvis', target: a.address, detail: { query: kind, count: list.length, via: 'tool' } })
        if (!list.length) return '해당하는 메일이 없습니다.'
        return list.map((m) => `${this.fmtMail(m)}\n   ${m.snippet}`).join('\n')
      } catch (e) {
        return `메일을 읽지 못했습니다: ${(e as Error).message}`
      }
    },
    mailSend: async (to, subject, body) => {
      const a = this.mailAccount()
      if (!a) return '연결된 메일이 없어요. 사용자에게 "메일 연결해줘"라고 말해 달라고 안내하세요.'
      let preview: string
      try {
        preview = buildMessage(a.address, { to, subject, body }).split('\r\n\r\n')[0].split('\r\n').filter((l) => /^(From|To):/.test(l)).join('\n')
      } catch (e) {
        return (e as Error).message
      }
      const ok = await this.h.approve(`메일 보내기: ${to.join(', ')}`, `${preview}\n제목: ${subject}\n\n${body.slice(0, 2000)}${body.length > 2000 ? '\n…(이하 생략)' : ''}\n\n※ 보내면 취소할 수 없어요.`)
      if (!ok) return '사용자가 메일 전송을 승인하지 않아 보내지 않았습니다.'
      try {
        await sendMail(a, { to, subject, body })
        this.h.audit({ action: 'mail.send', provider: 'jarvis', target: to.join(', '), detail: { from: a.address, subject: subject.slice(0, 200), chars: body.length } })
        return `메일을 보냈습니다 (받는 사람: ${to.join(', ')}).`
      } catch (e) {
        this.h.audit({ action: 'mail.send', provider: 'jarvis', target: to.join(', '), detail: { from: a.address, subject: subject.slice(0, 200), error: (e as Error).message.slice(0, 200) } })
        return `메일을 보내지 못했습니다: ${(e as Error).message}`
      }
    },
    describeScreenLocal: (q) => this.describeScreen(q)
  }

  // ── 화면(설정·예약 탭)용 ────────────────────────────────
  async uiStatus(): Promise<{
    local: { mode: JarvisSettings['local']['mode']; up: boolean; models: string[]; textModel: string | null; toolModel: string | null; visionModel: string | null }
    telegram: { connected: boolean; paired: boolean; botName: string | null; ownerName: string | null }
    calendar: { sources: string[]; alertMinutes: number }
    mail: { address: string | null }
  }> {
    const s = this.h.settings.get()
    const st = await this.localState()
    return {
      local: { mode: s.local.mode, up: st.up, models: st.models, textModel: st.textModel, toolModel: st.toolModel, visionModel: st.visionModel },
      telegram: { connected: this.h.secrets.has(KEY_TG), paired: s.telegram.ownerChatId !== null, botName: s.telegram.botName, ownerName: s.telegram.ownerName },
      calendar: { sources: this.calSources().map((x) => x.name), alertMinutes: s.calendar.alertMinutes },
      mail: { address: s.mail.address && this.h.secrets.has(KEY_MAIL) ? s.mail.address : null }
    }
  }

  /** 설정 화면의 버튼 → 같은 흐름을 실행 */
  async uiAction(action: string): Promise<string> {
    const map: Record<string, HubIntent> = {
      'telegram-connect': { kind: 'telegram', action: 'connect' },
      'telegram-disconnect': { kind: 'telegram', action: 'disconnect' },
      'calendar-connect': { kind: 'calendar', action: 'connect' },
      'calendar-disconnect': { kind: 'calendar', action: 'disconnect' },
      'mail-connect': { kind: 'mail', action: 'connect' },
      'mail-disconnect': { kind: 'mail', action: 'disconnect' },
      'local-install': { kind: 'local', action: 'install' },
      'offline-on': { kind: 'local', action: 'offline-on' },
      'offline-off': { kind: 'local', action: 'offline-off' }
    }
    const i = map[action]
    if (!i) return '알 수 없는 동작이에요.'
    const r = await this.run(i, 'ui')
    this.h.send('hub:changed', {})
    return r ?? ''
  }

  /** ipcMain.handle 래퍼를 받아 비서 기능 IPC 등록 */
  registerIpc(h: <A extends unknown[], R>(ch: string, fn: (...a: A) => R | Promise<R>) => void): void {
    h('schedule:list', () => this.scheduleSnapshot())
    h('schedule:add', (text: string) => {
      const r = parseSchedule(text, new Date(this.now()))
      if (!r || r.action !== 'add') return { ok: false, message: '시간을 알아듣지 못했어요. 예) "10분 뒤에 알려줘", "내일 오전 9시에 회의"' }
      const t = this.scheduler.add(r.spec, 'ui')
      this.h.send('schedule:changed', this.scheduleSnapshot())
      return { ok: true, message: this.addedText(t) }
    })
    h('schedule:cancel', (id: string) => {
      const hit = this.scheduler.cancel(id, 'ui')
      this.h.send('schedule:changed', this.scheduleSnapshot())
      return hit.length > 0
    })
    h('hub:status', () => this.uiStatus())
    h('hub:action', (a: string) => this.uiAction(a))
    h('hub:setAlertMinutes', (n: number) => {
      const v = Math.max(0, Math.min(120, Math.round(Number(n) || 0)))
      const before = this.h.settings.get().calendar.alertMinutes
      const next = this.h.settings.update({ calendar: { alertMinutes: v } })
      this.h.audit({ action: 'settings.changed', provider: 'jarvis', detail: { keys: ['calendar'], before: { alertMinutes: before }, after: { alertMinutes: v } } })
      this.h.send('settings:changed', next)
      return v
    })
  }
}

function modeLabel(m: 'auto' | 'always' | 'off'): string {
  return m === 'always' ? '오프라인 모드(로컬 모델만)' : m === 'off' ? '로컬 모델 끔' : '자동(모델 연결이 없을 때만 로컬 모델)'
}
