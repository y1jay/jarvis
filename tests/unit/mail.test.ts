import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { buildMessage, checkMail, decodeWords, displayFrom, extractText, isUnsupportedMailDomain, listMail, presetFor, qpDecode, sendMail, type MailAccount } from '../../src/main/mail'

const b64 = (s: string | Buffer): string => Buffer.from(s as string).toString('base64')
const EUCKR_ANNYEONG = Buffer.from([0xbe, 0xc8, 0xb3, 0xe7, 0xc7, 0xcf, 0xbc, 0xbc, 0xbf, 0xe4]) // "안녕하세요" (EUC-KR)

// ── 가짜 메일함 ────────────────────────────────────────────
const crlf = (...l: string[]): Buffer => Buffer.from(l.join('\r\n'), 'latin1')
const MAILS: Record<number, { flags: string; raw: Buffer }> = {
  101: {
    flags: '',
    raw: Buffer.concat([
      crlf(
        `From: =?UTF-8?B?${b64('김팀장')}?= <boss@corp.com>`,
        `Subject: =?UTF-8?B?${b64('내일 회의')}?= =?UTF-8?B?${b64(' 자료 부탁')}?=`,
        'Date: Wed, 23 Dec 2026 09:30:00 +0900',
        'MIME-Version: 1.0',
        'Content-Type: multipart/alternative; boundary="BND"',
        '',
        '--BND',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        '=EC=95=88=EB=85=95=ED=95=98=EC=84=B8=EC=9A=94. =EB=82=B4=EC=9D=BC =ED=9A=8C=EC=9D=98 =',
        '=EC=9E=90=EB=A3=8C =EB=B6=80=ED=83=81=ED=95=B4=EC=9A=94.',
        '--BND',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>HTML 버전</p>',
        '--BND--',
        ''
      )
    ])
  },
  102: {
    flags: '\\Seen',
    raw: Buffer.concat([
      crlf('From: news@site.kr', 'Subject: =?EUC-KR?Q?=BE=C8=B3=E7?=', 'Date: Tue, 22 Dec 2026 18:00:00 +0900', 'Content-Type: text/plain; charset=euc-kr', 'Content-Transfer-Encoding: base64', '', ''),
      Buffer.from(b64(EUCKR_ANNYEONG) + '\r\n', 'latin1')
    ])
  },
  103: {
    flags: '',
    raw: Buffer.concat([crlf('From: "Shop" <a@shop.com>', 'Subject: Sale', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', ''), Buffer.from(b64('<style>x{}</style><div>세일 <b>50%</b> &amp; 무료배송</div>') + '\r\n', 'latin1')])
  }
}

let imap: net.Server
let imapPort = 0
const imapLog: string[] = []

beforeAll(async () => {
  imap = net.createServer((sock) => {
    let buf = Buffer.alloc(0)
    let pendingLiteral: { need: number; head: string; tag: string } | null = null
    sock.write('* OK mock IMAP ready\r\n')
    const handle = (tag: string, cmd: string, lit?: Buffer): void => {
      imapLog.push(`${cmd.replace(/LOGIN .*/, 'LOGIN ***')}${lit ? ` <lit:${lit.toString('utf8')}>` : ''}`)
      if (/^LOGIN /.test(cmd)) return void sock.write(/"me@corp\.com" "app-pass"/.test(cmd) ? `${tag} OK logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`)
      if (/^EXAMINE/.test(cmd)) return void sock.write(`* 3 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`)
      if (/^UID SEARCH/.test(cmd)) {
        let uids = [101, 102, 103]
        if (/UNSEEN/.test(cmd)) uids = [101, 103]
        if (/FROM/.test(cmd)) uids = lit ? (lit.toString('utf8') === '김팀장' ? [101] : []) : /boss/.test(cmd) ? [101] : []
        return void sock.write(`* SEARCH ${uids.join(' ')}\r\n${tag} OK done\r\n`)
      }
      const f = /^UID FETCH ([\d,]+) /.exec(cmd)
      if (f) {
        for (const u of f[1].split(',').map(Number)) {
          const m = MAILS[u]
          if (!m) continue
          sock.write(Buffer.concat([Buffer.from(`* ${u} FETCH (UID ${u} FLAGS (${m.flags}) BODY[]<0> {${m.raw.length}}\r\n`), m.raw, Buffer.from(')\r\n')]))
        }
        return void sock.write(`${tag} OK fetch done\r\n`)
      }
      if (/^LOGOUT/.test(cmd)) return void sock.end(`* BYE\r\n${tag} OK\r\n`)
      sock.write(`${tag} BAD unknown\r\n`)
    }
    const pump = (): void => {
      for (;;) {
        if (pendingLiteral) {
          if (buf.length < pendingLiteral.need) return
          // 리터럴 뒤의 줄 끝(CRLF)까지 도착한 뒤에만 소비한다 (TCP 청크가 어디서 끊겨도 안전하게)
          const rest = buf.subarray(pendingLiteral.need)
          const i = rest.indexOf('\r\n')
          if (i < 0) return
          const lit = buf.subarray(0, pendingLiteral.need)
          buf = rest.subarray(i + 2)
          const p = pendingLiteral
          pendingLiteral = null
          handle(p.tag, p.head, Buffer.from(lit))
          continue
        }
        const i = buf.indexOf('\r\n')
        if (i < 0) return
        const line = buf.subarray(0, i).toString('latin1')
        buf = buf.subarray(i + 2)
        const m = /^(\S+) (.*)$/.exec(line)
        if (!m) continue
        const lm = /\{(\d+)\}$/.exec(m[2])
        if (lm) {
          pendingLiteral = { need: +lm[1], head: m[2].slice(0, m[2].length - lm[0].length).trim(), tag: m[1] }
          sock.write('+ go ahead\r\n')
          continue
        }
        handle(m[1], m[2])
      }
    }
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c as Buffer])
      pump()
    })
    sock.on('error', () => undefined)
  })
  await new Promise<void>((r) => imap.listen(0, '127.0.0.1', r))
  imapPort = (imap.address() as AddressInfo).port
})
afterAll(() => void imap.close())

