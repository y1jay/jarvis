// 바탕화면 홀로그램 창: 배경 없이 홀로그램만.
//  드래그 = 옮기기 · 휠 = 크기 · 두 번 누르기 = JARVIS 창 · 오른쪽 클릭 = 메뉴
//  둥근 홀로그램 밖(투명한 모서리)에서는 클릭이 아래 바탕화면으로 통과한다
import { useEffect, useRef, type ReactNode } from 'react'
import { HologramScene, type HoloState } from './hologram/HologramScene'

/** 창 가운데에서 이 비율 안쪽만 홀로그램으로 본다 (나머지는 클릭 통과) */
export const ORB_HIT_RADIUS = 0.42

export function insideOrb(x: number, y: number, w: number, h: number): boolean {
  const r = Math.min(w, h) * ORB_HIT_RADIUS
  return Math.hypot(x - w / 2, y - h / 2) <= r
}

export function OrbView(): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const api = window.jarvis.orb
    const scene = new HologramScene(el)
    const off = api.onState((p) => {
      if (p.state) scene.setState(p.state as HoloState)
      if (p.working !== undefined) scene.setWorking(p.working)
      if (p.level !== undefined) scene.setLevel(p.level)
    })
    api.ready()

    let dragging = false
    let moved = false
    let passing: boolean | null = null
    const setPass = (on: boolean): void => {
      if (passing === on) return
      passing = on
      api.pass(on)
    }
    const onMove = (e: MouseEvent): void => {
      if (dragging) {
        moved = true
        api.drag('move')
        return
      }
      setPass(!insideOrb(e.clientX, e.clientY, window.innerWidth, window.innerHeight))
    }
    const onDown = (e: MouseEvent): void => {
      if (e.button !== 0 || !insideOrb(e.clientX, e.clientY, window.innerWidth, window.innerHeight)) return
      dragging = true
      moved = false
      api.drag('start')
    }
    const onUp = (): void => {
      if (!dragging) return
      dragging = false
      api.drag('end')
    }
    const onDbl = (e: MouseEvent): void => {
      if (!moved && insideOrb(e.clientX, e.clientY, window.innerWidth, window.innerHeight)) api.openMain()
    }
    const onMenu = (e: MouseEvent): void => {
      e.preventDefault()
      api.menu()
    }
    let wheelAt = 0
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const t = Date.now()
      if (t - wheelAt < 60) return
      wheelAt = t
      api.resize(e.deltaY < 0 ? 1.08 : 1 / 1.08)
    }
    const onLeave = (): void => setPass(true)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('dblclick', onDbl)
    window.addEventListener('contextmenu', onMenu)
    window.addEventListener('wheel', onWheel, { passive: false })
    document.addEventListener('mouseleave', onLeave)
    return () => {
      off()
      scene.dispose()
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('dblclick', onDbl)
      window.removeEventListener('contextmenu', onMenu)
      window.removeEventListener('wheel', onWheel)
      document.removeEventListener('mouseleave', onLeave)
    }
  }, [])
  return <div ref={box} className="orb-stage" data-testid="desktop-orb" />
}
