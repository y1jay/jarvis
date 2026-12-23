// 메일 — IMAP(읽기 전용) + SMTP(보내기). 앱 비밀번호(구글·네이버·다음)로 로그인한다. 별도 라이브러리 없이 직접 구현.
//  - 읽기는 EXAMINE(읽기 전용) + BODY.PEEK 만 쓴다 → 메일의 "읽음" 표시가 바뀌지 않는다
//  - 보내기는 호출하는 쪽에서 반드시 사용자 승인을 받는다 (이 파일은 승인 없이 보내지 못하게 막지는 않으므로 jarvis 도구/IPC 에서 강제)
import * as net from 'node:net'
import * as tls from 'node:tls'
import { randomUUID } from 'node:crypto'

export interface MailAccount {
  address: string
  /** 앱 비밀번호 (일반 로그인 비밀번호가 아님) */
  password: string
  imap: { host: string; port: number; secure: boolean }
  smtp: { host: string; port: number; secure: boolean }
}

export interface MailPreset {
  id: string
  label: string
  imap: MailAccount['imap']
  smtp: MailAccount['smtp']
  /** 앱 비밀번호 만드는 곳 안내 */
  help: string
}

export const MAIL_PRESETS: MailPreset[] = [
  { id: 'gmail', label: 'Gmail', imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true }, help: '구글 계정 → 보안 → 2단계 인증을 켠 뒤 "앱 비밀번호" 에서 16자리를 만드세요 (myaccount.google.com/apppasswords).' },
  { id: 'naver', label: '네이버 메일', imap: { host: 'imap.naver.com', port: 993, secure: true }, smtp: { host: 'smtp.naver.com', port: 465, secure: true }, help: '네이버 메일 → 환경설정 → POP3/IMAP 설정에서 IMAP 을 켜고, 2단계 인증을 쓰면 "애플리케이션 비밀번호"를 만드세요.' },
  { id: 'daum', label: '다음·한메일', imap: { host: 'imap.daum.net', port: 993, secure: true }, smtp: { host: 'smtp.daum.net', port: 465, secure: true }, help: '다음 메일 → 환경설정 → IMAP/POP3 에서 IMAP 을 켜세요.' }
]

/** 주소로 서비스 추정. 아웃룩(Microsoft)은 앱 비밀번호 방식 로그인을 더 이상 지원하지 않아 제외 */
export function presetFor(address: string): MailPreset | null {
  const d = address.split('@')[1]?.toLowerCase() ?? ''
  if (d === 'gmail.com' || d === 'googlemail.com') return MAIL_PRESETS[0]
  if (d === 'naver.com') return MAIL_PRESETS[1]
  if (d === 'daum.net' || d === 'hanmail.net' || d === 'kakao.com') return MAIL_PRESETS[2]
  return null
}

export function isUnsupportedMailDomain(address: string): boolean {
  return /@(outlook|hotmail|live|msn)\.[a-z.]+$/i.test(address)
}

// ── MIME 디코딩 ─────────────────────────────────────────────
function textDecoder(charset: string): TextDecoder {
  const c = charset.trim().replace(/^"|"$/g, '').toLowerCase()
  try {
    return new TextDecoder(c === 'ks_c_5601-1987' || c === 'ksc5601' ? 'euc-kr' : c || 'utf-8')
  } catch {
    return new TextDecoder('utf-8')
  }
}

export function decodeBytes(b: Buffer, charset: string): string {
  return textDecoder(charset).decode(b)
}

export function qpDecode(s: string): Buffer {
  const t = s.replace(/=\r?\n/g, '')
  const out: number[] = []
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
      out.push(parseInt(t.slice(i + 1, i + 3), 16))
      i += 2
    } else out.push(t.charCodeAt(i) & 0xff)
  }
  return Buffer.from(out)
}

/** RFC 2047 "=?UTF-8?B?...?=" 머리글 디코딩 */
export function decodeWords(s: string): string {
  const joined = s.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?[^?]+\?[bBqQ]\?)/g, '$1')
  return joined.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, cs: string, enc: string, txt: string) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64') : qpDecode(txt.replace(/_/g, ' '))
    return decodeBytes(bytes, cs)
  })
}

