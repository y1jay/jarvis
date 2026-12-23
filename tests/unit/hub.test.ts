// AssistantHub 통합 테스트: 텔레그램(가짜 서버) · 예약/놓친 작업 · 캘린더 알림 · 메일 승인 · 설정 화면 IPC
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssistantHub, type HubHost } from '../../src/main/hub'
import { SettingsStore } from '../../src/main/settings'
import { SecretStore } from '../../src/main/secrets'

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ'
let srv: Server
let api = ''
let updates: Array<Record<string, unknown>> = []
let calls: Array<{ method: string; body: Record<string, any> }> = []
let nextMsg = 1
const hubs: AssistantHub[] = []

beforeEach(async () => {
  updates = []
  calls = []
  nextMsg = 1
  srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const method = (req.url ?? '').split('/').pop()!
      const body = raw ? JSON.parse(raw) : {}
      calls.push({ method, body })
      res.setHeader('content-type', 'application/json')
      if (!(req.url ?? '').includes(`/bot${TOKEN}/`)) return void ((res.statusCode = 401), res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' })))
      if (method === 'getMe') return void res.end(JSON.stringify({ ok: true, result: { id: 1, username: 'jarvis_test_bot' } }))
      if (method === 'getUpdates') return void res.end(JSON.stringify({ ok: true, result: updates.filter((u) => (u.update_id as number) >= body.offset) }))
      if (method === 'sendMessage') return void res.end(JSON.stringify({ ok: true, result: { message_id: 500 + nextMsg++ } }))
      res.end(JSON.stringify({ ok: true, result: true }))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  api = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
})
afterEach(() => {
  for (const h of hubs.splice(0)) h.stop()
  srv.close()
})

const wait = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('시간 초과')
    await new Promise((r) => setTimeout(r, 15))
  }
}
const tgMsg = (id: number, chat: number, text: string, ageSec = 3): Record<string, unknown> => ({ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000) - ageSec, text, chat: { id: chat, type: 'private' }, from: { first_name: '준' } } })
const sent = (): Array<Record<string, any>> => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body)

const cipher = { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8') }

function setup(opts: { dir?: string; clock?: { t: number }; answers?: Array<string | null>; approve?: boolean; fetchImpl?: typeof fetch } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'jarvis-hub-'))
  const clock = opts.clock ?? { t: Date.now() }
  const settings = new SettingsStore(join(dir, 'settings.json'))
  const secrets = new SecretStore(join(dir, 'secrets.json'), cipher)
  const log = {
    audits: [] as Array<{ action: string; target?: string; detail?: Record<string, unknown> }>,
    spoken: [] as string[],
    notified: [] as string[],
    sends: [] as Array<[string, unknown]>,
    jobs: [] as Array<{ prompt: string; via: string; silent?: boolean }>,
    approvals: [] as Array<{ title: string; detail: string }>,
    responded: [] as Array<Record<string, unknown>>,
    asked: [] as string[]
  }
  const answers = [...(opts.answers ?? [])]
  const host: HubHost = {
    userData: dir,
    settings,
    secrets,
    audit: (i) => void log.audits.push(i as never),
    send: (c, p) => void log.sends.push([c, p]),
    speak: (t) => void log.spoken.push(t),
    notify: (t, b) => void log.notified.push(`${t}: ${b}`),
    ask: async (q) => (log.asked.push(q), answers.shift() ?? null),
    approve: async (title, detail) => (log.approvals.push({ title, detail }), opts.approve ?? false),
    startJob: (prompt, via, o) => (log.jobs.push({ prompt, via, silent: o?.silent }), { jobId: `j${log.jobs.length}` }),
    interrupt: vi.fn(async () => undefined),
    respondApproval: (r) => void log.responded.push(r as never),
    pendingQuestions: () => [],
    answerQuestion: () => true,
    screenshot: async () => ({ ok: false, message: 'no' }),
    openApp: async () => 'ok',
    openFolder: async () => 'ok',
    openUrl: async () => 'ok',
    assistantName: () => '자비스',
    memory: () => '',
    hasCloud: async () => true,
    now: () => clock.t,
    fetchImpl: opts.fetchImpl,
    ollamaUrl: 'http://127.0.0.1:1',
    telegramApi: api,
    telegramPollSec: 0
  }
  const hub = new AssistantHub(host)
  hubs.push(hub)
  return { hub, settings, secrets, log, dir, clock }
}

