// JARVIS 창의 홀로그램 → 바탕화면 홀로그램으로 상태를 그대로 넘긴다 (듣기·생각·말하기·작업 중·소리 크기)
import type { HologramScene, HoloState } from './HologramScene'

export interface OrbSink {
  push: (p: { state?: string; level?: number; working?: boolean }) => void
}

/** scene 의 setState/setWorking/setLevel 을 감싸서 바뀔 때마다 넘긴다. 소리 크기는 초당 30번까지만 */
export function linkOrb(scene: HologramScene, sink: OrbSink, now: () => number = () => performance.now()): { resend: () => void } {
  let state: HoloState = scene.getState()
  let working = false
  let level = 0
  let lastLevelAt = -Infinity
  const setState = scene.setState.bind(scene)
  const setWorking = scene.setWorking.bind(scene)
  const setLevel = scene.setLevel.bind(scene)
  scene.setState = (s: HoloState): void => {
    setState(s)
    if (s !== state) sink.push({ state: s })
    state = s
  }
  scene.setWorking = (on: boolean): void => {
    setWorking(on)
    if (on !== working) sink.push({ working: on })
    working = on
  }
  scene.setLevel = (v: number): void => {
    setLevel(v)
    level = v
    const t = now()
    if (t - lastLevelAt >= 33) {
      lastLevelAt = t
      sink.push({ level: v })
    }
  }
  return { resend: () => sink.push({ state, working, level }) }
}