export function parseHeaders(head: string): Map<string, string> {
  const m = new Map<string, string>()
  const lines = head.replace(/\r\n/g, '\n').replace(/\n[ \t]+/g, ' ').split('\n')
  for (const l of lines) {
    const i = l.indexOf(':')
    if (i > 0) {
      const k = l.slice(0, i).trim().toLowerCase()
      if (!m.has(k)) m.set(k, l.slice(i + 1).trim())
    }
  }
  return m
}

function splitMessage(buf: Buffer): { head: string; body: Buffer } {
  const s = buf.toString('latin1')
  const m = /\r?\n\r?\n/.exec(s)
  if (!m) return { head: s, body: Buffer.alloc(0) }
  return { head: s.slice(0, m.index), body: buf.subarray(m.index + m[0].length) }
}

function param(v: string, name: string): string {
  const m = new RegExp(`${name}\\s*=\\s*("([^"]*)"|[^;\\s]+)`, 'i').exec(v)
  return m ? (m[2] ?? m[1]) : ''
}

function htmlToText(h: string): string {
  return h
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(+n))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
}

function decodeBody(body: Buffer, cte: string, charset: string): string {
  const e = cte.trim().toLowerCase()
  let raw: Buffer
  if (e === 'base64') raw = Buffer.from(body.toString('latin1').replace(/\s+/g, ''), 'base64')
  else if (e === 'quoted-printable') raw = qpDecode(body.toString('latin1'))
  else raw = body
  return decodeBytes(raw, charset || 'utf-8')
}

/** 메일 본문에서 읽을 수 있는 글을 뽑는다 (text/plain 우선, 없으면 html 을 글로) */
export function extractText(buf: Buffer, depth = 0): string {
  const { head, body } = splitMessage(buf)
  const h = parseHeaders(head)
  const ct = h.get('content-type') ?? 'text/plain'
  const type = ct.split(';')[0].trim().toLowerCase()
  if (type.startsWith('multipart/') && depth < 5) {
    const boundary = param(ct, 'boundary')
    if (!boundary) return ''
    const s = body.toString('latin1')
    const parts = s.split(new RegExp(`--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?`)).slice(1)
    const texts = parts.map((p) => ({ p: Buffer.from(p.replace(/^\r?\n/, ''), 'latin1') })).map(({ p }) => ({ type: (parseHeaders(splitMessage(p).head).get('content-type') ?? 'text/plain').split(';')[0].trim().toLowerCase(), p }))
    for (const want of ['text/plain', 'multipart/alternative', 'multipart/related', 'multipart/mixed', 'text/html']) {
      for (const t of texts) {
        if (t.type !== want) continue
        const out = extractText(t.p, depth + 1)
        if (out.trim()) return out
      }
    }
    return ''
  }
  if (type === 'text/plain') return decodeBody(body, h.get('content-transfer-encoding') ?? '', param(ct, 'charset')).trim()
  if (type === 'text/html') return htmlToText(decodeBody(body, h.get('content-transfer-encoding') ?? '', param(ct, 'charset')))
  return ''
}

export interface MailSummary {
  uid: number
  from: string
  subject: string
  /** epoch ms (없으면 null) */
  date: number | null
  unread: boolean
  snippet: string
}

/** From 머리글 → "홍길동" 또는 주소 */
export function displayFrom(raw: string): string {
  const d = decodeWords(raw).trim()
  const m = /^"?([^"<]*?)"?\s*<([^>]+)>$/.exec(d)
  if (m) return m[1].trim() || m[2]
  return d
}

export function summarize(uid: number, flags: string, raw: Buffer, snippetLen = 140): MailSummary {
  const { head } = splitMessage(raw)
  const h = parseHeaders(head)
  const date = h.get('date') ? Date.parse(h.get('date')!) : NaN
  const text = extractText(raw).replace(/\s+/g, ' ').trim()
  return {
    uid,
    from: displayFrom(h.get('from') ?? ''),
    subject: decodeWords(h.get('subject') ?? '(제목 없음)'),
    date: Number.isFinite(date) ? date : null,
    unread: !/\\Seen/i.test(flags),
    snippet: text.slice(0, snippetLen)
  }
}

