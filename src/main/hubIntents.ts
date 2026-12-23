// 비서 기능(예약·캘린더·메일·텔레그램·로컬 모델·화면 보기)의 말 명령 해석 — AI 없이, 순수 함수.
// 코드·파일·프로젝트 이야기처럼 비서 기능이 아닌 말은 null 을 돌려 기존 흐름(에이전트)으로 넘긴다.
import { parseAgendaIntent, type AgendaIntent } from './calendar'
import type { MailQuery } from './mail'
import { parseSchedule, type ScheduleIntent } from './schedparse'
import { parseTelegramIntent } from './telegram'

export type HubIntent =
  | { kind: 'schedule'; intent: ScheduleIntent }
  | { kind: 'agenda'; intent: AgendaIntent }
  | { kind: 'telegram'; action: 'connect' | 'disconnect' | 'status' }
  | { kind: 'calendar'; action: 'connect' | 'disconnect' | 'status' }
  | { kind: 'mail'; action: 'connect' | 'disconnect' | 'status' }
  | { kind: 'mail-read'; query: MailQuery; label: string }
  | { kind: 'local'; action: 'status' | 'install' | 'offline-on' | 'offline-off' | 'auto' | 'off' }
  | { kind: 'screen'; question: string }

/** 개발 이야기(코드·파일·서버 …)가 섞여 있으면 비서 기능이 아니다 */
export const DEV = /(코드|소스|함수|버그|에러|오류|컴포넌트|모듈|프로젝트|레포|저장소|커밋|푸시|빌드|배포|구현|리팩|ui\b|css|api\b|서버|디비|db\b|스크립트|테스트)/i

const norm = (t: string): string => t.trim().replace(/[.!?]+$/, '').replace(/^((자비스|jarvis)[,\s]*)+/i, '').trim()

function setupAction(t: string): 'connect' | 'disconnect' | 'status' | null {
  if (/(끊|해제|연결\s*취소|삭제|지워|로그아웃|빼\s*줘)/.test(t)) return 'disconnect'
  if (/(상태|연결\s*(됐|되어|돼|되있)|확인해\s*줘$)/.test(t) && !/(연결해|붙여|연동해)/.test(t)) return 'status'
  if (/(연결|연동|붙여|구독|설정|등록|로그인)/.test(t)) return 'connect'
  return null
}

export function parseMailRead(t: string): { query: MailQuery; label: string } | null {
  if (t.length > 30 || !/(메일|이메일|email|e-mail|지메일|gmail|편지)/i.test(t) || DEV.test(t)) return null
  if (/(보내|써\s*줘|작성|답장|전달|삭제|지워|요약|정리|분석|번역|스팸|연결|연동|설정|끊|해제|로그인|열어)/.test(t)) return null
  const from = /(.+?)\s*(?:이|가|한테서|에게서|로부터)?\s*보낸\s*(?:새\s*)?(?:메일|이메일)/.exec(t)
  if (from) {
    const who = from[1].replace(/(최근|새|안\s*읽은|오늘|어제|내|나한테\s*온|혹시|좀)\s*/g, '').trim()
    if (who && who.length <= 20) return { query: { kind: 'from', value: who }, label: `${who}가 보낸 메일` }
  }
  if (/(새\s*메일|안\s*읽은|읽지\s*않은|메일\s*(좀\s*)?(확인|왔|와\s*있|와있|있어|있나|왔나)|받은\s*(메일|편지)\s*(확인|있)|메일\s*체크)/.test(t)) return { query: { kind: 'unread' }, label: '안 읽은 메일' }
  if (/(최근\s*메일|받은\s*편지함|메일함|메일\s*(좀\s*)?(보여|알려))/.test(t)) return { query: { kind: 'recent' }, label: '최근 메일' }
  return null
}

export function parseLocalIntent(t: string): 'status' | 'install' | 'offline-on' | 'offline-off' | 'auto' | 'off' | null {
  if (t.length > 40 || DEV.test(t)) return null
  const local = /(로컬\s*(모델|ai|에이아이|두뇌)|올라마|ollama)/i.test(t)
  const offline = /(오프라인|인터넷\s*없이|외부\s*(전송|연결)\s*(없이|끄|차단))/.test(t)
  const online = /(온라인|인터넷\s*(연결|써|쓰))/.test(t)
  if (local && /(설치|내려받|다운로드|깔아|받아\s*줘)/.test(t)) return 'install'
  if (offline && /(꺼|끄|해제|그만|풀어|벗어)/.test(t)) return 'offline-off'
  if (online && /(돌아|바꿔|전환|써|쓰|켜|다시)/.test(t) && !offline) return 'offline-off'
  if (offline && /(모드|켜|해\s*줘|써|전환|시작|하자|으로)/.test(t)) return 'offline-on'
  if (local && /(상태|뭐\s*있|뭐가|설치\s*(돼|되)|확인|있어\??$|돼\s*있)/.test(t)) return 'status'
  if (local && /(꺼|끄|쓰지\s*마|사용\s*안)/.test(t)) return 'off'
  if (local && /(켜|써|사용|활성)/.test(t)) return 'auto'
  return null
}

export function parseScreenIntent(t: string): string | null {
  if (t.length > 32 || DEV.test(t)) return null
  if (!/(화면|스크린|모니터|내\s*컴퓨터\s*에?\s*뭐)/.test(t)) return null
  if (/(찍어|캡처|저장|녹화|공유|밝기|해상도|분할|전환|꺼|켜|잠금|보호기|크기|옮겨|돌려|확대|축소|열어|닫아|띄워|고쳐|수정|만들|구현|넘겨|복사|붙여)/.test(t)) return null
  if (!/(뭐|무엇|설명|읽어|봐\s*줘|봐줘|보여\s*줘\?|어떻|있어|써\s*있|나와|떠\s*있|열려\s*있|하고\s*있)/.test(t)) return null
  return t
}

/** 문장 → 비서 기능 의도 */
export function parseHubIntent(text: string, now: Date = new Date()): HubIntent | null {
  const t = norm(text)
  if (!t) return null

  const tg = parseTelegramIntent(t)
  if (tg) return { kind: 'telegram', action: tg }

  if (/(캘린더|달력)/.test(t) && !/(일정\s*(추가|등록)|약속\s*잡)/.test(t)) {
    const a = setupAction(t)
    if (a && !DEV.test(t)) return { kind: 'calendar', action: a }
  }
  if (/(메일|이메일|email|지메일|gmail)/i.test(t) && !DEV.test(t)) {
    const a = setupAction(t)
    if (a && t.length <= 30 && !/(보내|써\s*줘|답장|요약)/.test(t)) return { kind: 'mail', action: a }
  }

  const loc = parseLocalIntent(t)
  if (loc) return { kind: 'local', action: loc }

  const sch = parseSchedule(t, now)
  if (sch) return { kind: 'schedule', intent: sch }

  const ag = parseAgendaIntent(t, now)
  if (ag) return { kind: 'agenda', intent: ag }

  const mr = parseMailRead(t)
  if (mr) return { kind: 'mail-read', ...mr }

  const sc = parseScreenIntent(t)
  if (sc) return { kind: 'screen', question: sc }
  return null
}