/** 텔레그램이 이미 연결된 상태로 시작 */
function paired() {
  const s = setup()
  s.secrets.set('telegram.token', TOKEN)
  s.settings.update({ telegram: { enabled: true, ownerChatId: 42, ownerName: '준', botName: 'jarvis_test_bot' } })
  return s
}

describe('텔레그램 연결·처리', () => {
  it('"텔레그램 연결해줘" → 토큰 확인 → 페어링 코드 → 내 채팅 등록, 토큰은 이력/설정에 남지 않는다', async () => {
    const s = setup({ answers: [TOKEN] })
    const r = await s.hub.tryHandle('텔레그램 연결해줘', { id: 'x', via: 'text' })
    expect(r).toContain('@jarvis_test_bot')
    const code = /\/start (\d{6})/.exec(r ?? '')?.[1]
    expect(code).toBeTruthy()
    expect(s.secrets.has('telegram.token')).toBe(true)
    updates = [tgMsg(1, 42, `/start ${code}`)]
    await wait(() => s.settings.get().telegram.ownerChatId === 42)
    expect(s.settings.get().telegram.ownerName).toBe('준')
    await wait(() => sent().some((b) => String(b.text).includes('연결됐어요')))
    const dump = JSON.stringify([s.log.audits, s.settings.get(), s.log.sends])
    expect(dump).not.toContain(TOKEN)
    expect(s.log.audits.map((a) => a.action)).toEqual(expect.arrayContaining(['telegram.connect', 'telegram.pair']))
    // 토큰 질문은 비밀 입력(secret) 이어야 한다 → 질문 문구에 토큰이 새지 않음
    expect(s.log.asked[0]).not.toContain(TOKEN)
  })

  it('틀린 토큰 모양은 저장하지 않고 안내', async () => {
    const s = setup({ answers: ['abc'] })
    const r = await s.hub.tryHandle('텔레그램 연결해줘', { id: 'x', via: 'text' })
    expect(r).toContain('토큰 모양')
    expect(s.secrets.has('telegram.token')).toBe(false)
  })

  it('내 채팅 메시지 → 조용한(silent) 작업으로 실행 → 끝나면 답장 + 이력, 낯선 사람은 무응답', async () => {
    const s = paired()
    updates = [tgMsg(1, 99, '크롬 열어줘'), tgMsg(2, 42, '메모장 열어줘')]
    s.hub.start()
    await wait(() => s.log.jobs.length === 1)
    expect(s.log.jobs[0]).toEqual({ prompt: '메모장 열어줘', via: 'text', silent: true })
    s.hub.onJobDone({ id: 'j1', answer: '메모장을 열었어요', status: 'done' })
    await wait(() => sent().some((b) => b.text === '메모장을 열었어요' && b.chat_id === 42))
    expect(sent().every((b) => b.chat_id === 42)).toBe(true) // 낯선 사람(99)에게는 아무것도 안 보냄
    const acts = s.log.audits.map((a) => a.action)
    expect(acts).toEqual(expect.arrayContaining(['telegram.blocked', 'telegram.message', 'telegram.reply']))
    // 메시지 본문은 이력에 없다 (글자 수만)
    expect(JSON.stringify(s.log.audits)).not.toContain('메모장 열어줘')
  })

  it('오류로 끝난 작업은 ⚠️ 로 알린다', async () => {
    const s = paired()
    updates = [tgMsg(1, 42, '뭔가 해줘')]
    s.hub.start()
    await wait(() => s.log.jobs.length === 1)
    s.hub.onJobDone({ id: 'j1', answer: '실패했어요', status: 'error' })
    await wait(() => sent().some((b) => String(b.text).startsWith('⚠️ 실패했어요')))
  })

  it('승인 요청 미러: 텔레그램 작업 중일 때만 버튼 전송, 버튼 → 승인 응답(via=telegram)', async () => {
    const s = paired()
    const req = { id: 'a1', title: '[claude] git push', detail: 'origin main', kind: 'command', provider: 'claude' } as never
    s.hub.mirrorApproval(req) // 텔레그램 작업이 없을 땐 보내지 않는다
    await new Promise((r) => setTimeout(r, 60))
    expect(sent()).toHaveLength(0)

    updates = [tgMsg(1, 42, '푸시해줘')]
    s.hub.start()
    await wait(() => s.log.jobs.length === 1)
    s.hub.mirrorApproval(req)
    await wait(() => sent().some((b) => JSON.stringify(b).includes('ap:y:a1')))
    const msgId = 500 + nextMsg - 1
    updates.push({ update_id: 2, callback_query: { id: 'cb1', data: 'ap:y:a1', message: { message_id: msgId, chat: { id: 42 } } } })
    await wait(() => s.log.responded.length === 1)
    expect(s.log.responded[0]).toMatchObject({ id: 'a1', approved: true, via: 'telegram' })
    // 같은 버튼을 또 눌러도 두 번 승인되지 않는다
    updates.push({ update_id: 3, callback_query: { id: 'cb2', data: 'ap:y:a1', message: { message_id: msgId, chat: { id: 42 } } } })
    await wait(() => calls.filter((c) => c.method === 'answerCallbackQuery').length === 2)
    expect(s.log.responded).toHaveLength(1)
  })

  it('거절 버튼 → approved=false', async () => {
    const s = paired()
    updates = [tgMsg(1, 42, '커밋해줘')]
    s.hub.start()
    await wait(() => s.log.jobs.length === 1)
    s.hub.mirrorApproval({ id: 'a2', title: '[claude] commit', detail: 'x', kind: 'command', provider: 'claude' } as never)
    await wait(() => sent().some((b) => JSON.stringify(b).includes('ap:n:a2')))
    updates.push({ update_id: 2, callback_query: { id: 'cb', data: 'ap:n:a2', message: { message_id: 500 + nextMsg - 1, chat: { id: 42 } } } })
    await wait(() => s.log.responded.length === 1)
    expect(s.log.responded[0]).toMatchObject({ id: 'a2', approved: false, via: 'telegram' })
  })

  it('PC 가 꺼져 있던 동안 온 오래된 메시지는 자동 실행하지 않고 확인 버튼 → 실행 누르면 그때 실행', async () => {
    const s = paired()
    updates = [tgMsg(1, 42, '파일 정리해줘', 3 * 3600)]
    s.hub.start()
    await wait(() => sent().some((b) => JSON.stringify(b).includes('st:y:1')))
    expect(s.log.jobs).toHaveLength(0)
    expect(s.log.audits.some((a) => a.action === 'telegram.stale')).toBe(true)
    updates.push({ update_id: 2, callback_query: { id: 'cb', data: 'st:y:1', message: { message_id: 501, chat: { id: 42 } } } })
    await wait(() => s.log.jobs.length === 1)
    expect(s.log.jobs[0]).toMatchObject({ prompt: '파일 정리해줘', silent: true })
  })

  it('오래된 메시지 → 무시 버튼이면 실행하지 않는다', async () => {
    const s = paired()
    updates = [tgMsg(1, 42, '위험한 일', 5 * 3600)]
    s.hub.start()
    await wait(() => sent().some((b) => JSON.stringify(b).includes('st:n:1')))
    updates.push({ update_id: 2, callback_query: { id: 'cb', data: 'st:n:1', message: { message_id: 501, chat: { id: 42 } } } })
    await wait(() => calls.some((c) => c.method === 'editMessageText'))
    expect(s.log.jobs).toHaveLength(0)
  })

  it('/stop 은 작업을 중단하고, 연결 해제는 토큰·소유자를 지운다', async () => {
    const s = paired()
    updates = [tgMsg(1, 42, '/stop')]
    s.hub.start()
    await wait(() => sent().some((b) => b.text === '멈췄어요.'))
    expect(s.log.jobs).toHaveLength(0)
    const r = await s.hub.tryHandle('텔레그램 연결 끊어줘', { id: 'x', via: 'text' })
    expect(r).toContain('끊었어요')
    expect(s.secrets.has('telegram.token')).toBe(false)
    expect(s.settings.get().telegram.ownerChatId).toBeNull()
    expect(s.log.audits.some((a) => a.action === 'telegram.unpair')).toBe(true)
  })
})

