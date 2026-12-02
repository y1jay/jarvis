import { describe, expect, it } from 'vitest'
import { parseOrbIntent } from '../../src/main/intents'
import { placeOrb, resizeAround, ORB_MAX, ORB_MIN } from '../../src/main/orb'
import { insideOrb } from '../../src/renderer/src/OrbView'
import { linkOrb } from '../../src/renderer/src/hologram/orbLink'

describe('바탕화면 홀로그램 — 말로', () => {
  it.each([
    ['홀로그램 바탕화면에 꺼내줘', 'out'],
    ['홀로그램만 빼줘', 'out'],
    ['홀로그램 따로 띄워줘', 'out'],
    ['홀로그램 분리해', 'out'],
    ['홀로그램 다시 넣어줘', 'in'],
    ['홀로그램 집어넣어', 'in'],
    ['홀로그램 원래대로 해줘', 'in'],
    ['홀로그램 창 안으로 돌려놔', 'in']
  ])('%s → %s', (t, want) => expect(parseOrbIntent(t)).toBe(want))
  it.each(['홀로그램 왜 꺼냈어', '홀로그램 꺼내지 마', '홀로그램 색깔 바꿔줘', '바탕화면 정리해줘', '코드 빼줘서 고마워?'])('아님: %s', (t) => expect(parseOrbIntent(t)).toBeNull())
})

describe('바탕화면 홀로그램 — 위치·크기', () => {
  const main = { x: 0, y: 25, width: 1512, height: 920 }
  it('저장한 위치가 화면 안이면 그대로, 모니터가 빠졌으면 오른쪽 아래', () => {
    expect(placeOrb({ x: 100, y: 200, size: 320 }, [main], main)).toEqual({ x: 100, y: 200 })
    expect(placeOrb({ x: 3000, y: 200, size: 320 }, [main], main)).toEqual({ x: 1512 - 320 - 40, y: 25 + 920 - 320 - 40 })
    expect(placeOrb({ size: 320 }, [main], main)).toEqual({ x: 1152, y: 585 })
  })
  it('크기는 가운데를 두고 바꾸고, 최소·최대를 넘지 않는다', () => {
    expect(resizeAround({ x: 100, y: 100, width: 300 }, 360)).toEqual({ x: 70, y: 70, size: 360 })
    expect(resizeAround({ x: 0, y: 0, width: 300 }, 5000).size).toBe(ORB_MAX)
    expect(resizeAround({ x: 0, y: 0, width: 300 }, 10).size).toBe(ORB_MIN)
  })
  it('홀로그램 둘레 안만 잡히고 모서리는 클릭이 통과', () => {
    expect(insideOrb(160, 160, 320, 320)).toBe(true)
    expect(insideOrb(160, 40, 320, 320)).toBe(true)
    expect(insideOrb(5, 5, 320, 320)).toBe(false)
    expect(insideOrb(315, 160, 320, 320)).toBe(false)
  })
})

describe('JARVIS 창 → 바탕화면 홀로그램 상태 넘기기', () => {
  it('바뀔 때만 넘기고, 소리 크기는 초당 30번까지', () => {
    let st = 'idle'
    const scene = {
      getState: () => st,
      setState: (s: string) => void (st = s),
      setWorking: (_on: boolean) => undefined,
      setLevel: (_v: number) => undefined
    }
    const sent: unknown[] = []
    let t = 0
    const link = linkOrb(scene as never, { push: (p) => sent.push(p) }, () => t)
    scene.setState('listening' as never)
    scene.setState('listening' as never)
    expect(st).toBe('listening')
    scene.setWorking(true as never)
    scene.setWorking(true as never)
    scene.setLevel(0.5 as never)
    t = 10
    scene.setLevel(0.6 as never)
    t = 50
    scene.setLevel(0.7 as never)
    expect(sent).toEqual([{ state: 'listening' }, { working: true }, { level: 0.5 }, { level: 0.7 }])
    link.resend()
    expect(sent.at(-1)).toEqual({ state: 'listening', working: true, level: 0.7 })
  })
})
