// 텔레그램 봇 — PC 밖(휴대폰)에서 JARVIS 에게 말 걸기. 서버 없이 이 PC 가 직접 getUpdates(롱폴링)로 받는다.
//  - PC 가 꺼져 있는 동안 온 메시지는 텔레그램 서버에 쌓여 있다가 켜질 때 받는다 (최대 약 24시간)
//  - 오래된(기본 30분 이상) 메시지는 자동 실행하지 않고 "지금 실행할까요?" 로 먼저 묻는다 — 어제 한 말이 오늘 갑자기 실행되지 않게
//  - 연결한 사람(페어링된 chat)의 메시지만 처리한다. 모르는 사람은 무시하고 이력만 남긴다
//  - 보안: 토큰은 OS 키체인(safeStorage)으로 암호화해 저장 (호출하는 쪽 SecretStore)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomInt } from 'node:crypto'

export const TELEGRAM_API = 'https://api.telegram.org'
export const STALE_AFTER_MS = 30 * 60_000
const PAIR_TTL_MS = 10 * 60_000

export interface TgIncoming {
  chatId: number
  messageId: number
  text: string
  /** 메시지가 만들어진 시각 (ms) */
  at: number
  fromName: string
}

export interface TgButton {
  text: string
  data: string
}

export type TgAuditAction = 'telegram.connect' | 'telegram.pair' | 'telegram.unpair' | 'telegram.message' | 'telegram.reply' | 'telegram.blocked' | 'telegram.stale' | 'telegram.error'

export interface TelegramOptions {
  token: () => string | undefined
  /** 연결된(페어링된) 내 chat id. 없으면 아직 연결 전 */
  owner: () => number | null
  stateFile: string
  onMessage: (m: TgIncoming) => void
  /** 오래된 메시지 (확인 후 실행) */
  onStale: (m: TgIncoming) => void
  onPaired: (chatId: number, name: string) => void
  onCallback: (data: string, chatId: number, messageId: number) => void
  audit: (action: TgAuditAction, detail: Record<string, unknown>) => void
  api?: string
  f?: typeof fetch
  now?: () => number
  /** 롱폴링 대기 (초). 테스트에서는 0 */
  pollSec?: number
  /** 오류 뒤 재시도 간격 (ms) */
  retryMs?: number
  staleAfterMs?: number
}

interface Update {
  update_id: number
  message?: { message_id: number; date: number; text?: string; chat: { id: number; type: string }; from?: { first_name?: string; username?: string } }
  callback_query?: { id: string; data?: string; message?: { message_id: number; chat: { id: number } } }
}

export class TelegramBot {
  private offset = 0
  private running = false
  private abort: AbortController | null = null
  private pair: { code: string; until: number } | null = null
  private username: string | null = null
  private lastErrorAudit = 0
  private readonly api: string
  private readonly f: typeof fetch
  private readonly now: () => number

  constructor(private readonly o: TelegramOptions) {
    this.api = o.api ?? TELEGRAM_API
    this.f = o.f ?? fetch
    this.now = o.now ?? Date.now
    mkdirSync(dirname(o.stateFile), { recursive: true })
    if (existsSync(o.stateFile)) {
      try {
        this.offset = (JSON.parse(readFileSync(o.stateFile, 'utf8')) as { offset?: number }).offset ?? 0
      } catch {
        this.offset = 0
      }
    }
  }

  get botName(): string | null {
    return this.username
  }
  get active(): boolean {
    return this.running
  }