const acct = (over: Partial<MailAccount> = {}): MailAccount => ({
  address: 'me@corp.com',
  password: 'app-pass',
  imap: { host: '127.0.0.1', port: imapPort, secure: false },
  smtp: { host: '127.0.0.1', port: 0, secure: false },
  ...over
})

describe('MIME 디코딩', () => {
  it('머리글 인코딩 (B/Q, 연속 단어 결합, EUC-KR)', () => {
    expect(decodeWords(`=?UTF-8?B?${b64('안녕')}?= =?UTF-8?B?${b64('하세요')}?=`)).toBe('안녕하세요')
    expect(decodeWords('=?EUC-KR?Q?=BE=C8=B3=E7?=')).toBe('안녕')
    expect(displayFrom(`=?UTF-8?B?${b64('홍길동')}?= <hong@x.com>`)).toBe('홍길동')
    expect(displayFrom('<a@b.com>')).toBe('a@b.com')
    expect(displayFrom('"Shop" <a@shop.com>')).toBe('Shop')
  })
  it('QP, EUC-KR 본문 디코딩', () => {
    expect(qpDecode('=EC=95=88=EB=85=95=\r\n!').toString('utf8')).toBe('안녕!')
    expect(new TextDecoder('euc-kr').decode(EUCKR_ANNYEONG)).toBe('안녕하세요')
  })
  it('멀티파트에서 text/plain 을 우선 뽑는다', () => {
    expect(extractText(MAILS[101].raw)).toBe('안녕하세요. 내일 회의 자료 부탁해요.')
    expect(extractText(MAILS[102].raw)).toBe('안녕하세요')
    expect(extractText(MAILS[103].raw)).toBe('세일 50% & 무료배송')
  })
})

describe('IMAP 읽기 (가짜 서버)', () => {
  it('안 읽은 메일: 보낸 사람·제목·날짜·미리보기 · 읽기 전용 명령만 사용', async () => {
    imapLog.length = 0
    const r = await listMail(acct(), { kind: 'unread' }, 10)
    expect(r.map((m) => m.uid)).toEqual([103, 101])
    const m = r.find((x) => x.uid === 101)!
    expect(m.from).toBe('김팀장')
    expect(m.subject).toBe('내일 회의 자료 부탁')
    expect(m.unread).toBe(true)
    expect(m.snippet).toBe('안녕하세요. 내일 회의 자료 부탁해요.')
    expect(m.date).toBe(Date.parse('2026-12-23T00:30:00Z'))
    // 읽음 표시가 바뀌는 명령(SELECT / BODY[] 비-PEEK / STORE)을 쓰지 않았다
    const all = imapLog.join('\n')
    expect(all).toMatch(/EXAMINE INBOX/)
    expect(all).not.toMatch(/\bSELECT\b|STORE|BODY\[\]/)
    expect(all).toMatch(/BODY\.PEEK\[\]/)
    expect(all).not.toContain('app-pass')
  })
  it('최근 메일 / 보낸 사람 검색(영문·한글 리터럴)', async () => {
    expect((await listMail(acct(), { kind: 'recent' }, 2)).map((m) => m.uid)).toEqual([103, 102])
    expect((await listMail(acct(), { kind: 'from', value: 'boss' })).map((m) => m.uid)).toEqual([101])
    imapLog.length = 0
    expect((await listMail(acct(), { kind: 'from', value: '김팀장' })).map((m) => m.uid)).toEqual([101])
    expect(imapLog.join('\n')).toContain('<lit:김팀장>')
  })
  it('비밀번호가 틀리면 앱 비밀번호 안내 오류', async () => {
    await expect(listMail(acct({ password: 'wrong' }), { kind: 'unread' })).rejects.toThrow(/로그인 실패/)
    expect(await checkMail(acct({ password: 'wrong' }))).toMatchObject({ ok: false })
    expect(await checkMail(acct())).toMatchObject({ ok: true })
  })
  it('서버에 연결 못 하면 이유를 알려 준다', async () => {
    expect(await checkMail(acct({ imap: { host: '127.0.0.1', port: 9, secure: false } }))).toMatchObject({ ok: false, message: expect.stringContaining('연결하지 못했습니다') })
  })
})

