// 바탕화면 홀로그램: JARVIS 창에서 홀로그램만 꺼내 배경 없는 투명 창으로 띄운다.
//  - 드래그로 옮기고(위치 기억), 휠로 크기 조절, 더블클릭하면 JARVIS 창, 오른쪽 클릭 메뉴
//  - 홀로그램 둘레 밖(투명한 모서리)은 클릭이 아래 바탕화면으로 통과한다
//  - 상태(듣기·생각·말하기·작업 중·소리 크기)는 JARVIS 창이 그대로 넘겨준다
import { BrowserWindow, Menu, screen } from 'electron'
import { join } from 'node:path'

export const ORB_MIN = 180
export const ORB_MAX = 640

/** 크기 바꾸기 — 가운데를 그대로 두고 (화면 밖으로 나가지 않게는 OS 가 맞춘다) */
export function resizeAround(b: { x: number; y: number; width: number }, size: number): { x: number; y: number; size: number } {
  const n = Math.round(Math.max(ORB_MIN, Math.min(ORB_MAX, size)))
  const cx = b.x + b.width / 2
  const cy = b.y + b.width / 2
  return { x: Math.round(cx - n / 2), y: Math.round(cy - n / 2), size: n }
}

/** 저장해 둔 위치가 지금 화면 안에 있는지 (모니터를 뺐으면 가운데 아래쪽으로) */
export function placeOrb(saved: { x?: number; y?: number; size: number }, displays: Array<{ x: number; y: number; width: number; height: number }>, primary: { x: number; y: number; width: number; height: number }): { x: number; y: number } {
  const s = saved.size
  if (saved.x !== undefined && saved.y !== undefined) {
    const cx = saved.x + s / 2
    const cy = saved.y + s / 2
    if (displays.some((d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height)) return { x: saved.x, y: saved.y }
  }
  return { x: Math.round(primary.x + primary.width - s - 40), y: Math.round(primary.y + primary.height - s - 40) }
}

export interface OrbHost {
  preload: string
  load: (w: BrowserWindow) => void
  get: () => { open: boolean; x?: number; y?: number; size: number }
  save: (patch: { open?: boolean; x?: number; y?: number; size?: number }) => void
  showMain: () => void
  /** 오른쪽 클릭 메뉴의 "창 안으로 넣기" */
  putBack: () => void
}

export class DesktopOrb {
  win: BrowserWindow | null = null
  private drag: { sx: number; sy: number; wx: number; wy: number } | null = null
  constructor(private readonly host: OrbHost) {}

  get isOpen(): boolean {
    return !!this.win && !this.win.isDestroyed()
  }

  open(): void {
    if (this.isOpen) {
      this.win!.showInactive()
      return
    }
    const st = this.host.get()
    const size = Math.max(ORB_MIN, Math.min(ORB_MAX, st.size || 320))
    const pos = placeOrb({ ...st, size }, screen.getAllDisplays().map((d) => d.workArea), screen.getPrimaryDisplay().workArea)
    const w = new BrowserWindow({
      width: size,
      height: size,
      x: pos.x,
      y: pos.y,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      hasShadow: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      title: 'JARVIS 홀로그램',
      webPreferences: { preload: this.host.preload, sandbox: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false }
    })
    w.setAlwaysOnTop(true, 'floating')
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    w.once('ready-to-show', () => w.showInactive())
    w.on('closed', () => {
      if (this.win === w) this.win = null
    })
    this.host.load(w)
    this.win = w
    this.host.save({ open: true, size })
  }

  close(): void {
    const w = this.win
    this.win = null
    if (w && !w.isDestroyed()) w.destroy()
    this.host.save({ open: false })
  }

  /** 렌더러가 보낸 신호 처리 */
  dragStart(): void {
    if (!this.isOpen) return
    const c = screen.getCursorScreenPoint()
    const [wx, wy] = this.win!.getPosition()
    this.drag = { sx: c.x, sy: c.y, wx, wy }
  }
  dragMove(): void {
    if (!this.drag || !this.isOpen) return
    const c = screen.getCursorScreenPoint()
    this.win!.setPosition(this.drag.wx + c.x - this.drag.sx, this.drag.wy + c.y - this.drag.sy)
  }
  dragEnd(): void {
    if (!this.drag || !this.isOpen) return
    this.drag = null
    const [x, y] = this.win!.getPosition()
    this.host.save({ x, y })
  }
  /** 홀로그램 바깥(투명 부분)에서는 클릭을 아래로 흘려보낸다 */
  passThrough(on: boolean): void {
    if (this.isOpen) this.win!.setIgnoreMouseEvents(on, { forward: true })
  }
  resize(factor: number): void {
    if (!this.isOpen) return
    const b = this.win!.getBounds()
    const r = resizeAround({ x: b.x, y: b.y, width: b.width }, b.width * factor)
    this.win!.setBounds({ x: r.x, y: r.y, width: r.size, height: r.size })
    this.host.save({ x: r.x, y: r.y, size: r.size })
  }
  menu(): void {
    if (!this.isOpen) return
    Menu.buildFromTemplate([
      { label: 'JARVIS 창 열기', click: () => this.host.showMain() },
      { type: 'separator' },
      { label: '크게', click: () => this.resize(1.2) },
      { label: '작게', click: () => this.resize(1 / 1.2) },
      { type: 'separator' },
      { label: '창 안으로 넣기', click: () => this.host.putBack() }
    ]).popup({ window: this.win! })
  }
}

export const orbPreloadPath = (dir: string): string => join(dir, '../preload/index.cjs')
