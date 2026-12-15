import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { LocalOcrWorker, OcrWorkerError, type OcrProviderRequest } from './ocr-worker.ts'

const execute = promisify(execFile)

export interface MacOsVisionOcrOptions {
  binaryPath?: string
}

export function createMacOsVisionOcrProvider(options: MacOsVisionOcrOptions = {}): LocalOcrWorker {
  const binaryPath = options.binaryPath ?? process.env.AGENTOS_VISION_OCR_BIN ?? ''
  const available = async () => process.platform === 'darwin' && binaryPath.length > 0 && existsSync(binaryPath)
  return new LocalOcrWorker({
    available,
    recognize: async (request: OcrProviderRequest) => {
      if (!(await available())) throw new OcrWorkerError('OCR_UNAVAILABLE', 'macOS Vision OCR is unavailable on this host.')
      const directory = await mkdtemp(path.join(os.tmpdir(), 'agentos-vision-'))
      const imagePath = path.join(directory, 'input.png')
      try {
        await writeFile(imagePath, request.image.bytes)
        const executable = process.versions.electron ? binaryPath.replace(/\.asar([\\/])/u, '.asar.unpacked$1') : binaryPath
        const { stdout } = await execute(executable, [imagePath], { timeout: 30000, maxBuffer: 1024 * 1024, signal: request.signal })
        const parsed = JSON.parse(stdout)
        if (!parsed.ok) throw new OcrWorkerError(parsed.code ?? 'OCR_FAILED', 'macOS Vision OCR failed.')
        return { text: String(parsed.text ?? ''), model: 'VNRecognizeTextRequest', version: os.release(), endpoint: 'local:vision' }
      } catch (error) {
        if (error instanceof OcrWorkerError) throw error
        throw new OcrWorkerError('OCR_FAILED', 'macOS Vision OCR failed.', { cause: error })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  })
}
