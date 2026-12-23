import { describe, expect, it } from 'vitest'
import { parseHubIntent, parseLocalIntent, parseMailRead, parseScreenIntent } from '../../src/main/hubIntents'

const NOW = new Date(2026, 11, 24, 10, 0)
const k = (s: string): string | undefined => parseHubIntent(s, NOW)?.kind

describe('parseHubIntent — 기능별 분류', () => {
  it.each([
    ['10분 뒤에 알려줘', 'schedule'],
    ['타이머 목록 보여줘', 'schedule'],
    ['오늘 일정 알려줘', 'agenda'],
    ['내일 일정 뭐 있어', 'agenda'],
    ['텔레그램 연결해줘', 'telegram'],
    ['캘린더 연결해줘', 'calendar'],
    ['캘린더 연결 끊어줘', 'calendar'],
    ['메일 연결해줘', 'mail'],
    ['지메일 연동해줘', 'mail'],
    ['새 메일 있어?', 'mail-read'],
    ['안 읽은 메일 알려줘', 'mail-read'],
    ['김팀장이 보낸 메일 보여줘', 'mail-read'],
    ['오프라인 모드 켜줘', 'local'],
    ['로컬 모델 설치해줘', 'local'],
    ['지금 화면에 뭐 있어', 'screen'],
    ['내 화면 설명해줘', 'screen']
  ])('%s → %s', (s, kind) => expect(k(s)).toBe(kind))
})

describe('오탐 방지 — 코드·개발·다른 대상 이야기는 null', () => {
  it.each([
    '메일 서버 코드 고쳐줘',
    '메일 전송 기능 구현해줘',
    '화면 UI 고쳐줘',
    '로그인 화면 코드 설명해줘',
    '화면 캡처해줘',
    '화면 밝기 올려줘',
    '스크린샷 찍어줘',
    '메일 보내줘',
    '메일 요약해줘',
    '김팀장에게 메일 써줘',
    '일정 관리 모듈 설명해줘',
    '내일 3시에 회의 일정 추가해줘',
    '오늘 날씨 알려줘',
    '크롬 열어줘',
    '비행기 예약 취소해줘',
    '텔레그램 앱 열어줘',
    '이 프로젝트 오프라인으로 동작하게 만들어줘'
  ])('%s', (s) => expect(parseHubIntent(s, NOW)).toBeNull())
})

describe('세부 해석', () => {
  it('메일 읽기', () => {
    expect(parseMailRead('새 메일 있어')?.query).toEqual({ kind: 'unread' })
    expect(parseMailRead('최근 메일 보여줘')?.query).toEqual({ kind: 'recent' })
    expect(parseMailRead('김팀장이 보낸 메일 알려줘')?.query).toEqual({ kind: 'from', value: '김팀장' })
    expect(parseMailRead('메일함 보여줘')?.query).toEqual({ kind: 'recent' })
  })
  it('로컬 모델 / 오프라인 모드', () => {
    expect(parseLocalIntent('오프라인 모드 켜줘')).toBe('offline-on')
    expect(parseLocalIntent('인터넷 없이 써줘')).toBe('offline-on')
    expect(parseLocalIntent('오프라인 모드 꺼줘')).toBe('offline-off')
    expect(parseLocalIntent('온라인으로 돌아가줘')).toBe('offline-off')
    expect(parseLocalIntent('로컬 모델 설치해줘')).toBe('install')
    expect(parseLocalIntent('로컬 모델 상태 알려줘')).toBe('status')
    expect(parseLocalIntent('로컬 모델 켜줘')).toBe('auto')
    expect(parseLocalIntent('로컬 모델 꺼줘')).toBe('off')
    expect(parseLocalIntent('오늘 날씨')).toBeNull()
  })
  it('화면 보기는 묻는 말만', () => {
    expect(parseScreenIntent('지금 화면 뭐야')).toBeTruthy()
    expect(parseScreenIntent('화면에 뭐가 떠 있어')).toBeTruthy()
    expect(parseScreenIntent('화면 꺼줘')).toBeNull()
  })
  it('기존 명령과 겹치지 않는다 (모델 연결·사이트 로그인·앱 열기는 건드리지 않음)', () => {
    for (const s of ['클로드 연결해줘', '깃허브 로그인해줘', '메모장 열어줘', '지피티로 바꿔줘', '목소리 바꿔줘', '지금 몇 시야', '홀로그램 꺼내줘']) expect(parseHubIntent(s, NOW)).toBeNull()
  })
})
