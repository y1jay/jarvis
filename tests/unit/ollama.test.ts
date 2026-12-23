import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describeImage, isLocalUrl, LocalChat, localStatus, OllamaClient, pickModel, runLocalAgent, type LocalTool } from '../../src/main/ollama'

// 가짜 Ollama 서버 — 요청을 기록하고 정해 둔 응답을 돌려준다
let srv: Server
let base = ''
const seen: Array<{ url: string; body: Record<string, unknown> }> = []
let chatScript: Array<Record<string, unknown>> = []

beforeAll(async () => {
  srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      seen.push({ url: req.url ?? '', body })
      const json = (o: unknown): void => {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(o))
      }
      if (req.url === '/api/version') return json({ version: '0.99' })
      if (req.url === '/api/tags')
        return json({
          models: [
            { name: 'nomic-embed-text:latest', size: 270e6 },
            { name: 'gemma3:4b', size: 3.4e9 },
            { name: 'qwen3:8b', size: 5e9 },
            { name: 'gemma4:e2b', size: 7.5e9 }
          ]
        })
      if (req.url === '/api/show') {
        const m = body.model as string
        return json({ capabilities: m.startsWith('nomic') ? ['embedding'] : m.startsWith('gemma3') ? ['completion', 'vision'] : ['completion', 'tools', 'thinking'] })
      }
      if (req.url === '/api/chat') {
        const next = chatScript.shift() ?? { message: { role: 'assistant', content: '기본 답' }, done: true }
        if (body.stream) {
          res.write(JSON.stringify({ message: { role: 'assistant', content: '안녕' }, done: false }) + '\n')
          res.write(JSON.stringify({ message: { role: 'assistant', content: '하세요' }, done: false }) + '\n')
          res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n')
          return
        }
        return json(next)
      }
      if (req.url === '/api/pull') {
        res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n')
        res.write(JSON.stringify({ status: 'downloading', total: 100, completed: 40 }) + '\n')
        res.write(JSON.stringify({ status: 'downloading', total: 100, completed: 100 }) + '\n')
        res.end(JSON.stringify({ status: 'success' }) + '\n')
        return
      }
      res.statusCode = 404
      res.end('no')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
})
afterAll(() => void srv.close())

describe('OllamaClient', () => {
  it('원격 주소는 거부한다 (대화·화면이 밖으로 나가지 않게)', () => {
    expect(isLocalUrl('http://127.0.0.1:11434')).toBe(true)
    expect(isLocalUrl('http://localhost:11434')).toBe(true)
    expect(isLocalUrl('http://192.168.0.5:11434')).toBe(false)
    expect(isLocalUrl('https://example.com')).toBe(false)
    expect(() => new OllamaClient('https://example.com')).toThrow(/localhost/)
  })

  it('up / models / capabilities', async () => {
    const c = new OllamaClient(base)
    expect(await c.up()).toBe(true)
    expect((await c.models()).map((m) => m.name)).toContain('gemma3:4b')
    expect(await c.capabilities('gemma3:4b')).toEqual(['completion', 'vision'])
  })
  it('꺼져 있으면 up=false (예외 없이)', async () => {
    expect(await new OllamaClient('http://127.0.0.1:9').up(300)).toBe(false)
  })

  it('localStatus: 임베딩 모델은 제외하고 텍스트/도구/비전 모델을 고른다', async () => {
    const st = await localStatus(new OllamaClient(base))
    expect(st.up).toBe(true)
    expect(st.textModel).toBe('qwen3:8b') // 우선순위: qwen3 > gemma
    expect(st.toolModel).toBe('qwen3:8b')
    expect(st.visionModel).toBe('gemma3:4b')
  })

  it('chat: think=false 로 보내고, 스트리밍은 글자 조각을 이어 준다', async () => {
    const c = new OllamaClient(base)
    seen.length = 0
    const parts: string[] = []
    const r = await c.chat({ model: 'gemma3:4b', messages: [{ role: 'user', content: 'hi' }], onDelta: (d) => parts.push(d) })
    expect(r.content).toBe('안녕하세요')
    expect(parts).toEqual(['안녕', '하세요'])
    expect(seen.at(-1)!.body.think).toBe(false)
    expect(seen.at(-1)!.body.stream).toBe(true)
  })

  it('pull: 진행률 콜백', async () => {
    const c = new OllamaClient(base)
    const pct: number[] = []
    await c.pull('qwen3.5:2b', (p) => pct.push(p))
    expect(pct).toContain(40)
    expect(pct.at(-1)).toBe(100) // success 줄
  })
})

describe('pickModel', () => {
  const models = [
    { name: 'gemma4:e2b', sizeBytes: 7.5e9 },
    { name: 'gemma3:4b', sizeBytes: 3.4e9 },
    { name: 'bge-m3', sizeBytes: 1e9 }
  ]
  const caps = { 'gemma4:e2b': ['completion', 'vision', 'tools'], 'gemma3:4b': ['completion', 'vision'], 'bge-m3': ['embedding'] }
  it('도구가 필요하면 tools 지원 모델만', () => expect(pickModel(models, caps, 'tools')).toBe('gemma4:e2b'))
  it('텍스트는 우선순위(gemma4 > gemma3 — 같은 계열이면 목록 순위)', () => expect(pickModel(models, caps, 'text')).toBe('gemma4:e2b'))
  it('사용자가 고른 모델이 있으면 그것을 먼저', () => expect(pickModel(models, caps, 'text', 'gemma3:4b')).toBe('gemma3:4b'))
  it('조건에 맞는 모델이 없으면 null', () => expect(pickModel([{ name: 'bge-m3', sizeBytes: 1 }], { 'bge-m3': ['embedding'] }, 'text')).toBeNull())
})

