// 로컬 모델 (Ollama) — 인터넷·로그인 없이 이 컴퓨터에서 돌아가는 두뇌.
//  - 오프라인 대화: 모델 연결이 없을 때 / "오프라인 모드"일 때 로컬 모델이 답한다
//  - 로컬 도구 실행: 안전한 도구(앱 열기·알림·예약·시간)만 로컬 모델이 직접 부른다 (파일 수정·셸·전송은 없음)
//  - 로컬 화면 보기: 화면 사진을 이 컴퓨터 밖으로 보내지 않고 설명한다 (비전 모델)
// Ollama 는 사용자가 따로 설치한다 (https://ollama.com). 연결 주소는 기본 127.0.0.1:11434 (이 컴퓨터 안).

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'
/** 처음 설치를 권할 가벼운 모델 (약 2.7GB) */
export const RECOMMENDED_LOCAL_MODEL = 'qwen3.5:2b'

export interface OllamaModelInfo {
  name: string
  sizeBytes: number
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** base64 이미지 (비전 모델) */
  images?: string[]
  tool_calls?: ToolCall[]
  tool_name?: string
}

export interface ToolCall {
  function: { name: string; arguments: Record<string, unknown> }
}

export interface ToolDef {
  type: 'function'
  function: { name: string; description: string; parameters: { type: 'object'; properties: Record<string, { type: string; description?: string; enum?: string[] }>; required?: string[] } }
}

export interface ChatResult {
  content: string
  toolCalls: ToolCall[]
}

/** 로컬 URL 만 허용 (화면 사진·대화가 밖으로 나가지 않게) */
export function isLocalUrl(u: string): boolean {
  try {
    const h = new URL(u).hostname
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'
  } catch {
    return false
  }
}

export class OllamaClient {
  private caps = new Map<string, string[]>()
  constructor(
    private readonly base: string = DEFAULT_OLLAMA_URL,
    private readonly f: typeof fetch = fetch
  ) {
    // 주소가 원격이면 거부 — 대화·화면이 밖으로 나가면 로컬 모델의 의미가 없다
    if (!isLocalUrl(base)) throw new Error('로컬 모델 주소는 이 컴퓨터(localhost)만 쓸 수 있습니다.')
  }

  private url(p: string): string {
    return this.base.replace(/\/$/, '') + p
  }

  async up(timeoutMs = 1500): Promise<boolean> {
    try {
      const r = await this.f(this.url('/api/version'), { signal: AbortSignal.timeout(timeoutMs) })
      return r.ok
    } catch {
      return false
    }
  }

  async models(): Promise<OllamaModelInfo[]> {
    const r = await this.f(this.url('/api/tags'), { signal: AbortSignal.timeout(5000) })
    if (!r.ok) throw new Error(`Ollama 응답 오류 (${r.status})`)
    const j = (await r.json()) as { models?: Array<{ name: string; size?: number }> }
    return (j.models ?? []).map((m) => ({ name: m.name, sizeBytes: m.size ?? 0 }))
  }

  async capabilities(model: string): Promise<string[]> {
    const c = this.caps.get(model)
    if (c) return c
    const r = await this.f(this.url('/api/show'), { method: 'POST', body: JSON.stringify({ model }), signal: AbortSignal.timeout(8000) })
    if (!r.ok) throw new Error(`모델 정보를 읽지 못했습니다 (${r.status})`)
    const j = (await r.json()) as { capabilities?: string[] }
    const caps = j.capabilities ?? ['completion']
    this.caps.set(model, caps)
    return caps
  }

