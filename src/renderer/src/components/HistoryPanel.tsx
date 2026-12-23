import { useEffect, useState, type ReactNode } from 'react'
import type { AuditEntry } from '../../../shared/types'

const ACTION_LABEL: Record<string, string> = {
  'auth.login': '로그인',
  'auth.logout': '로그아웃',
  'auth.apikey.set': 'API 키 등록',
  'auth.apikey.clear': 'API 키 삭제',
  'project.open': '프로젝트 열기',
  'file.modified': '파일 수정',
  'git.stage': '스테이징',
  'git.unstage': '스테이징 해제',
  'git.commit': '커밋',
  'git.push': '푸시',
  'approval.requested': '승인 요청',
  'approval.approved': '승인',
  'approval.denied': '거부',
  'agent.prompt': '명령',
  'agent.interrupt': '작업 중지',
  'settings.changed': '설정 변경',
  'system.app.open': '앱 실행',
  'system.app.quit': '앱 종료',
  'system.url.open': '웹 열기',
  'system.path.open': '폴더/파일 열기',
  'system.screenshot': '스크린샷',
  'system.clipboard.write': '클립보드 복사',
  'schedule.add': '예약 추가',
  'schedule.fire': '예약 실행',
  'schedule.missed': '놓친 예약 처리',
  'schedule.cancel': '예약 취소',
  'local.mode': '로컬 모델 모드',
  'local.install': '로컬 모델 설치',
  'local.answer': '로컬 모델 답변',
  'local.tool': '로컬 모델 도구',
  'local.vision': '로컬 화면 보기',
  'calendar.connect': '캘린더 연결',
  'calendar.disconnect': '캘린더 해제',
  'calendar.read': '일정 읽기',
  'calendar.alert': '일정 알림',
  'mail.connect': '메일 연결',
  'mail.disconnect': '메일 해제',
  'mail.read': '메일 읽기',
  'mail.send': '메일 보냄',
  'telegram.connect': '텔레그램 연결',
  'telegram.pair': '텔레그램 페어링',
  'telegram.unpair': '텔레그램 해제',
  'telegram.message': '텔레그램 수신',
  'telegram.reply': '텔레그램 답장',
  'telegram.blocked': '텔레그램 차단',
  'telegram.stale': '텔레그램 오래된 메시지',
  'telegram.error': '텔레그램 오류'
}

const FILTERS: Array<[string, string]> = [
  ['', '전체'],
  ['git', 'Git'],
  ['file', '파일'],
  ['approval', '승인'],
  ['auth', '인증'],
  ['agent', '명령'],
  ['system', '시스템'],
  ['schedule', '예약'],
  ['mail', '메일'],
  ['calendar', '캘린더'],
  ['telegram', '텔레그램'],
  ['local', '로컬 모델']
]

function summary(e: AuditEntry): string {
  const d = e.detail ?? {}
  if (e.action === 'agent.prompt') return String(d.prompt ?? '')
  if (e.action === 'agent.interrupt') return `${d.via === 'voice' ? `🎙 "${String(d.transcript ?? '')}"` : '중지 버튼'} · 실행 중 ${String(d.running ?? 0)}개`
  if (e.action === 'git.commit') return `${String(d.message ?? '').split('\n')[0]} ${e.target ? `(${e.target.slice(0, 7)})` : ''}${d.unapproved ? ' ⚠ 미승인' : ''}`
  if (e.action.startsWith('approval') && d.via === 'voice') return `${String(d.title ?? '')} · 🎙 "${String(d.transcript ?? '')}"`
  if (e.action.startsWith('approval')) return String(d.title ?? e.target ?? '')
  if (e.action === 'auth.login') return d.success ? '성공' : '실패'
  if (e.action.startsWith('schedule.')) return `${String(d.label ?? '')} ${String(d.text ?? '') || (d.kind === 'reminder' ? '' : '')}${d.lateMs && Number(d.lateMs) > 90000 ? ` · ${Math.round(Number(d.lateMs) / 60000)}분 늦음` : ''}`.trim()
  if (e.action === 'mail.send') return `${e.target ?? ''} — ${String(d.subject ?? '')}${d.error ? ` ⚠ ${String(d.error)}` : ''}`
  if (e.action === 'mail.read' || e.action === 'calendar.read') return `${e.target ?? ''} ${String(d.count ?? d.events ?? '')}건`
  if (e.action === 'calendar.alert') return `${String(d.summary ?? '')} (${String(d.inMin ?? '')}분 전)`
  if (e.action.startsWith('telegram.')) return [e.target, d.chars ? `${String(d.chars)}자` : '', d.name, d.ageMin ? `${String(d.ageMin)}분 전 메시지` : '', d.message].filter(Boolean).join(' · ')
  if (e.action.startsWith('local.')) return [e.target, d.mode, d.ms ? `${String(d.ms)}ms` : '', d.before ? `${String(d.before)} → ${String(d.after)}` : ''].filter(Boolean).join(' · ')
  return e.target ?? (d.paths ? String(d.paths) : '')
}

export function HistoryPanel({ refreshKey }: { refreshKey: number }): ReactNode {
  const [items, setItems] = useState<AuditEntry[]>([])
  const [filter, setFilter] = useState('')
  const [path, setPath] = useState('')
  useEffect(() => {
    void window.jarvis.audit.list({ limit: 300, action: filter || undefined }).then(setItems)
    void window.jarvis.audit.path().then(setPath)
  }, [filter, refreshKey])
  return (
    <div className="history">
      <div className="history-filters">
        {FILTERS.map(([k, l]) => (
          <button key={k} className={`chip ${filter === k ? 'chip-on' : ''}`} onClick={() => setFilter(k)}>
            {l}
          </button>
        ))}
      </div>
      <div className="history-list" data-testid="history-list">
        {items.length === 0 && <div className="muted panel-pad">이력이 없습니다.</div>}
        {items.map((e) => (
          <div key={e.id} className={`hist hist-${e.action.split('.')[0]} ${e.action === 'approval.denied' ? 'hist-denied' : ''}`}>
            <div className="hist-top">
              <span className="hist-action">{ACTION_LABEL[e.action] ?? e.action}</span>
              {e.provider && <span className="hist-prov">{e.provider}</span>}
              <span className="hist-ts">{new Date(e.ts).toLocaleString('ko-KR')}</span>
            </div>
            <div className="hist-sum">{summary(e)}</div>
            {e.project && <div className="hist-proj">{e.project}</div>}
          </div>
        ))}
      </div>
      <div className="muted history-path">저장 위치: {path}</div>
    </div>
  )
}