describe('예약·놓친 작업', () => {
  it('"10분 뒤에 알려줘" → 예약 → 시간이 되면 알림·음성·이력', async () => {
    const s = setup()
    const r = await s.hub.tryHandle('10분 뒤에 회의 알려줘', { id: 'x', via: 'text' })
    expect(r).toBeTruthy()
    expect(s.hub.scheduler.list()).toHaveLength(1)
    expect(s.log.audits.some((a) => a.action === 'schedule.add')).toBe(true)
    await s.hub.scheduler.tick()
    expect(s.log.notified).toHaveLength(0) // 아직
    s.clock.t += 10 * 60_000 + 1000
    await s.hub.scheduler.tick()
    expect(s.log.notified.join('\n')).toContain('회의')
    expect(s.log.spoken.length).toBeGreaterThan(0)
    expect(s.log.audits.some((a) => a.action === 'schedule.fire')).toBe(true)
    expect(s.hub.scheduler.list()).toHaveLength(0)
  })

  it('PC 가 꺼져 있던 동안 지난 알림은 켜질 때 "늦었다"고 알려준다 (재시작 후에도 유지)', async () => {
    const clock = { t: Date.now() }
    const a = setup({ clock })
    await a.hub.tryHandle('30분 뒤에 약 먹기 알려줘', { id: 'x', via: 'text' })
    a.hub.stop()
    clock.t += 3 * 3600_000 // 3시간 꺼져 있었음
    const b = setup({ dir: a.dir, clock })
    expect(b.hub.scheduler.list()).toHaveLength(1)
    b.hub.start()
    await wait(() => b.log.audits.some((x) => x.action === 'schedule.missed'))
    expect(b.log.notified.join('\n')).toContain('약 먹기')
    expect(b.log.spoken.join('\n')).toMatch(/꺼져|늦/)
  })

  it('UI 에서 추가·취소 (IPC)', async () => {
    const s = setup()
    const handlers = new Map<string, (...a: any[]) => any>()
    s.hub.registerIpc((ch, fn) => void handlers.set(ch, fn as never))
    expect(await handlers.get('schedule:add')!('아무말')).toMatchObject({ ok: false })
    const r = await handlers.get('schedule:add')!('5분 뒤에 알려줘')
    expect(r.ok).toBe(true)
    const snap = await handlers.get('schedule:list')!()
    expect(snap.active).toHaveLength(1)
    expect(await handlers.get('schedule:cancel')!(snap.active[0].id)).toBe(true)
    expect((await handlers.get('schedule:list')!()).active).toHaveLength(0)
    expect(s.log.audits.map((a) => a.action)).toEqual(expect.arrayContaining(['schedule.add', 'schedule.cancel']))
    expect(s.log.sends.some(([c]) => c === 'schedule:changed')).toBe(true)
  })
})