describe('LocalChat / runLocalAgent / describeImage', () => {
  it('LocalChat: 한국어 시스템 프롬프트·이전 대화를 함께 보낸다', async () => {
    const c = new OllamaClient(base)
    chatScript = [{ message: { role: 'assistant', content: '네, 1+1은 2예요.' }, done: true }]
    const chat = new LocalChat(c, { model: () => 'gemma3:4b', name: () => '자비스', memory: () => '' })
    seen.length = 0
    expect(await chat.ask('1+1은?')).toBe('네, 1+1은 2예요.')
    chatScript = [{ message: { role: 'assistant', content: '2예요.' }, done: true }]
    await chat.ask('그럼 방금 답이 뭐였지?')
    const msgs = seen.at(-1)!.body.messages as Array<{ role: string; content: string }>
    expect(msgs[0].role).toBe('system')
    expect(msgs[0].content).toContain('자비스')
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
  })

  it('runLocalAgent: 도구 호출 → 결과를 모델에 돌려주고 최종 답. 목록에 없는 도구는 실행하지 않는다', async () => {
    const c = new OllamaClient(base)
    const ran: string[] = []
    const tools: LocalTool[] = [
      { def: { type: 'function', function: { name: 'open_app', description: '앱 열기', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } }, run: async (a) => (ran.push(String(a.name)), '열었습니다') }
    ]
    chatScript = [
      { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'open_app', arguments: { name: '메모장' } } }, { function: { name: 'rm_rf', arguments: {} } }] }, done: true },
      { message: { role: 'assistant', content: '메모장을 열었어요.' }, done: true }
    ]
    const seenTools: string[] = []
    const out = await runLocalAgent(c, { model: 'qwen3:8b', system: 's', user: '메모장 열어줘', tools, onTool: (n, _a, r) => seenTools.push(`${n}:${r.slice(0, 6)}`) })
    expect(out).toBe('메모장을 열었어요.')
    expect(ran).toEqual(['메모장'])
    expect(seenTools[1]).toMatch(/^rm_rf:알 수 없는/)
  })


  it('requireTool: 말로만 "하겠습니다" 하면 재촉하고, 그래도 안 하면 했다고 말하지 않는다', async () => {
    const c = new OllamaClient(base)
    const ran: string[] = []
    const tools: LocalTool[] = [{ def: { type: 'function', function: { name: 'open_app', description: '', parameters: { type: 'object', properties: { name: { type: 'string' } } } } }, run: async (a) => (ran.push(String(a.name)), '열었습니다') }]
    // 1) 처음엔 말만 → 재촉받고 도구 호출 → 최종 답
    chatScript = [
      { message: { role: 'assistant', content: '메모장을 열겠습니다.' }, done: true },
      { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'open_app', arguments: { name: '메모장' } } }] }, done: true },
      { message: { role: 'assistant', content: '열었어요.' }, done: true }
    ]
    expect(await runLocalAgent(c, { model: 'm', system: 's', user: '메모장 열어줘', tools, requireTool: true })).toBe('열었어요.')
    expect(ran).toEqual(['메모장'])
    // 2) 끝까지 말만 → 거짓 성공 보고 금지
    ran.length = 0
    chatScript = [
      { message: { role: 'assistant', content: '열겠습니다.' }, done: true },
      { message: { role: 'assistant', content: '열었습니다.' }, done: true },
      { message: { role: 'assistant', content: '열었습니다!' }, done: true }
    ]
    const out = await runLocalAgent(c, { model: 'm', system: 's', user: '메모장 열어줘', tools, requireTool: true })
    expect(ran).toEqual([])
    expect(out).toMatch(/수행하지 못했어요/)
  })

  it('runLocalAgent: 모델의 마지막 말이 비어 있으면 도구 결과 문장으로 답한다', async () => {
    const c = new OllamaClient(base)
    const tools: LocalTool[] = [{ def: { type: 'function', function: { name: 'x', description: '', parameters: { type: 'object', properties: {} } } }, run: async () => '메모장을 열었습니다.' }]
    chatScript = [
      { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'x', arguments: {} } }] }, done: true },
      { message: { role: 'assistant', content: '' }, done: true }
    ]
    expect(await runLocalAgent(c, { model: 'm', system: 's', user: 'u', tools })).toBe('메모장을 열었습니다.')
  })

  it('runLocalAgent: 도구가 예외를 던져도 모델에게 실패로 알리고 계속', async () => {
    const c = new OllamaClient(base)
    const tools: LocalTool[] = [{ def: { type: 'function', function: { name: 'boom', description: '', parameters: { type: 'object', properties: {} } } }, run: async () => { throw new Error('터짐') } }]
    chatScript = [
      { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'boom', arguments: {} } }] }, done: true },
      { message: { role: 'assistant', content: '실패했어요.' }, done: true }
    ]
    expect(await runLocalAgent(c, { model: 'm', system: 's', user: 'u', tools })).toBe('실패했어요.')
  })

  it('describeImage: 이미지를 base64 로 보낸다', async () => {
    const c = new OllamaClient(base)
    chatScript = [{ message: { role: 'assistant', content: '터미널이 열려 있어요.' }, done: true }]
    seen.length = 0
    expect(await describeImage(c, 'gemma3:4b', Buffer.from([1, 2, 3]))).toBe('터미널이 열려 있어요.')
    const m = (seen.at(-1)!.body.messages as Array<{ images?: string[] }>)[1]
    expect(m.images).toEqual([Buffer.from([1, 2, 3]).toString('base64')])
  })
})