// ── IMAP ────────────────────────────────────────────────────
interface ImapResp {
  status: 'OK' | 'NO' | 'BAD'
  text: string
  untagged: Array<{ text: string; literals: Buffer[] }>
}

const quote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

class ImapConn {
  private sock!: net.Socket
  private buf: Buffer = Buffer.alloc(0)
  private wake: (() => void) | null = null
  private err: Error | null = null
  private n = 0
  constructor(private readonly cfg: MailAccount['imap'], private readonly timeoutMs = 30_000) {}

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const done = (e?: Error): void => (e ? reject(e) : resolve())
      this.sock = this.cfg.secure ? tls.connect({ host: this.cfg.host, port: this.cfg.port, servername: this.cfg.host }, () => done()) : net.connect({ host: this.cfg.host, port: this.cfg.port }, () => done())
      this.sock.once('error', (e) => done(e))
      this.sock.setTimeout(this.timeoutMs, () => this.sock.destroy(new Error('메일 서버 응답 시간 초과')))
    })
    this.sock.on('data', (c) => {
      this.buf = Buffer.concat([this.buf, c as Buffer])
      this.wake?.()
    })
    this.sock.on('error', (e) => {
      this.err = e
      this.wake?.()
    })
    this.sock.on('close', () => {
      this.err ??= new Error('메일 서버와 연결이 끊어졌습니다')
      this.wake?.()
    })
    const greet = await this.logical()
    if (!/^\* (OK|PREAUTH)/i.test(greet.text)) throw new Error(`메일 서버가 연결을 거부했습니다: ${greet.text.slice(0, 80)}`)
  }

  private async more(): Promise<void> {
    if (this.err) throw this.err
    await new Promise<void>((r) => (this.wake = r))
    this.wake = null
    if (this.err && !this.buf.length) throw this.err
  }

  /** 줄 하나(리터럴 {n} 포함)를 읽는다 */
  private async logical(): Promise<{ text: string; literals: Buffer[] }> {
    let text = ''
    const literals: Buffer[] = []
    for (;;) {
      let i = this.buf.indexOf('\r\n')
      while (i < 0) {
        await this.more()
        i = this.buf.indexOf('\r\n')
      }
      const line = this.buf.subarray(0, i).toString('latin1')
      const lm = /\{(\d+)\}$/.exec(line)
      if (!lm) {
        text += line
        this.buf = this.buf.subarray(i + 2)
        return { text, literals }
      }
      const len = parseInt(lm[1], 10)
      while (this.buf.length < i + 2 + len) await this.more()
      literals.push(Buffer.from(this.buf.subarray(i + 2, i + 2 + len)))
      text += line.slice(0, line.length - lm[0].length) + '\u0001'
      this.buf = this.buf.subarray(i + 2 + len)
    }
  }

  /** 명령 실행. parts 의 {literal} 은 서버 허락("+")을 받고 보낸다 */
  async run(parts: Array<string | { literal: Buffer }>): Promise<ImapResp> {
    const tag = `J${++this.n}`
    let first = true
    for (let k = 0; k < parts.length; k++) {
      const p = parts[k]
      const prefix = first ? `${tag} ` : ''
      first = false
      if (typeof p === 'string') this.sock.write(`${prefix}${p}${k === parts.length - 1 ? '\r\n' : ''}`)
      else {
        this.sock.write(`${prefix}{${p.literal.length}}\r\n`)
        const c = await this.logical()
        if (!c.text.startsWith('+')) throw new Error(`메일 서버가 요청을 받지 않았습니다: ${c.text.slice(0, 80)}`)
        this.sock.write(p.literal)
        if (k === parts.length - 1) this.sock.write('\r\n')
      }
    }
    const untagged: ImapResp['untagged'] = []
    for (;;) {
      const r = await this.logical()
      if (r.text.startsWith(`${tag} `)) {
        const m = /^\S+ (OK|NO|BAD)\s*(.*)$/i.exec(r.text)
        return { status: (m?.[1].toUpperCase() as ImapResp['status']) ?? 'BAD', text: m?.[2] ?? r.text, untagged }
      }
      untagged.push(r)
    }
  }

  close(): void {
    try {
      this.sock.write(`J${++this.n} LOGOUT\r\n`)
    } catch {
      /* ignore */
    }
    setTimeout(() => this.sock.destroy(), 200).unref?.()
  }
}