  private async call<T>(method: string, body: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs = 15_000): Promise<T> {
    const token = this.o.token()
    if (!token) throw new Error('텔레그램 봇 토큰이 없습니다.')
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (signal) signals.push(signal)
    const r = await this.f(`${this.api}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.any(signals) })
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; error_code?: number }
    if (!r.ok || !j.ok) throw Object.assign(new Error(j.description ?? `텔레그램 오류 (${r.status})`), { code: j.error_code ?? r.status })
    return j.result as T
  }

  /** 토큰이 맞는지 확인하고 봇 이름을 얻는다 */
  async verify(): Promise<{ id: number; username: string }> {
    const me = await this.call<{ id: number; username: string }>('getMe')
    this.username = me.username
    return me
  }

  /** 페어링 코드 만들기 (10분 유효, 한 번만 쓸 수 있음). 이 코드를 봇에게 보낸 사람이 "나"가 된다 */
  newPairingCode(): string {
    const code = String(randomInt(100000, 1000000))
    this.pair = { code, until: this.now() + PAIR_TTL_MS }
    return code
  }

  async send(chatId: number, text: string, buttons?: TgButton[][]): Promise<number | null> {
    let last: number | null = null
    const chunks = splitText(text)
    for (let i = 0; i < chunks.length; i++) {
      const markup = buttons && i === chunks.length - 1 ? { reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {}
      const r = await this.call<{ message_id: number }>('sendMessage', { chat_id: chatId, text: chunks[i], ...markup })
      last = r.message_id
    }
    return last
  }

  async edit(chatId: number, messageId: number, text: string): Promise<void> {
    await this.call('editMessageText', { chat_id: chatId, message_id: messageId, text: text.slice(0, 4000), reply_markup: { inline_keyboard: [] } }).catch(() => undefined)
  }

  /** 연결된 내 채팅으로 보내기 (연결 전이면 아무것도 안 함) */
  async sendOwner(text: string, buttons?: TgButton[][]): Promise<number | null> {
    const id = this.o.owner()
    if (id === null) return null
    try {
      return await this.send(id, text, buttons)
    } catch (e) {
      this.reportError(e)
      return null
    }
  }

  start(): void {
    if (this.running) return
    this.running = true
    void this.loop()
  }

  stop(): void {
    this.running = false
    this.abort?.abort()
  }

  private reportError(e: unknown): void {
    // 같은 장애로 이력이 도배되지 않게 10분에 한 번만
    if (this.now() - this.lastErrorAudit < 10 * 60_000) return
    this.lastErrorAudit = this.now()
    this.o.audit('telegram.error', { message: String((e as Error).message ?? e).slice(0, 200) })
  }

  private saveOffset(): void {
    writeFileSync(this.o.stateFile, JSON.stringify({ offset: this.offset }), 'utf8')
  }

  private async loop(): Promise<void> {
    let failures = 0
    const startedAt = this.now()
    while (this.running) {
      try {
        this.abort = new AbortController()
        const poll = this.o.pollSec ?? 25
        const updates = await this.call<Update[]>('getUpdates', { offset: this.offset, timeout: poll, allowed_updates: ['message', 'callback_query'] }, this.abort.signal, (poll + 10) * 1000)
        failures = 0
        for (const u of updates) {
          this.offset = u.update_id + 1
          try {
            await this.handle(u, startedAt)
          } catch (e) {
            this.reportError(e)
          }
        }
        if (updates.length) this.saveOffset()
        // 테스트 등에서 pollSec=0 이면 바로 다시 돌지 않게 잠깐 쉰다
        if (poll === 0) await sleep(20)
      } catch (e) {
        if (!this.running) return
        failures++
        // 토큰이 폐기/잘못됨(401·404)이면 계속 두드리지 않고 멈춘다
        const code = (e as { code?: number }).code
        if (code === 401 || code === 404) {
          this.reportError(new Error('텔레그램 봇 토큰이 올바르지 않습니다. 다시 연결해 주세요.'))
          this.running = false
          return
        }
        this.reportError(e)
        await sleep(Math.min(60_000, (this.o.retryMs ?? 2000) * 2 ** Math.min(failures - 1, 5)))
      }
    }
  }

  private async handle(u: Update, startedAt: number): Promise<void> {
    if (u.callback_query) {
      const cq = u.callback_query
      const chatId = cq.message?.chat.id
      await this.call('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => undefined)
      if (chatId !== undefined && chatId === this.o.owner() && cq.data) this.o.onCallback(cq.data, chatId, cq.message!.message_id)
      else this.o.audit('telegram.blocked', { kind: 'callback', chatId: chatId ?? null })
      return
    }
    const m = u.message
    if (!m || !m.text) return
    const chatId = m.chat.id
    const name = m.from?.first_name ?? m.from?.username ?? String(chatId)
    const owner = this.o.owner()

    // 1) 페어링: 연결 전이거나 새로 연결하는 중일 때 코드를 보낸 사람이 주인
    const code = /^\/?(?:start\s+)?(\d{6})$/.exec(m.text.trim())?.[1]
    if (code && this.pair && this.now() <= this.pair.until && code === this.pair.code && m.chat.type === 'private') {
      this.pair = null
      this.o.audit('telegram.pair', { chatId, name, replaced: owner !== null && owner !== chatId })
      this.o.onPaired(chatId, name)
      return
    }
    // 2) 연결된 내 채팅이 아니면 무시 (응답하지 않는다 — 봇이 있다는 것도 알리지 않음)
    if (owner === null || chatId !== owner) {
      this.o.audit('telegram.blocked', { kind: 'message', chatId, name, chars: m.text.length })
      return
    }
    const at = m.date * 1000
    const msg: TgIncoming = { chatId, messageId: m.message_id, text: m.text.trim(), at, fromName: name }
    // 3) PC 가 꺼져 있는 동안 온 오래된 말은 먼저 확인
    if (at < startedAt && this.now() - at > (this.o.staleAfterMs ?? STALE_AFTER_MS)) {
      this.o.audit('telegram.stale', { chatId, ageMin: Math.round((this.now() - at) / 60_000), chars: msg.text.length })
      this.o.onStale(msg)
      return
    }
    this.o.audit('telegram.message', { chatId, chars: msg.text.length })
    this.o.onMessage(msg)
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 텔레그램은 한 메시지 4096자까지 — 줄바꿈 기준으로 나눈다 */
export function splitText(text: string, max = 3900): string[] {
  if (text.length <= max) return [text || '(빈 응답)']
  const out: string[] = []
  let cur = ''
  for (const line of text.split('\n')) {
    if ((cur + '\n' + line).length > max) {
      if (cur) out.push(cur)
      cur = line
      while (cur.length > max) {
        out.push(cur.slice(0, max))
        cur = cur.slice(max)
      }
    } else cur = cur ? cur + '\n' + line : line
  }
  if (cur) out.push(cur)
  return out
}

/** 말로 하는 연결 명령 */
export function parseTelegramIntent(text: string): 'connect' | 'disconnect' | 'status' | null {
  const t = text.trim().replace(/[.!?]+$/, '')
  if (!/(텔레그램|텔레\s*그램|telegram)/i.test(t) || t.length > 40) return null
  if (/(끊|해제|연결\s*취소|로그아웃|꺼\s*줘|끄)/.test(t)) return 'disconnect'
  if (/(상태|연결\s*(됐|되어|돼)|확인)/.test(t) && !/(연결해|붙여)/.test(t)) return 'status'
  if (/(연결|연동|붙여|설정|등록|봇|휴대폰|폰)/.test(t)) return 'connect'
  return null
}