describe('캘린더 알림', () => {
  const ics = (start: number): string => {
    const f = (t: number): string => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:ev1', `DTSTART:${f(start)}`, `DTEND:${f(start + 3600_000)}`, 'SUMMARY:주간 회의', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
  }

  it('일정 N분 전에 한 번만 알린다 (중복 없음)', async () => {
    const clock = { t: Date.now() }
    const fetchImpl = (async () => new Response(ics(clock.t + 5 * 60_000))) as typeof fetch
    const s = setup({ clock, fetchImpl })
    s.secrets.set('calendar.sources', JSON.stringify([{ name: '내 캘린더', url: 'https://example.test/c.ics' }]))
    await (s.hub as any).calendarTick()
    expect(s.log.spoken.join('\n')).toContain('주간 회의')
    expect(s.log.notified.join('\n')).toContain('주간 회의')
    expect(s.log.audits.filter((a) => a.action === 'calendar.alert')).toHaveLength(1)
    await (s.hub as any).calendarTick()
    expect(s.log.audits.filter((a) => a.action === 'calendar.alert')).toHaveLength(1)
  })

  it('알림 0분이면 알리지 않는다', async () => {
    const clock = { t: Date.now() }
    const fetchImpl = (async () => new Response(ics(clock.t + 5 * 60_000))) as typeof fetch
    const s = setup({ clock, fetchImpl })
    s.secrets.set('calendar.sources', JSON.stringify([{ name: 'c', url: 'https://example.test/c.ics' }]))
    s.settings.update({ calendar: { alertMinutes: 0 } })
    await (s.hub as any).calendarTick()
    expect(s.log.spoken).toHaveLength(0)
  })

  it('연결된 캘린더가 있으면 "오늘 일정" 은 허브가 답한다 (연결 전에는 null → 기존 흐름)', async () => {
    const clock = { t: Date.now() }
    const fetchImpl = (async () => new Response(ics(clock.t + 60 * 60_000))) as typeof fetch
    const s = setup({ clock, fetchImpl })
    expect(await s.hub.tryHandle('오늘 일정 알려줘', { id: 'x', via: 'text' })).toBeNull()
    s.secrets.set('calendar.sources', JSON.stringify([{ name: 'c', url: 'https://example.test/c.ics' }]))
    const r = await s.hub.tryHandle('이번 주 일정 알려줘', { id: 'x', via: 'text' })
    expect(r).toContain('주간 회의')
    expect(s.log.audits.some((a) => a.action === 'calendar.read')).toBe(true)
  })
})

