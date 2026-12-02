// 학습 뒤 비교 단계 재현: 지금 모델이 이미 '내 목소리' 모델일 때 (전에는 같은 이름 링크가 부딪혀 EEXIST 로 실패)
import { expect, it } from 'vitest'
import { mkdtempSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { MODELS, NativeStt } from '../../src/main/stt'

const UD = join(homedir(), 'Library/Application Support/jarvis')
const BIN = join(process.cwd(), 'dist/mac-arm64/JARVIS.app/Contents/Resources/bin/darwin-arm64/whisper-server')

it('지금 모델(personal)과 새 모델(personal)을 각각 다른 폴더에서 띄운다', async () => {
  const cur = join(UD, 'models', MODELS.personal.file)
  const mdCur = mkdtempSync(join(tmpdir(), 'jarvis-eval-'))
  const mdNew = mkdtempSync(join(tmpdir(), 'jarvis-eval-'))
  symlinkSync(cur, join(mdCur, MODELS.personal.file))
  symlinkSync(cur, join(mdNew, MODELS.personal.file))
  for (const md of [mdCur, mdNew]) {
    const s = new NativeStt({ binary: BIN, modelsDir: md, modelKey: () => 'personal', onState: () => undefined })
    expect(await s.start()).toBe(true)
    expect(await s.transcribe(new Float32Array(16000))).toBeTypeOf('string')
    s.stop()
  }
}, 180_000)
