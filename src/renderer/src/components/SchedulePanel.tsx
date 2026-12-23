// 예약 탭: 걸려 있는 알림·타이머·반복 예약 + 최근 실행. 말로도 ("10분 뒤에 알려줘") 여기서도 만들 수 있다.
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ScheduleSnapshot, ScheduledTaskInfo } from '../../../preload/index'

function left(ms: number): string {
  if (ms <= 0) return '곧'
  const s = Math.round(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h) return `${h}시간 ${m}분`
  if (m) return `${m}분 ${s % 60}초`
  return `${s}초`
}

export function SchedulePanel(): ReactNode {
  const [snap, setSnap] = useState<ScheduleSnapshot>({ active: [], recent: [] })
  const [text, setText] = useState('')
  const [msg, setMsg] = useState('')
  const [, tick] = useState(0)
  const load = useCallback(async () => setSnap(await window.jarvis.schedule.list()), [])
  useEffect(() => {
    void load()
    const off = window.jarvis.schedule.onChanged(setSnap)
    const t = setInterval(() => tick((x) => x + 1), 1000)
    return () => {
      off()
      clearInterval(t)
    }
  }, [load])

  const add = async (): Promise<void> => {
    const r = await window.jarvis.schedule.add(text.trim())
    setMsg(r.message)
    if (r.ok) setText('')
    void load()
  }
  const what = (t: ScheduledTaskInfo): string => (t.timer ? '타이머' : t.kind === 'prompt' ? `할 일: ${t.text}` : t.text || '알림')

  return (
    <div className="schedule panel-pad" data-testid="schedule-panel">
      <div className="muted small">PC 가 켜져 있을 때 울려요. 꺼져 있던 동안 지난 알림은 켜질 때 알려 드려요. 말로 "10분 뒤에 알려줘", "매일 오전 8시에 일정 정리해줘"라고 해도 됩니다.</div>
      <div className="row mem-add">
        <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && text.trim() && void add()} placeholder="예) 내일 오전 9시에 회의 알려줘" />
        <button className="btn btn-xs" disabled={!text.trim()} onClick={() => void add()}>
          추가
        </button>
      </div>
      {msg && <div className="muted small">{msg}</div>}

      <div className="set-group">
        <div className="set-title">걸려 있는 예약 ({snap.active.length})</div>
        {snap.active.length === 0 && <div className="muted small">걸려 있는 알림·타이머가 없어요.</div>}
        {snap.active.map((t) => (
          <div key={t.id} className="mem">
            <span className="mem-cat">{t.label}</span>
            <span className="mem-text">{what(t)}</span>
            <span className="muted small">{t.repeat ? '반복' : left(t.at - Date.now())}</span>
            <button
              className="sess-x"
              title="취소"
              onClick={async () => {
                await window.jarvis.schedule.cancel(t.id)
                void load()
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <div className="set-group">
        <div className="set-title">최근 실행·취소</div>
        {snap.recent.length === 0 && <div className="muted small">아직 없어요.</div>}
        {snap.recent.map((t) => (
          <div key={t.id} className="mem">
            <span className={`mem-cat ${t.status === 'cancelled' ? 'cat-no' : 'cat-ok'}`}>{t.status === 'cancelled' ? '취소' : '실행'}</span>
            <span className="mem-text">{what(t)}</span>
            <span className="muted small">{t.lastFiredAt ? new Date(t.lastFiredAt).toLocaleString('ko-KR') : t.label}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