describe('메일 보내기는 항상 승인 후', () => {
  function mailHub(approve: boolean) {
    const s = setup({ approve })
    s.secrets.set('mail.password', 'SUPERSECRETPW')
    // 실제 메일 서버에 닿지 않게 닫힌 로컬 포트
    s.settings.update({ mail: { address: 'me@example.test', imapHost: '127.0.0.1', imapPort: 1, smtpHost: '127.0.0.1', smtpPort: 1 } })
    return s
  }

  it('연결 전에는 보내지 않고 안내', async () => {
    const s = setup({ approve: true })
    expect(await s.hub.toolApi.mailSend(['a@b.com'], '제목', '본문')).toContain('연결된 메일이 없어요')
    expect(s.log.approvals).toHaveLength(0)
  })

  it('거절하면 전송 시도 자체가 없다', async () => {
    const s = mailHub(false)
    const r = await s.hub.toolApi.mailSend(['a@b.com'], '제목', '본문')
    expect(r).toContain('승인하지 않아')
    expect(s.log.approvals).toHaveLength(1)
    expect(s.log.approvals[0].title).toContain('a@b.com')
    expect(s.log.audits.some((a) => a.action === 'mail.send')).toBe(false)
  })

  it('승인하면 그때 전송을 시도하고(여기서는 서버가 없어 실패) 이력에 남긴다 — 비밀번호는 어디에도 없다', async () => {
    const s = mailHub(true)
    const r = await s.hub.toolApi.mailSend(['a@b.com'], '제목', '본문')
    expect(r).toContain('보내지 못했습니다')
    const a = s.log.audits.find((x) => x.action === 'mail.send')
    expect(a?.detail?.error).toBeTruthy()
    expect(JSON.stringify([s.log.audits, s.log.approvals, r])).not.toContain('SUPERSECRETPW')
  })

  it('헤더 주입 시도(받는 사람에 줄바꿈)는 승인 요청 전에 거부', async () => {
    const s = mailHub(true)
    const r = await s.hub.toolApi.mailSend(['a@b.com\r\nBcc: evil@x.com'], '제목', '본문')
    expect(s.log.approvals).toHaveLength(0)
    expect(r).toBeTruthy()
  })
})

