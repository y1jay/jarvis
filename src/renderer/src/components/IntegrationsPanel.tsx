// 설정 → 비서 연동: 로컬 모델(오프라인) · 텔레그램 · 캘린더 · 메일
// 버튼은 말로 하는 명령("텔레그램 연결해줘")과 같은 흐름을 실행한다. 토큰·비밀번호·주소는 위쪽 질문 카드에 입력 (암호화 저장).
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { HubStatus } from '../../../preload/index'

export function IntegrationsPanel(): ReactNode {
  const [st, setSt] = useState<HubStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  const [pct, setPct] = useState<number | null>(null)
  const load = useCallback(async () => setSt(await window.jarvis.hub.status()), [])
  useEffect(() => {
    void load()
    const a = window.jarvis.hub.onChanged(() => void load())
    const b = window.jarvis.hub.onLocalState((s) => {
      setPct(s.state === 'installing' ? (s.pct ?? 0) : null)
      if (s.state !== 'installing') void load()
    })
    return () => {
      a()
      b()
    }
  }, [load])

  const run = async (action: string): Promise<void> => {
    setBusy(action)
    setMsg('')
    try {
      setMsg(await window.jarvis.hub.action(action))
    } finally {
      setBusy(null)
      void load()
    }
  }
  const btn = (action: string, label: string, danger = false): ReactNode => (
    <button className={`btn btn-xs ${danger ? 'btn-ghost' : ''}`} disabled={busy !== null} onClick={() => void run(action)}>
      {busy === action ? '…' : label}
    </button>
  )
  if (!st) return null
  const l = st.local
  return (
    <div className="set-group" data-testid="integrations">
      <div className="set-title">비서 연동</div>

      <div className="set-row">
        <span>로컬 모델 (오프라인)</span>
        <b>{!l.up ? 'Ollama 꺼짐/없음' : l.textModel ? `${l.textModel}${l.visionModel ? ' · 화면 보기 가능' : ''}` : '설치된 모델 없음'}</b>
      </div>
      <div className="set-row">
        <span>모드</span>
        <b>{l.mode === 'always' ? '오프라인 모드 (로컬만)' : l.mode === 'off' ? '끔' : '자동 (모델 연결이 없을 때만)'}</b>
        {l.mode === 'always' ? btn('offline-off', '끄기') : btn('offline-on', '오프라인 모드 켜기')}
        {btn('local-install', '모델 설치')}
      </div>
      {pct !== null && <div className="muted small">모델 내려받는 중… {pct}%</div>}
      <div className="muted small">인터넷·로그인 없이 이 컴퓨터 안의 작은 모델이 간단한 대화, 앱 열기, 알림·예약, 화면 설명을 해요. 오프라인 모드에서는 대화와 화면이 컴퓨터 밖으로 나가지 않아요. (코드 작업은 클라우드 모델이 필요해요)</div>

      <div className="set-row">
        <span>텔레그램</span>
        <b>{!st.telegram.connected ? '연결 안 됨' : st.telegram.paired ? `연결됨 · @${st.telegram.botName ?? ''} · ${st.telegram.ownerName ?? ''}` : `봇 준비됨 (@${st.telegram.botName ?? ''}) — 내 계정 연결 대기`}</b>
        {st.telegram.connected && st.telegram.paired ? btn('telegram-disconnect', '끊기', true) : btn('telegram-connect', st.telegram.connected ? '코드 다시 받기' : '연결')}
      </div>
      <div className="muted small">휴대폰에서 텔레그램으로 말을 걸면 PC 가 처리해요. PC 가 켜져 있을 때만 동작하고, 꺼져 있는 동안 온 말은 켜질 때 확인하고 실행해요.</div>

      <div className="set-row">
        <span>캘린더</span>
        <b>{st.calendar.sources.length ? st.calendar.sources.join(', ') : '연결 안 됨'}</b>
        {btn('calendar-connect', '연결')}
        {st.calendar.sources.length > 0 && btn('calendar-disconnect', '해제', true)}
      </div>
      <label className="set-row">
        <span>일정 미리 알림 (분 전, 0=끔)</span>
        <input type="number" min={0} max={120} defaultValue={st.calendar.alertMinutes} onBlur={(e) => void window.jarvis.hub.setAlertMinutes(Number(e.target.value))} style={{ width: 70 }} />
      </label>

      <div className="set-row">
        <span>메일</span>
        <b>{st.mail.address ?? '연결 안 됨'}</b>
        {btn('mail-connect', st.mail.address ? '다시 연결' : '연결')}
        {st.mail.address && btn('mail-disconnect', '해제', true)}
      </div>
      <div className="muted small">Gmail·네이버·다음 메일 (앱 비밀번호). 읽을 때 읽음 표시는 바뀌지 않고, 보낼 때는 항상 확인을 받아요. 비밀번호·토큰·주소는 암호화해 이 컴퓨터에만 저장해요.</div>
      {msg && (
        <div className="muted small" style={{ whiteSpace: 'pre-wrap' }} data-testid="integrations-msg">
          {msg}
        </div>
      )}
    </div>
  )
}
