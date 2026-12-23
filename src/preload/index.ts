import { contextBridge, ipcRenderer } from 'electron'
import type {
  JobInfo,
  LexiconEntry,
  MemoryItem,
  SessionInfo,
  AgentEventEnvelope,
  ApprovalRequest,
  ApprovalResponse,
  AuditEntry,
  AuthStatus,
  GitCommitInfo,
  GitStatus,
  JarvisSettings,
  ProviderId
} from '../shared/types'

export interface ScheduledTaskInfo {
  id: string
  kind: 'reminder' | 'prompt'
  text: string
  timer?: boolean
  at: number
  repeat?: unknown
  label: string
  createdAt: number
  via: string
  status: 'active' | 'done' | 'cancelled'
  firedCount: number
  lastFiredAt?: number
}
export interface ScheduleSnapshot {
  active: ScheduledTaskInfo[]
  recent: ScheduledTaskInfo[]
}
export interface HubStatus {
  local: { mode: 'auto' | 'always' | 'off'; up: boolean; models: string[]; textModel: string | null; toolModel: string | null; visionModel: string | null }
  telegram: { connected: boolean; paired: boolean; botName: string | null; ownerName: string | null }
  calendar: { sources: string[]; alertMinutes: number }
  mail: { address: string | null }
}

const invoke = <T>(ch: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(ch, ...args)
function on<T>(ch: string, cb: (p: T) => void): () => void {
  const fn = (_e: unknown, p: T): void => cb(p)
  ipcRenderer.on(ch, fn)
  return () => ipcRenderer.removeListener(ch, fn)
}

interface GitResult {
  code: number
  stdout: string
  stderr: string
  approved?: boolean
  hash?: string
}

const api = {
  settings: {
    get: () => invoke<JarvisSettings>('settings:get'),
    update: (patch: unknown) => invoke<JarvisSettings>('settings:update', patch),
    onChanged: (cb: (s: JarvisSettings) => void) => on('settings:changed', cb)
  },
  project: {
    choose: () => invoke<JarvisSettings>('project:choose'),
    set: (dir: string | null) => invoke<JarvisSettings>('project:set', dir),
    list: () => invoke<string[]>('project:list')
  },
  auth: {
    status: (p: ProviderId) => invoke<AuthStatus>('auth:status', p),
    login: (p: ProviderId) => invoke<AuthStatus>('auth:login', p),
    logout: (p: ProviderId) => invoke<AuthStatus>('auth:logout', p),
    setKey: (p: ProviderId, key: string) => invoke<AuthStatus>('auth:setKey', p, key),
    clearKey: (p: ProviderId) => invoke<AuthStatus>('auth:clearKey', p),
    onLog: (cb: (p: { provider: ProviderId; line: string }) => void) => on('auth:log', cb),
    onChanged: (cb: (s: AuthStatus) => void) => on('auth:changed', cb)
  },
  agent: {
    send: (prompt: string, via: 'voice' | 'text' = 'text') => invoke<{ jobId: string }>('agent:send', prompt, via),
    interrupt: (via: 'click' | 'voice' = 'click', transcript?: string) => invoke<void>('agent:interrupt', via, transcript),
    reset: () => invoke<void>('agent:reset'),
    onEvent: (cb: (e: AgentEventEnvelope) => void) => on('agent:event', cb),
    onTurnStart: (cb: (e: { turnId: string; sessionId: string; provider: ProviderId; prompt: string; jobId?: string }) => void) => on('agent:turn-start', cb),
    onDone: (cb: (e: { turnId: string; sessionId: string; provider: ProviderId }) => void) => on('agent:done', cb)
  },
  jarvis: {
    onJob: (cb: (j: JobInfo) => void) => on('jarvis:job', cb),
    onJobDone: (cb: (j: JobInfo) => void) => on('jarvis:job-done', cb),
    onJobDelta: (cb: (d: { jobId: string; text: string }) => void) => on('jarvis:job-delta', cb),
    onSpeak: (cb: (text: string) => void) => on('jarvis:speak', cb),
    history: (limit?: number) => invoke<Array<{ type: 'job'; ts: string; jobId: string; prompt: string; answer: string; status: string; via: string; tasks: Array<{ title: string; sessionId: string; status: string; instruction: string }> }>>('jarvis:history', limit)
  },
  session: {
    list: () => invoke<{ sessions: SessionInfo[]; focused: string | null }>('session:list'),
    create: (opts: { provider?: ProviderId; projectDir?: string | null } = {}) => invoke<SessionInfo>('session:new', opts),
    focus: (id: string) => invoke<SessionInfo | null>('session:focus', id),
    close: (id: string) => invoke<void>('session:close', id),
    send: (id: string, prompt: string) => invoke<{ ok: boolean }>('session:send', id, prompt),
    onList: (cb: (p: { sessions: SessionInfo[]; focused: string | null }) => void) => on('session:list', cb)
  },
  memory: {
    list: () => invoke<{ items: MemoryItem[]; lexicon: LexiconEntry[]; conversations: number; path: string }>('memory:list'),
    remove: (id: string) => invoke<MemoryItem[]>('memory:delete', id),
    add: (text: string) => invoke<MemoryItem[]>('memory:add', text),
    removePhrase: (phrase: string) => invoke<LexiconEntry[]>('lexicon:delete', phrase),
    onChanged: (cb: () => void) => {
      const a = on('memory:changed', cb)
      const b = on('lexicon:changed', cb)
      return () => {
        a()
        b()
      }
    }
  },
  question: {
    onAsk: (cb: (q: { id: string; text: string; kind: 'choice' | 'text' | 'secret' | 'code'; options?: string[]; from?: string; createdAt: number }) => void) => on('jarvis:question', cb),
    onDone: (cb: (id: string) => void) => on('jarvis:question-done', cb),
    answer: (id: string, value: string | null) => invoke<boolean>('question:answer', id, value),
    list: () => invoke<Array<{ id: string; text: string; kind: 'choice' | 'text' | 'secret' | 'code'; options?: string[]; from?: string; createdAt: number }>>('question:list')
  },
  browser: {
    setBounds: (r: { x: number; y: number; width: number; height: number } | null) => invoke<void>('browser:bounds', r),
    navigate: (url: string) => invoke<unknown>('browser:navigate', url),
    back: () => invoke<void>('browser:back'),
    forward: () => invoke<void>('browser:forward'),
    reload: () => invoke<void>('browser:reload'),
    close: () => invoke<void>('browser:close'),
    state: () => invoke<{ open: boolean; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean }>('browser:state'),
    onState: (cb: (s: { open: boolean; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean }) => void) => on('browser:state', cb)
  },
  device: {
    start: (platform?: 'ios' | 'android', name?: string) => invoke<string>('device:start', platform, name),
    startChoice: (platform: 'ios' | 'android', id: string) => invoke<string>('device:startChoice', platform, id),
    stop: () => invoke<string>('device:stop'),
    stream: (on: boolean) => invoke<void>('device:stream', on),
    tap: (x: number, y: number) => invoke<string>('device:tap', x, y),
    swipe: (x1: number, y1: number, x2: number, y2: number) => invoke<string>('device:swipe', x1, y1, x2, y2),
    key: (k: string) => invoke<string>('device:key', k),
    text: (t: string) => invoke<string>('device:text', t),
    choices: () => invoke<Array<{ platform: 'ios' | 'android'; id: string; label: string }>>('device:choices'),
    onFrame: (cb: (f: { data: string; size: { width: number; height: number } | null; platform: 'ios' | 'android' | null }) => void) => on('device:frame', cb),
    onStatus: (cb: (s: { platform: 'ios' | 'android' | null; state: 'booting' | 'running' | 'stopped' | 'error'; name?: string; log?: string }) => void) => on('device:status', cb)
  },
  popup: { onOpen: (cb: (kind: 'browser' | 'device') => void) => on('popup:open', cb), onClose: (cb: (kind: 'browser' | 'device' | 'app' | 'all') => void) => on('popup:close', cb) },
  /** 앱 비춰 보기 (카카오톡 등) */
  mirror: {
    onOpen: (cb: (p: { app: string }) => void) => on('mirror:open', cb),
    onClose: (cb: (app: string) => void) => on('mirror:close', cb),
    windows: (app: string) => invoke<Array<{ id: string; title: string }>>('mirror:windows', app),
    click: (app: string, title: string, rx: number, ry: number, o?: { double?: boolean; right?: boolean }) => invoke<{ ok: boolean; message: string }>('mirror:click', app, title, rx, ry, o ?? {}),
    type: (app: string, text: string, enter: boolean) => invoke<{ ok: boolean; message: string }>('mirror:type', app, text, enter)
  },
  power: {
    status: () => invoke<{ clamshell: boolean; keepAwake: boolean }>('power:status'),
    onVoiceRestart: (cb: (p: { reason: string }) => void) => on('voice:restart', cb)
  },
  stt: {
    status: () => invoke<{ available: boolean; state: string; progress?: number; message?: string; model?: string }>('stt:status'),
    start: () => invoke<boolean>('stt:start'),
    transcribe: (buf: ArrayBuffer) => invoke<string>('stt:transcribe', buf),
    /** 학습용 말소리 샘플 (Opus 압축) — main 이 암호로 잠가 저장 */
    sample: (s: { heard: string; packets: ArrayBuffer[]; sampleRate: number; device?: string }) => invoke<void>('stt:sample', s),
    onState: (cb: (s: { available: boolean; state: string; progress?: number; message?: string; model?: string }) => void) => on('stt:state', cb)
  },
  voice: {
    report: (list: Array<{ name: string; lang: string }>) => invoke<void>('voice:report', list),
    classifyApproval: (utterance: string, title: string, detail: string) => invoke<{ decision: 'approve' | 'deny' | null; source: string }>('voice:classifyApproval', utterance, title, detail),
    learnApproval: (utterance: string, decision: 'approve' | 'deny') => invoke<LexiconEntry | null>('voice:learnApproval', utterance, decision)
  },
  /** 알림·타이머·반복 예약 */
  schedule: {
    list: () => invoke<ScheduleSnapshot>('schedule:list'),
    add: (text: string) => invoke<{ ok: boolean; message: string }>('schedule:add', text),
    cancel: (id: string) => invoke<boolean>('schedule:cancel', id),
    onChanged: (cb: (s: ScheduleSnapshot) => void) => on('schedule:changed', cb)
  },
  /** 비서 연동 (로컬 모델·텔레그램·캘린더·메일) */
  hub: {
    status: () => invoke<HubStatus>('hub:status'),
    /** telegram-connect | telegram-disconnect | calendar-connect | calendar-disconnect | mail-connect | mail-disconnect | local-install | offline-on | offline-off */
    action: (a: string) => invoke<string>('hub:action', a),
    setAlertMinutes: (n: number) => invoke<number>('hub:setAlertMinutes', n),
    onChanged: (cb: () => void) => on('hub:changed', cb),
    onLocalState: (cb: (s: { state: 'installing' | 'ready' | 'error'; model: string; pct?: number; status?: string; message?: string }) => void) => on('local:state', cb)
  },
  sites: {
    list: () => invoke<Array<{ key: string; name: string; domain: string; connectedAt: string }>>('sites:list'),
    login: (q: string) => invoke<string>('sites:login', q),
    logout: (key: string) => invoke<Array<{ key: string; name: string; domain: string; connectedAt: string }>>('sites:logout', key),
    onChanged: (cb: (l: Array<{ key: string; name: string; domain: string; connectedAt: string }>) => void) => on('sites:changed', cb)
  },
  approval: {
    onRequest: (cb: (r: ApprovalRequest) => void) => on('approval:request', cb),
    respond: (r: ApprovalResponse) => invoke<void>('approval:respond', r)
  },
  git: {
    status: () => invoke<GitStatus>('git:status'),
    diff: (opts: { path?: string; staged?: boolean } = {}) => invoke<string>('git:diff', opts),
    log: (n?: number) => invoke<GitCommitInfo[]>('git:log', n),
    stage: (paths: string[]) => invoke<GitResult>('git:stage', paths),
    unstage: (paths: string[]) => invoke<GitResult>('git:unstage', paths),
    commit: (message: string) => invoke<GitResult>('git:commit', message),
    push: () => invoke<GitResult>('git:push'),
    suggestMessage: () => invoke<string>('git:suggestMessage')
  },
  audit: {
    list: (opts: { limit?: number; action?: string; project?: string } = {}) => invoke<AuditEntry[]>('audit:list', opts),
    path: () => invoke<string>('audit:path')
  },
  media: { request: (kind: 'camera' | 'microphone') => invoke<boolean>('media:request', kind) },
  /** 사람 같은 목소리 (Qwen3 / Supertonic) */
  tts: {
    /** 지금 고른 목소리로 문장 → 소리(WAV). 운영체제 목소리면 null */
    speak: (text: string) => invoke<ArrayBuffer | null>('tts:speak', text),
    /** 목소리 미리듣기 (설치 안 된 엔진이면 오류) */
    preview: (voiceId: string) => invoke<ArrayBuffer | null>('tts:preview', voiceId),
    voices: () => invoke<Array<{ id: string; engine: string; label: string; desc: string; installed: boolean; favorite: boolean }>>('tts:voices'),
    /** 이 목소리로 바꾸기 (필요하면 엔진 설치 — Qwen3 는 승인 후) → 결과 메시지 */
    use: (voiceId: string) => invoke<string>('tts:use', voiceId),
    favorite: (voiceId: string, on: boolean) => invoke<string[]>('tts:favorite', voiceId, on),
    onState: (cb: (s: { engine: string; state: string; message?: string; progress?: number }) => void) => on('tts:state', cb)
  },
  orb: {
    set: (out: boolean) => invoke<string>('orb:set', out),
    isOpen: () => invoke<boolean>('orb:isOpen'),
    onChanged: (cb: (open: boolean) => void) => on('orb:changed', cb),
    /** JARVIS 창 → 바탕화면 홀로그램: 상태 넘기기 */
    push: (p: { state?: string; level?: number; working?: boolean }) => ipcRenderer.send('orb:push', p),
    onNeedState: (cb: () => void) => on('orb:need-state', cb),
    /** 바탕화면 홀로그램 창에서 쓰는 것 */
    onState: (cb: (p: { state?: string; level?: number; working?: boolean }) => void) => on('orb:state', cb),
    ready: () => ipcRenderer.send('orb:ready'),
    drag: (phase: 'start' | 'move' | 'end') => ipcRenderer.send('orb:drag', phase),
    pass: (on: boolean) => ipcRenderer.send('orb:pass', on),
    resize: (factor: number) => ipcRenderer.send('orb:resize', factor),
    menu: () => ipcRenderer.send('orb:menu'),
    openMain: () => ipcRenderer.send('orb:main')
  },
  win: {
    minimize: () => invoke<void>('win:minimize'),
    toggleMaximize: () => invoke<void>('win:toggleMaximize'),
    close: () => invoke<void>('win:close'),
    summon: () => invoke<void>('win:summon')
  },
  app: {
    info: () => invoke<{ platform: string; version: string; userData: string; cwd: string }>('app:info'),
    onSummon: (cb: () => void) => on('jarvis:summon', cb),
    /** 대화창 열기/닫기 ("대화창 닫아") */
    onPanel: (cb: (open: boolean) => void) => on('ui:panel', cb),
    /** 왼쪽 AI 연결 창 열기/닫기 */
    onSide: (cb: (open: boolean) => void) => on('ui:side', cb),
    /** 탭 열기 ("다른 목소리 미리듣기" → 설정) */
    onTab: (cb: (tab: string) => void) => on('ui:tab', cb),
    onToggleListen: (cb: () => void) => on('voice:toggle', cb)
  }
}

contextBridge.exposeInMainWorld('jarvis', api)
export type JarvisApi = typeof api