describe('설정 화면·오프라인 모드', () => {
  it('uiStatus: 연결 상태 요약 (비밀값 없음)', async () => {
    const s = paired()
    s.secrets.set('calendar.sources', JSON.stringify([{ name: '내 캘린더', url: 'https://secret.example/private.ics' }]))
    const st = await s.hub.uiStatus()
    expect(st.telegram).toEqual({ connected: true, paired: true, botName: 'jarvis_test_bot', ownerName: '준' })
    expect(st.calendar.sources).toEqual(['내 캘린더'])
    expect(st.local.up).toBe(false) // 127.0.0.1:1 → Ollama 없음
    expect(JSON.stringify(st)).not.toContain('secret.example')
    expect(JSON.stringify(st)).not.toContain(TOKEN)
  })

  it('uiAction: 모르는 동작은 거절', async () => {
    const s = setup()
    expect(await s.hub.uiAction('rm -rf')).toContain('알 수 없는')
    expect(s.log.audits).toHaveLength(0)
  })

  it('오프라인 모드: 로컬 모델이 없으면 켜지 않고 설치를 안내한다', async () => {
    const s = setup()
    const r = await s.hub.uiAction('offline-on')
    expect(r).toContain('로컬 모델이 먼저 필요')
    expect(s.settings.get().local.mode).toBe('auto')
    expect(s.hub.cloudAllowed()).toBe(true)
  })

  it('오프라인 모드: 로컬 모델이 있으면 켜고(클라우드 차단) 끄면 복귀, 이력·설정 반영', async () => {
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/api/version')) return new Response(JSON.stringify({ version: '0.0.0' }))
      if (u.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'gemma4:e2b', size: 1 }] }))
      if (u.endsWith('/api/show')) return new Response(JSON.stringify({ capabilities: ['completion', 'tools'] }))
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    const s = setup({ fetchImpl })
    expect((await s.hub.uiStatus()).local).toMatchObject({ up: true, textModel: 'gemma4:e2b' })
    expect(await s.hub.uiAction('offline-on')).toContain('오프라인 모드를 켰어요')
    expect(s.settings.get().local.mode).toBe('always')
    expect(s.hub.cloudAllowed()).toBe(false)
    expect(s.log.audits.find((a) => a.action === 'local.mode')?.detail).toEqual({ before: 'auto', after: 'always' })
    expect(s.log.sends.some(([c]) => c === 'hub:changed')).toBe(true)
    await s.hub.uiAction('offline-off')
    expect(s.settings.get().local.mode).toBe('auto')
    expect(s.hub.cloudAllowed()).toBe(true)
  })

  it('hub:setAlertMinutes 는 0~120 으로 제한하고 이력을 남긴다', async () => {
    const s = setup()
    const handlers = new Map<string, (...a: any[]) => any>()
    s.hub.registerIpc((ch, fn) => void handlers.set(ch, fn as never))
    expect(await handlers.get('hub:setAlertMinutes')!(999)).toBe(120)
    expect(await handlers.get('hub:setAlertMinutes')!(-5)).toBe(0)
    expect(s.settings.get().calendar.alertMinutes).toBe(0)
    expect(s.log.audits.filter((a) => a.action === 'settings.changed')).toHaveLength(2)
  })

  it('개발 질문은 비서 기능으로 가로채지 않는다', async () => {
    const s = setup()
    expect(await s.hub.tryHandle('이 코드의 스케줄러 모듈 설명해줘', { id: 'x', via: 'text' })).toBeNull()
    expect(s.hub.isIntent('src/main/mail.ts 리팩터링해줘')).toBe(false)
  })
})