  /** 대화 한 번 (도구 호출 포함). onDelta 가 있으면 글자가 나오는 대로 넘긴다 */
  async chat(o: { model: string; messages: ChatMessage[]; tools?: ToolDef[]; timeoutMs?: number; signal?: AbortSignal; onDelta?: (t: string) => void; keepAlive?: string; numPredict?: number }): Promise<ChatResult> {
    const signals = [AbortSignal.timeout(o.timeoutMs ?? 120_000)]
    if (o.signal) signals.push(o.signal)
    const stream = !!o.onDelta
    const r = await this.f(this.url('/api/chat'), {
      method: 'POST',
      body: JSON.stringify({ model: o.model, messages: o.messages, tools: o.tools?.length ? o.tools : undefined, stream, think: false, keep_alive: o.keepAlive ?? '10m', options: o.numPredict ? { num_predict: o.numPredict } : undefined }),
      signal: AbortSignal.any(signals)
    })
    if (!r.ok) throw new Error(`로컬 모델 오류 (${r.status}) ${(await r.text()).slice(0, 200)}`)
    if (!stream) {
      const j = (await r.json()) as { message?: { content?: string; tool_calls?: ToolCall[] } }
      return { content: (j.message?.content ?? '').trim(), toolCalls: j.message?.tool_calls ?? [] }
    }
    let content = ''
    const toolCalls: ToolCall[] = []
    const reader = r.body!.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        const j = JSON.parse(line) as { message?: { content?: string; tool_calls?: ToolCall[] }; error?: string }
        if (j.error) throw new Error(j.error)
        const d = j.message?.content ?? ''
        if (d) {
          content += d
          o.onDelta!(d)
        }
        if (j.message?.tool_calls) toolCalls.push(...j.message.tool_calls)
      }
    }
    return { content: content.trim(), toolCalls }
  }

  /** 모델 내려받기 (진행률 콜백). 이미 있으면 바로 끝난다 */
  async pull(model: string, onProgress: (pct: number, status: string) => void, signal?: AbortSignal): Promise<void> {
    const r = await this.f(this.url('/api/pull'), { method: 'POST', body: JSON.stringify({ model, stream: true }), signal })
    if (!r.ok) throw new Error(`내려받기를 시작하지 못했습니다 (${r.status}) ${(await r.text()).slice(0, 200)}`)
    const reader = r.body!.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        const j = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string }
        if (j.error) throw new Error(j.error)
        onProgress(j.status === 'success' ? 100 : j.total && j.completed ? Math.round((j.completed / j.total) * 100) : 0, j.status ?? '')
      }
    }
    this.caps.delete(model)
  }
}

// ── 모델 고르기 ─────────────────────────────────────────────
const EMBED_ONLY = /(embed|bge-|nomic|minilm|rerank)/i
/** 앞쪽일수록 우선 (한국어·작은 크기·도구 지원이 좋은 순) */
const TEXT_PREF = ['qwen3.5', 'qwen3', 'gemma4', 'gemma3', 'llama3.2', 'llama3.1', 'phi4', 'mistral']
const VISION_PREF = ['qwen3-vl', 'qwen2.5vl', 'qwen3.5', 'gemma3', 'gemma4', 'llama3.2-vision', 'llava', 'minicpm-v']

export type ModelNeed = 'text' | 'tools' | 'vision'

/**
 * 설치된 모델 중 쓸 만한 것을 고른다. preferred 가 설치돼 있으면 그것을 먼저.
 * caps: 모델 이름 → 기능 목록 ('completion' | 'vision' | 'tools' | 'thinking' …)
 */
export function pickModel(models: OllamaModelInfo[], caps: Record<string, string[]>, need: ModelNeed, preferred?: string): string | null {
  const ok = models.filter((m) => !EMBED_ONLY.test(m.name) && (caps[m.name] ?? ['completion']).includes(need === 'text' ? 'completion' : need))
  if (preferred && ok.some((m) => m.name === preferred)) return preferred
  const pref = need === 'vision' ? VISION_PREF : TEXT_PREF
  const rank = (n: string): number => {
    const i = pref.findIndex((p) => n.toLowerCase().startsWith(p))
    return i < 0 ? pref.length : i
  }
  // 같은 순위면 작은 모델(빠름) 먼저
  const sorted = [...ok].sort((a, b) => rank(a.name) - rank(b.name) || a.sizeBytes - b.sizeBytes)
  return sorted[0]?.name ?? null
}

export interface LocalStatus {
  up: boolean
  models: string[]
  textModel: string | null
  toolModel: string | null
  visionModel: string | null
}

export async function localStatus(c: OllamaClient, prefer: { model?: string; vision?: string } = {}): Promise<LocalStatus> {
  if (!(await c.up())) return { up: false, models: [], textModel: null, toolModel: null, visionModel: null }
  const models = await c.models()
  const caps: Record<string, string[]> = {}
  for (const m of models) {
    try {
      caps[m.name] = await c.capabilities(m.name)
    } catch {
      caps[m.name] = ['completion']
    }
  }
  return {
    up: true,
    models: models.map((m) => m.name),
    textModel: pickModel(models, caps, 'text', prefer.model),
    toolModel: pickModel(models, caps, 'tools', prefer.model),
    visionModel: pickModel(models, caps, 'vision', prefer.vision)
  }
}

