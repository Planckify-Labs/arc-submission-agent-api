import {
  postToProvider,
  SttProviderError,
  type SttProvider,
  type TranscribeResult,
} from './stt-provider'

/**
 * Deepgram Nova-3 pre-recorded transcription — the fallback provider.
 *
 * The endpoint takes the raw audio bytes as the request body (not
 * multipart), so the controller's unwrapped `file` part goes up as-is.
 *
 * Docs:
 *   https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded
 *   https://developers.deepgram.com/docs/models-languages-overview#nova-3
 *   https://developers.deepgram.com/docs/multilingual-code-switching
 */

const DEEPGRAM_LISTEN_URL = 'https://api.deepgram.com/v1/listen'
const DEEPGRAM_MODEL = 'nova-3'
/**
 * `multi` enables Nova-3 multilingual code-switching (en, es, fr, de, hi,
 * ru, pt, ja, it, nl). Indonesian is NOT in that set — it is only served
 * as a monolingual Nova-3 language — so `DEEPGRAM_LANGUAGE=id` is the
 * escape hatch if `multi` proves inaccurate for Bahasa voice memos.
 */
const DEFAULT_LANGUAGE = 'multi'
/**
 * Mirrors the official SDK: bytes go up as `application/octet-stream`
 * and Deepgram sniffs the container (m4a/mp4/wav/…), so the mobile's
 * non-standard `audio/m4a` mime type never reaches the provider.
 */
const UPSTREAM_CONTENT_TYPE = 'application/octet-stream'
/** Same default as the official SDK. Deepgram itself 504s at 10 min. */
const UPSTREAM_TIMEOUT_MS = 60_000

/** The subset of the `/v1/listen` response we read. */
type DeepgramListenResponse = {
  metadata?: { request_id?: string; duration?: number }
  results?: {
    channels?: Array<{
      /** Set when `detect_language=true` (single-language mode). */
      detected_language?: string
      alternatives?: Array<{
        transcript?: string
        confidence?: number
        /** Set when `language=multi` — every language heard, dominant first. */
        languages?: string[]
      }>
    }>
  }
}

export class DeepgramProvider implements SttProvider {
  readonly name = 'deepgram'

  constructor(
    private readonly apiKey: string,
    private readonly language: string = DEFAULT_LANGUAGE,
  ) {}

  async transcribe(audio: File): Promise<TranscribeResult> {
    const url = new URL(DEEPGRAM_LISTEN_URL)
    url.searchParams.set('model', DEEPGRAM_MODEL)
    url.searchParams.set('language', this.language)
    url.searchParams.set('smart_format', 'true')

    const json = (await postToProvider(
      this.name,
      url,
      {
        headers: {
          Authorization: `Token ${this.apiKey}`,
          'Content-Type': UPSTREAM_CONTENT_TYPE,
        },
        body: audio,
      },
      UPSTREAM_TIMEOUT_MS,
      audio.size,
    )) as DeepgramListenResponse | null

    const channel = json?.results?.channels?.[0]
    const alternative = channel?.alternatives?.[0]
    if (!channel || typeof alternative?.transcript !== 'string') {
      throw new SttProviderError(
        this.name,
        'invalid_response',
        `returned no transcript request_id=${json?.metadata?.request_id ?? 'unknown'}`,
      )
    }

    return {
      text: alternative.transcript,
      language: channel.detected_language ?? alternative.languages?.[0],
      duration: json?.metadata?.duration,
    }
  }
}
