import {
  BadRequestException,
  Controller,
  HttpException,
  Logger,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ApiKeyGuard } from './guards/api-key.guard'
import { DeepgramProvider } from './stt/deepgram.provider'
import { ElevenLabsProvider } from './stt/elevenlabs.provider'
import {
  SttProviderError,
  type SttProvider,
  type SttProviderName,
  type TranscribeResult,
} from './stt/stt-provider'

/**
 * Voice → text for the mobile agent input.
 *
 * Mobile posts `multipart/form-data` with a single `file` field (the
 * m4a / mp4 voice memo) and gets back `{ text, language?, duration? }`.
 * That wire contract is provider-independent, so STT vendors can be
 * swapped or chained server-side without a mobile release.
 *
 * Providers are tried in order — ElevenLabs Scribe v2 first, Deepgram
 * Nova-3 as the fallback — skipping any whose key is unset. Any failure
 * (unreachable, timeout, non-2xx, empty body) moves on to the next one;
 * only when every configured provider fails does the client see an error.
 * The audio is never inspected or logged.
 */

/**
 * After an account-level rejection (bad key, out of credits, plan lacks
 * the model) every request would fail the same way until a human tops
 * up or rotates the key. Skip that provider for a while instead of
 * re-uploading each memo to it first.
 */
const ACCOUNT_FAILURE_STATUSES = new Set([401, 402, 403])
export const PROVIDER_COOLDOWN_MS = 5 * 60_000

type RawMultipartRequest = {
  headers: Record<string, string | string[] | undefined>
  body?: unknown
}

@UseGuards(ApiKeyGuard)
@Controller('chat')
export class TranscribeController {
  private readonly logger = new Logger(TranscribeController.name)
  /** provider → epoch ms until which it is skipped. */
  private readonly cooldownUntil = new Map<SttProviderName, number>()

  constructor(private readonly config: ConfigService) {}

  @Post('transcribe')
  async transcribe(@Req() req: RawMultipartRequest): Promise<TranscribeResult> {
    const providers = this.configuredProviders()
    if (providers.length === 0) {
      throw new HttpException(
        {
          code: 'stt_not_configured',
          message:
            'Neither ELEVENLABS_API_KEY nor DEEPGRAM_API_KEY is set on the server.',
        },
        500,
      )
    }

    const rawContentType = req.headers['content-type']
    const contentType = Array.isArray(rawContentType)
      ? rawContentType[0]
      : rawContentType
    if (!contentType || !contentType.startsWith('multipart/form-data')) {
      throw new BadRequestException({
        code: 'invalid_content_type',
        message: 'Expected multipart/form-data with a file field.',
      })
    }

    // The raw multipart body is buffered by the per-route content-type
    // parser registered in `main.ts`.
    const body = req.body
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new BadRequestException({
        code: 'empty_body',
        message: 'Request body is empty.',
      })
    }

    const audio = await extractAudioPart(body, contentType)

    // If every provider is cooling down, try them anyway: a stale
    // cooldown is cheaper than a guaranteed failure.
    const now = Date.now()
    const ready = providers.filter(
      (p) => (this.cooldownUntil.get(p.name) ?? 0) <= now,
    )
    const attempts = ready.length > 0 ? ready : providers

    let lastError: SttProviderError | undefined
    for (const [i, provider] of attempts.entries()) {
      try {
        const result = await provider.transcribe(audio)
        this.cooldownUntil.delete(provider.name)
        if (i > 0) {
          this.logger.log(`stt served by fallback provider=${provider.name}`)
        }
        return result
      } catch (err) {
        if (!(err instanceof SttProviderError)) throw err
        lastError = err
        const next = attempts[i + 1]
        // Never log the audio or the key — only shape/outcome (Guard F).
        this.logger.warn(
          `${err.provider} ${err.logDetail}${next ? ` → falling back to ${next.name}` : ''}`,
        )
        if (
          err.status !== undefined &&
          ACCOUNT_FAILURE_STATUSES.has(err.status)
        ) {
          this.cooldownUntil.set(
            err.provider,
            Date.now() + PROVIDER_COOLDOWN_MS,
          )
        }
      }
    }

    throw toHttpException(lastError!)
  }

  private configuredProviders(): SttProvider[] {
    const providers: SttProvider[] = []
    const elevenLabsKey = this.config.get<string>('ELEVENLABS_API_KEY')
    if (elevenLabsKey) {
      providers.push(
        new ElevenLabsProvider(
          elevenLabsKey,
          this.config.get<string>('ELEVENLABS_LANGUAGE') || undefined,
        ),
      )
    }
    const deepgramKey = this.config.get<string>('DEEPGRAM_API_KEY')
    if (deepgramKey) {
      providers.push(
        new DeepgramProvider(
          deepgramKey,
          this.config.get<string>('DEEPGRAM_LANGUAGE') || undefined,
        ),
      )
    }
    return providers
  }
}

/** Same client-facing error shapes as the single-provider controller. */
function toHttpException(err: SttProviderError): HttpException {
  switch (err.kind) {
    case 'unreachable':
      return new HttpException(
        {
          code: 'stt_upstream_error',
          message: 'Speech-to-text provider unreachable.',
        },
        502,
      )
    case 'http':
      return new HttpException(
        { code: 'stt_upstream_error', status: err.status, detail: err.body },
        err.status === 429 ? 429 : 502,
      )
    case 'invalid_response':
      return new HttpException(
        {
          code: 'stt_invalid_response',
          message: 'Upstream returned no transcript.',
        },
        502,
      )
  }
}

/**
 * Pull the `file` part out of the buffered multipart body using the
 * runtime's own parser (undici) — no extra dependency, and the bytes
 * come back untouched.
 */
async function extractAudioPart(
  body: Buffer,
  contentType: string,
): Promise<File> {
  let form: FormData
  try {
    // Buffer is a valid undici body at runtime; the cast only papers over
    // @types/node's `ArrayBufferLike` vs `BodyInit` mismatch.
    form = await new Response(body as unknown as BodyInit, {
      headers: { 'content-type': contentType },
    }).formData()
  } catch {
    throw new BadRequestException({
      code: 'invalid_multipart',
      message: 'Could not parse multipart body.',
    })
  }

  const file = form.get('file')
  if (!(file instanceof File) || file.size === 0) {
    throw new BadRequestException({
      code: 'missing_file',
      message: 'Expected a non-empty `file` field.',
    })
  }
  return file
}