// ── 대화 ───────────────────────────────────────────────────
export function localSystemPrompt(name: string, memory = ''): string {
  return [
    `너는 ${name}, 사용자의 데스크톱 음성 비서다. 지금은 인터넷 없이 이 컴퓨터 안의 작은 모델로 동작 중이다.`,
    '항상 한국어로, 1~3문장으로 짧고 자연스럽게 답한다. 마크다운·목록·코드블록을 쓰지 않는다.',
    '모르는 것을 아는 척하지 않는다. 최신 정보(날씨·뉴스·시세)나 인터넷이 필요한 일은 "지금은 오프라인이라 못 해요"라고 솔직히 말한다.',
    memory ? `사용자에 대해 알고 있는 것:\n${memory}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

export class LocalChat {
  private history: ChatMessage[] = []
  constructor(
    private readonly client: OllamaClient,
    private readonly opts: { model: () => string; name: () => string; memory: () => string }
  ) {}

  reset(): void {
    this.history = []
  }

  async ask(text: string, onDelta?: (t: string) => void): Promise<string> {
    const messages: ChatMessage[] = [{ role: 'system', content: localSystemPrompt(this.opts.name(), this.opts.memory()) }, ...this.history.slice(-12), { role: 'user', content: text }]
    const r = await this.client.chat({ model: this.opts.model(), messages, onDelta, numPredict: 300 })
    const ans = r.content || '잘 모르겠어요.'
    this.history.push({ role: 'user', content: text }, { role: 'assistant', content: ans })
    this.history = this.history.slice(-24)
    return ans
  }
}

// ── 로컬 도구 실행 (안전한 도구만) ───────────────────────────
export interface LocalTool {
  def: ToolDef
  run: (args: Record<string, unknown>) => Promise<string>
}

export const LOCAL_AGENT_MAX_STEPS = 5

/** 로컬 모델이 도구를 골라 실행하고 결과로 답한다. 도구 이름이 목록에 없으면 실행하지 않는다 */
export async function runLocalAgent(
  client: OllamaClient,
  o: {
    model: string
    system: string
    user: string
    /** 앞선 대화 (이어 말하기) */
    history?: ChatMessage[]
    tools: LocalTool[]
    onTool?: (name: string, args: Record<string, unknown>, result: string) => void
    signal?: AbortSignal
    /** true 면 도구를 한 번도 안 부르고 끝내지 못한다 (재촉 → 그래도 안 부르면 못 했다고 솔직히 답). 작은 모델이 "열겠습니다"라고 말만 하는 일을 막는다 */
    requireTool?: boolean
  }
): Promise<string> {
  const messages: ChatMessage[] = [{ role: 'system', content: o.system }, ...(o.history ?? []).slice(-12), { role: 'user', content: o.user }]
  const byName = new Map(o.tools.map((t) => [t.def.function.name, t]))
  const defs = o.tools.map((t) => t.def)
  let used = 0
  let nudged = 0
  let lastResult = ''
  for (let step = 0; step < LOCAL_AGENT_MAX_STEPS; step++) {
    const r = await client.chat({ model: o.model, messages, tools: defs, signal: o.signal, numPredict: 400 })
    if (!r.toolCalls.length) {
      if (o.requireTool && used === 0) {
        // 말로만 "하겠습니다" 하고 도구를 안 불렀다 → 한 번 재촉, 그래도 안 하면 했다고 말하지 않는다
        if (nudged < 2) {
          nudged++
          messages.push({ role: 'assistant', content: r.content }, { role: 'user', content: '말로만 답하지 말고, 도구를 호출해서 실제로 수행해. 도구 호출 없이 한 일을 했다고 말하면 안 돼.' })
          continue
        }
        return '로컬 모델이 이 일을 실제로 수행하지 못했어요. 인터넷이 연결되면 다시 시도해 주세요.'
      }
      return r.content || lastResult || '처리했어요.'
    }
    messages.push({ role: 'assistant', content: r.content, tool_calls: r.toolCalls })
    for (const call of r.toolCalls) {
      const name = call.function.name
      const tool = byName.get(name)
      let result: string
      if (!tool) result = `알 수 없는 도구입니다: ${name}. 쓸 수 있는 도구: ${[...byName.keys()].join(', ')}`
      else {
        try {
          result = await tool.run(call.function.arguments ?? {})
        } catch (e) {
          result = `실패: ${(e as Error).message}`
        }
      }
      used++
      lastResult = result
      o.onTool?.(name, call.function.arguments ?? {}, result)
      messages.push({ role: 'tool', tool_name: name, content: result.slice(0, 4000) })
    }
  }
  return '여기까지 처리했어요. 더 필요하시면 말씀해 주세요.'
}

// ── 로컬 화면 보기 ──────────────────────────────────────────
export const SCREEN_PROMPT = '이 컴퓨터 화면의 스크린샷이다. 사용자가 묻는 것에 한국어로 짧게(3문장 이내) 답하라. 어떤 앱·창이 열려 있고 무엇을 하는 중인지, 눈에 띄는 글자·오류가 있으면 알려 줘라. 보이지 않는 것을 지어내지 마라.'

export async function describeImage(client: OllamaClient, model: string, png: Buffer, question = '지금 화면에 뭐가 보여?'): Promise<string> {
  const r = await client.chat({
    model,
    messages: [
      { role: 'system', content: SCREEN_PROMPT },
      { role: 'user', content: question, images: [png.toString('base64')] }
    ],
    timeoutMs: 180_000,
    numPredict: 400
  })
  return r.content || '화면을 읽지 못했어요.'
}