export type MailQuery = { kind: 'unread' } | { kind: 'recent' } | { kind: 'from'; value: string } | { kind: 'text'; value: string }

/** 검색 조건 → IMAP 명령 조각 (한글은 리터럴로) */
function searchParts(q: MailQuery): Array<string | { literal: Buffer }> {
  const arg = (key: string, v: string): Array<string | { literal: Buffer }> => (/^[\x20-\x7e]*$/.test(v) ? [`UID SEARCH ${key} ${quote(v)}`] : ['UID SEARCH CHARSET UTF-8 ' + key + ' ', { literal: Buffer.from(v, 'utf8') }])
  if (q.kind === 'unread') return ['UID SEARCH UNSEEN']
  if (q.kind === 'recent') return ['UID SEARCH ALL']
  return arg(q.kind === 'from' ? 'FROM' : 'TEXT', q.value)
}

/** 최근 메일 목록 (읽기 전용 — 읽음 표시를 바꾸지 않는다) */
export async function listMail(acct: MailAccount, q: MailQuery, limit = 10): Promise<MailSummary[]> {
  const c = new ImapConn(acct.imap)
  try {
    await c.connect()
    const login = await c.run([`LOGIN ${quote(acct.address)} ${quote(acct.password)}`])
    if (login.status !== 'OK') throw new Error(/application|app.?password|앱/i.test(login.text) ? `로그인 실패: 앱 비밀번호가 필요합니다. (${login.text.slice(0, 80)})` : `로그인 실패: 주소나 앱 비밀번호를 확인해 주세요. (${login.text.slice(0, 80)})`)
    const sel = await c.run(['EXAMINE INBOX'])
    if (sel.status !== 'OK') throw new Error(`받은편지함을 열지 못했습니다: ${sel.text.slice(0, 80)}`)
    const s = await c.run(searchParts(q))
    if (s.status !== 'OK') throw new Error(`메일 검색 실패: ${s.text.slice(0, 80)}`)
    const uids = (s.untagged.find((u) => /^\* SEARCH/i.test(u.text))?.text.replace(/^\* SEARCH\s*/i, '').split(/\s+/).filter(Boolean).map(Number) ?? []).sort((a, b) => b - a).slice(0, limit)
    if (!uids.length) return []
    const f = await c.run([`UID FETCH ${uids.join(',')} (UID FLAGS BODY.PEEK[]<0.24000>)`])
    if (f.status !== 'OK') throw new Error(`메일을 읽지 못했습니다: ${f.text.slice(0, 80)}`)
    const out: MailSummary[] = []
    for (const u of f.untagged) {
      if (!/FETCH/i.test(u.text) || !u.literals[0]) continue
      const uid = /UID (\d+)/i.exec(u.text)
      const flags = /FLAGS \(([^)]*)\)/i.exec(u.text)
      if (uid) out.push(summarize(+uid[1], flags?.[1] ?? '', u.literals[0]))
    }
    return out.sort((a, b) => b.uid - a.uid)
  } finally {
    c.close()
  }
}

/** 로그인만 확인 (연결 검사) */
export async function checkMail(acct: MailAccount): Promise<{ ok: boolean; message: string }> {
  const c = new ImapConn(acct.imap, 15_000)
  try {
    await c.connect()
    const r = await c.run([`LOGIN ${quote(acct.address)} ${quote(acct.password)}`])
    return r.status === 'OK' ? { ok: true, message: '연결됐어요' } : { ok: false, message: `로그인 실패: 주소와 앱 비밀번호를 확인해 주세요 (${r.text.slice(0, 80)})` }
  } catch (e) {
    return { ok: false, message: `메일 서버에 연결하지 못했습니다: ${(e as Error).message}` }
  } finally {
    c.close()
  }
}