describe('SMTP 보내기 (가짜 서버)', () => {
  it('인증 → 수신자 → 본문(UTF-8, 점 처리) 전송', async () => {
    const got: { auth?: string; from?: string; rcpt: string[]; data: string } = { rcpt: [], data: '' }
    const srv = net.createServer((s) => {
      let inData = false
      let buf = ''
      s.write('220 mock smtp\r\n')
      s.on('data', (c) => {
        buf += c.toString('utf8')
        for (;;) {
          if (inData) {
            const i = buf.indexOf('\r\n.\r\n')
            if (i < 0) return
            got.data = buf.slice(0, i)
            buf = buf.slice(i + 5)
            inData = false
            s.write('250 queued\r\n')
            continue
          }
          const i = buf.indexOf('\r\n')
          if (i < 0) return
          const l = buf.slice(0, i)
          buf = buf.slice(i + 2)
          if (/^EHLO/.test(l)) s.write('250-mock\r\n250 AUTH PLAIN\r\n')
          else if (/^AUTH PLAIN/.test(l)) (got.auth = l.slice(11), s.write('235 ok\r\n'))
          else if (/^MAIL FROM/.test(l)) (got.from = l, s.write('250 ok\r\n'))
          else if (/^RCPT TO/.test(l)) (got.rcpt.push(l), s.write('250 ok\r\n'))
          else if (/^DATA/.test(l)) (inData = true, s.write('354 go\r\n'))
          else if (/^QUIT/.test(l)) s.end('221 bye\r\n')
        }
      })
      s.on('error', () => undefined)
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as AddressInfo).port
    try {
      await sendMail(acct({ smtp: { host: '127.0.0.1', port, secure: false } }), { to: ['a@x.com', 'b@y.com'], subject: '안녕 제목', body: '첫 줄\n.점으로 시작하는 줄\n끝' })
      expect(Buffer.from(got.auth!, 'base64').toString('utf8')).toBe('\0me@corp.com\0app-pass')
      expect(got.from).toBe('MAIL FROM:<me@corp.com>')
      expect(got.rcpt).toEqual(['RCPT TO:<a@x.com>', 'RCPT TO:<b@y.com>'])
      const [head, body] = got.data.split('\r\n\r\n')
      expect(head).toContain('To: a@x.com, b@y.com')
      const subj = /Subject: (.*)/.exec(head)![1]
      expect(decodeWords(subj)).toBe('안녕 제목')
      expect(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8')).toBe('첫 줄\r\n.점으로 시작하는 줄\r\n끝')
    } finally {
      srv.close()
    }
  })
  it('인증 실패는 이유와 함께 오류', async () => {
    const srv = net.createServer((s) => {
      s.write('220 hi\r\n')
      s.on('data', (c) => {
        const t = c.toString()
        if (t.startsWith('EHLO')) s.write('250 ok\r\n')
        else if (t.startsWith('AUTH')) s.write('535 5.7.8 Username and Password not accepted\r\n')
      })
      s.on('error', () => undefined)
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    try {
      await expect(sendMail(acct({ smtp: { host: '127.0.0.1', port: (srv.address() as AddressInfo).port, secure: false } }), { to: ['a@x.com'], subject: 's', body: 'b' })).rejects.toThrow(/로그인.*535/)
    } finally {
      srv.close()
    }
  })
  it('받는 사람·제목에 줄바꿈(헤더 주입)이나 잘못된 주소는 거부', () => {
    expect(() => buildMessage('me@corp.com', { to: ['a@x.com\r\nBcc: evil@x.com'], subject: 's', body: 'b' })).toThrow()
    expect(() => buildMessage('me@corp.com', { to: ['a@x.com'], subject: '제목\r\nBcc: evil@x.com', body: 'b' })).toThrow(/줄바꿈/)
    expect(() => buildMessage('me@corp.com', { to: ['not-an-address'], subject: 's', body: 'b' })).toThrow(/올바르지/)
  })
})

describe('서비스 추정', () => {
  it('프리셋', () => {
    expect(presetFor('a@gmail.com')?.id).toBe('gmail')
    expect(presetFor('a@naver.com')?.imap.host).toBe('imap.naver.com')
    expect(presetFor('a@hanmail.net')?.id).toBe('daum')
    expect(presetFor('a@corp.com')).toBeNull()
    expect(isUnsupportedMailDomain('a@outlook.com')).toBe(true)
    expect(isUnsupportedMailDomain('a@gmail.com')).toBe(false)
  })
})
