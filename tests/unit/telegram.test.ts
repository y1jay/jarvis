import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseTelegramIntent, splitText, TelegramBot, type TgAuditAction, type TgIncoming } from '../../src/main/telegram'

const TOKEN = '123:ABC'
let srv: Server
let api = ''
let updates: Array<Record<string, unknown>> = []
let calls: Array<{ method: string; body: Record<string, any> }> = []
let failNext: number[] = []
let nextId = 1

beforeEach(async () => {
  updates = []
  calls = []
  failNext = []
  nextId = 1
  srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const method = (req.url ?? '').split('/').pop()!
      const body = raw ? JSON.parse(raw) : {}
      calls.push({ method, body })
      res.setHeader('content-type', 'application/json')
      if (!(req.url ?? '').includes(`/bot${TOKEN}/`)) return void ((res.statusCode = 401), res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' })))
      const f = failNext.shift()
      if (f) return void ((res.statusCode = f), res.end(JSON.stringify({ ok: false, error_code: f, description: 'boom' })))
      if (method === 'getMe') return void res.end(JSON.stringify({ ok: true, result: { id: 1, username: 'jarvis_test_bot' } }))
      if (method === 'getUpdates') return void res.end(JSON.stringify({ ok: true, result: updates.filter((u) => (u.update_id as number) >= body.offset) }))
      if (method === 'sendMessage') return void res.end(JSON.stringify({ ok: true, result: { message_id: 100 + nextId++ } }))
      res.end(JSON.stringify({ ok: true, result: true }))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  api = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
})
afterEach(() => void srv.close())

const msg = (id: number, chat: number, text: string, ageSec = 5): Record<string, unknown> => ({ update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000) - ageSec, text, chat: { id: chat, type: 'private' }, from: { first_name: '준' } } })
const wait = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('시간 초과')
    await new Promise((r) => setTimeout(r, 15))
  }
}

function make(owner: number | null = 42, state = join(mkdtempSync(join(tmpdir(), 'jarvis-tg-')), 'tg.json'), token: string | undefined = TOKEN) {
  const got = { msgs: [] as TgIncoming[], stale: [] as TgIncoming[], paired: [] as Array<[number, string]>, cbs: [] as Array<[string, number, number]>, audits: [] as Array<[TgAuditAction, Record<string, unknown>]> }
  let ownerId = owner
  const bot = new TelegramBot({
    token: () => token,
    owner: () => ownerId,
    stateFile: state,
    api,
    pollSec: 0,
    retryMs: 10,
    onMessage: (m) => got.msgs.push(m),
    onStale: (m) => got.stale.push(m),
    onPaired: (c, n) => ((ownerId = c), got.paired.push([c, n])),
    onCallback: (d, c, m) => got.cbs.push([d, c, m]),
    audit: (a, d) => got.audits.push([a, d])
  })
  return { bot, got, state }
}