// ── SMTP (보내기) ───────────────────────────────────────────
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64')
const noCRLF = (s: string, what: string): string => {
  if (/[\r\n]/.test(s)) throw new Error(`${what}에 줄바꿈을 넣을 수 없습니다`)
  return s
}

export interface OutgoingMail {
  to: string[]
  subject: string
  body: string
}

/** 보낼 메일 전체 모양 (승인 창에 그대로 보여 주기 위해) */
export function buildMessage(from: string, m: OutgoingMail, now = new Date()): string {
  const to = m.to.map((t) => noCRLF(t.trim(), '받는 사람'))
  for (const t of to) if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(t)) throw new Error(`받는 사람 주소가 올바르지 않습니다: ${t}`)
  const subject = noCRLF(m.subject, '제목')
  const body = Buffer.from(m.body.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')
  return [
    `From: ${noCRLF(from, '보내는 사람')}`,
    `To: ${to.join(', ')}`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@jarvis.local>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body
  ].join('\r\n')
}

async function smtpSend(acct: MailAccount, m: OutgoingMail): Promise<void> {
  const raw = buildMessage(acct.address, m)
  const sock = acct.smtp.secure ? tls.connect({ host: acct.smtp.host, port: acct.smtp.port, servername: acct.smtp.host }) : net.connect({ host: acct.smtp.host, port: acct.smtp.port })
  sock.setTimeout(30_000, () => sock.destroy(new Error('메일 서버 응답 시간 초과')))
  let buf = ''
  let wake: (() => void) | null = null
  let err: Error | null = null
  sock.on('data', (c) => {
    buf += c.toString('utf8')
    wake?.()
  })
  sock.on('error', (e) => {
    err = e
    wake?.()
  })
  sock.on('close', () => {
    err ??= new Error('메일 서버와 연결이 끊어졌습니다')
    wake?.()
  })
  /** 응답 한 덩어리 (다중 줄 "250-" 은 마지막 줄 "250 " 까지) */
  const reply = async (): Promise<{ code: number; text: string }> => {
    for (;;) {
      const lines = buf.split('\r\n')
      const last = lines.length > 1 ? lines.slice(0, -1) : []
      const end = last.findIndex((l) => /^\d{3} /.test(l))
      if (end >= 0) {
        const text = last.slice(0, end + 1).join('\n')
        buf = lines.slice(end + 1).join('\r\n')
        return { code: parseInt(text.slice(0, 3), 10), text }
      }
      if (err) throw err
      await new Promise<void>((r) => (wake = r))
      wake = null
    }
  }
  const expect = async (codes: number[], what: string): Promise<string> => {
    const r = await reply()
    if (!codes.includes(r.code)) throw new Error(`${what} 실패 (${r.code}): ${r.text.slice(4, 120)}`)
    return r.text
  }
  try {
    await new Promise<void>((resolve, reject) => {
      sock.once(acct.smtp.secure ? 'secureConnect' : 'connect', () => resolve())
      sock.once('error', reject)
    })
    await expect([220], '서버 연결')
    sock.write('EHLO jarvis.local\r\n')
    await expect([250], '인사')
    sock.write(`AUTH PLAIN ${Buffer.from(`\0${acct.address}\0${acct.password}`, 'utf8').toString('base64')}\r\n`)
    await expect([235], '로그인 (앱 비밀번호를 확인해 주세요)')
    sock.write(`MAIL FROM:<${acct.address}>\r\n`)
    await expect([250], '보내는 사람')
    for (const t of m.to) {
      sock.write(`RCPT TO:<${t.trim()}>\r\n`)
      await expect([250, 251], `받는 사람 ${t}`)
    }
    sock.write('DATA\r\n')
    await expect([354], '본문 전송 시작')
    // 점으로 시작하는 줄은 점을 하나 더 붙인다 (dot-stuffing)
    sock.write(raw.replace(/\r\n\./g, '\r\n..') + '\r\n.\r\n')
    await expect([250], '메일 전송')
    sock.write('QUIT\r\n')
  } finally {
    setTimeout(() => sock.destroy(), 200).unref?.()
  }
}

export const sendMail = smtpSend
