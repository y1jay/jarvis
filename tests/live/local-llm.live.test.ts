// 실제 로컬 Ollama 로 확인 (인터넷·토큰 불필요). Ollama 가 꺼져 있거나 모델이 없으면 건너뛴다.
import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { describeImage, LocalChat, localStatus, OllamaClient, runLocalAgent, type LocalStatus, type LocalTool } from '../../src/main/ollama'

const client = new OllamaClient()
let st: LocalStatus

beforeAll(async () => {
  st = await localStatus(client)
  console.log('[local] 상태', JSON.stringify(st))
}, 120000)

describe('로컬 모델 (실제 Ollama)', () => {
  it('한국어로 짧게 대화한다 (오프라인)', async () => {
    if (!st.up || !st.textModel) return console.warn('건너뜀: Ollama 없음')
    const chat = new LocalChat(client, { model: () => st.textModel!, name: () => '자비스', memory: () => '' })
    const t0 = Date.now()
    const ans = await chat.ask('안녕, 너 이름이 뭐야?')
    console.log(`[local] ${st.textModel} ${Date.now() - t0}ms →`, ans)
    expect(ans.length).toBeGreaterThan(2)
    expect(/[가-힣]/.test(ans)).toBe(true)
  })

  it('도구 호출: 앱 열기 도구를 스스로 골라 호출한다 (안전한 가짜 도구)', async () => {
    if (!st.up || !st.toolModel) return console.warn('건너뜀: 도구 지원 모델 없음')
    const opened: string[] = []
    const tools: LocalTool[] = [
      { def: { type: 'function', function: { name: 'open_app', description: '컴퓨터의 앱을 연다', parameters: { type: 'object', properties: { name: { type: 'string', description: '앱 이름' } }, required: ['name'] } } }, run: async (a) => (opened.push(String(a.name)), `${a.name} 을(를) 열었습니다`) },
      { def: { type: 'function', function: { name: 'get_time', description: '지금 시각을 알려준다', parameters: { type: 'object', properties: {} } } }, run: async () => '오후 3시 20분' }
    ]
    const t0 = Date.now()
    const out = await runLocalAgent(client, { model: st.toolModel, system: '너는 한국어 음성 비서다. 도구로 할 수 있는 일은 도구를 써서 하고, 결과를 짧게 한국어로 알려 준다.', user: '메모장 열어줘', tools, requireTool: true })
    console.log(`[local] ${st.toolModel} 도구 ${Date.now() - t0}ms → 열린 앱: ${JSON.stringify(opened)} / 답: ${out}`)
    expect(opened.join(' ')).toMatch(/메모장|notepad/i)
    // 도구를 안 불렀다면 열었다고 말하면 안 된다
    if (!opened.length) expect(out).not.toMatch(/열었/)
  })

  it('화면 보기: 이미지를 이 컴퓨터 안에서 설명한다 (비전)', async () => {
    if (!st.up || !st.visionModel) return console.warn('건너뜀: 비전 모델 없음')
    const png = readFileSync('build/icon.png')
    const t0 = Date.now()
    const ans = await describeImage(client, st.visionModel, png, '이 이미지에 뭐가 보여?')
    console.log(`[local] ${st.visionModel} 비전 ${Date.now() - t0}ms →`, ans)
    expect(ans.length).toBeGreaterThan(5)
  })
})