describe('TelegramBot', () => {
  it('verify: 봇 이름 확인', async () => {
    const { bot } = make()
    expect(await bot.verify()).toEqual({ id: 1, username: 'jarvis_test_bot' })
    expect(bot.botName).toBe('jarvis_test_bot')
  })

  it('내 채팅의 메시지만 처리하고, 모르는 사람은 응답 없이 무시(이력만)', async () => {
    const { bot, got } = make(42)
    updates = [msg(1, 99, '크롬 열어줘'), msg(2, 42, '오늘 일정 알려줘')]
    bot.start()
    await wait(() => got.msgs.length === 1)
    bot.stop()
    expect(got.msgs[0]).toMatchObject({ chatId: 42, text: '오늘 일정 알려줘' })
    expect(got.audits.find(([a]) => a === 'telegram.blocked')?.[1]).toMatchObject({ chatId: 99 })
    // 낯선 사람에게는 아무것도 보내지 않았다
    expect(calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0)
    // 이력에는 메시지 내용이 아니라 글자 수만
    expect(JSON.stringify(got.audits)).not.toContain('크롬 열어줘')
  })

  it('페어링: 틀린 코드는 무시, 맞는 코드는 한 번만 (만료 후엔 안 됨)', async () => {
    const { bot, got } = make(null)
    const code = bot.newPairingCode()
    expect(code).toMatch(/^\d{6}$/)
    updates = [msg(1, 7, '/start 000000'), msg(2, 7, `/start ${code}`), msg(3, 8, code)]
    bot.start()
    await wait(() => got.paired.length === 1 && got.audits.some(([a]) => a === 'telegram.blocked'))
    await new Promise((r) => setTimeout(r, 120))
    bot.stop()
    expect(got.paired).toEqual([[7, '준']]) // 8번 채팅은 같은 코드를 써도 이미 소모됨
    expect(got.msgs).toHaveLength(0)
  })

  it('페어링 코드는 10분이 지나면 만료', async () => {
    let t = 1_000_000
    const got: number[] = []
    const bot = new TelegramBot({ token: () => TOKEN, owner: () => null, stateFile: join(mkdtempSync(join(tmpdir(), 'jarvis-tg-')), 's.json'), api, pollSec: 0, retryMs: 10, now: () => t, onMessage: () => undefined, onStale: () => undefined, onPaired: (c) => void got.push(c), onCallback: () => undefined, audit: () => undefined })
    const code = bot.newPairingCode()
    t += 11 * 60_000
    updates = [{ update_id: 1, message: { message_id: 1, date: Math.floor(t / 1000), text: code, chat: { id: 5, type: 'private' }, from: { first_name: 'x' } } }]
    bot.start()
    await new Promise((r) => setTimeout(r, 150))
    bot.stop()
    expect(got).toEqual([])
  })

  it('PC 가 꺼져 있는 동안 온 오래된(30분+) 메시지는 자동 실행하지 않고 확인으로 넘긴다', async () => {
    const { bot, got } = make(42)
    updates = [msg(1, 42, '어제 시킨 배포해줘', 3 * 3600), msg(2, 42, '방금 한 말', 5 * 60)]
    bot.start()
    await wait(() => got.msgs.length === 1 && got.stale.length === 1)
    bot.stop()
    expect(got.stale[0].text).toBe('어제 시킨 배포해줘')
    expect(got.msgs[0].text).toBe('방금 한 말')
    expect(got.audits.find(([a]) => a === 'telegram.stale')?.[1]).toMatchObject({ ageMin: 180 })
  })

  it('버튼(callback): 내 채팅만, answerCallbackQuery 로 응답', async () => {
    const { bot, got } = make(42)
    updates = [
      { update_id: 1, callback_query: { id: 'cb1', data: 'approve:x', message: { message_id: 55, chat: { id: 42 } } } },
      { update_id: 2, callback_query: { id: 'cb2', data: 'approve:y', message: { message_id: 56, chat: { id: 99 } } } }
    ]
    bot.start()
    await wait(() => got.cbs.length === 1 && calls.filter((c) => c.method === 'answerCallbackQuery').length === 2)
    bot.stop()
    expect(got.cbs).toEqual([['approve:x', 42, 55]])
  })

  it('받은 위치(offset)를 저장해 재시작해도 같은 메시지를 다시 실행하지 않는다', async () => {
    const a = make(42)
    updates = [msg(10, 42, '한 번만')]
    a.bot.start()
    await wait(() => a.got.msgs.length === 1)
    a.bot.stop()
    expect(JSON.parse(readFileSync(a.state, 'utf8')).offset).toBe(11)
    const b = make(42, a.state)
    b.bot.start()
    await new Promise((r) => setTimeout(r, 150))
    b.bot.stop()
    expect(b.got.msgs).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'getUpdates').at(-1)!.body.offset).toBe(11)
  })

  it('send: 긴 글은 나눠 보내고 버튼은 마지막 조각에 붙인다', async () => {
    const { bot } = make(42)
    const long = Array.from({ length: 300 }, (_, i) => `줄 ${i} ${'가'.repeat(30)}`).join('\n')
    const id = await bot.send(42, long, [[{ text: '승인', data: 'approve:1' }, { text: '거절', data: 'deny:1' }]])
    const sends = calls.filter((c) => c.method === 'sendMessage')
    expect(sends.length).toBeGreaterThan(1)
    expect(sends.every((c) => c.body.text.length <= 4096)).toBe(true)
    expect(sends[0].body.reply_markup).toBeUndefined()
    expect(sends.at(-1)!.body.reply_markup.inline_keyboard[0].map((b: { callback_data: string }) => b.callback_data)).toEqual(['approve:1', 'deny:1'])
    expect(id).toBeGreaterThan(100)
  })

  it('sendOwner: 연결 전이면 아무것도 보내지 않는다', async () => {
    const { bot } = make(null)
    expect(await bot.sendOwner('안녕')).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('일시 오류(500)는 다시 시도해서 이어간다', async () => {
    const { bot, got } = make(42)
    failNext = [500, 500]
    updates = [msg(1, 42, '복구 뒤 처리')]
    bot.start()
    await wait(() => got.msgs.length === 1)
    bot.stop()
    expect(got.audits.filter(([a]) => a === 'telegram.error').length).toBe(1) // 도배 방지: 한 번만
  })

  it('토큰이 잘못되면(401) 계속 두드리지 않고 멈춘다', async () => {
    const { bot, got } = make(42, undefined, 'wrong:token')
    bot.start()
    await wait(() => !bot.active)
    expect(calls.filter((c) => c.method === 'getUpdates')).toHaveLength(1)
    expect(got.audits.some(([a, d]) => a === 'telegram.error' && /토큰/.test(String(d.message)))).toBe(true)
  })
})

describe('보조 함수', () => {
  it('splitText', () => {
    expect(splitText('짧은 글')).toEqual(['짧은 글'])
    expect(splitText('')).toEqual(['(빈 응답)'])
    expect(splitText('가'.repeat(9000)).every((c) => c.length <= 3900)).toBe(true)
  })
  it('parseTelegramIntent', () => {
    expect(parseTelegramIntent('텔레그램 연결해줘')).toBe('connect')
    expect(parseTelegramIntent('휴대폰이랑 텔레그램으로 연동해줘')).toBe('connect')
    expect(parseTelegramIntent('텔레그램 연결 끊어줘')).toBe('disconnect')
    expect(parseTelegramIntent('텔레그램 연결 상태 알려줘')).toBe('status')
    expect(parseTelegramIntent('텔레그램 앱 열어줘')).toBeNull()
    expect(parseTelegramIntent('카톡 연결해줘')).toBeNull()
  })
})
