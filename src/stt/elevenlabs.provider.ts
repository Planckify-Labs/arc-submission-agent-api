import {
  postToProvider,
  SttProviderError,
  type SttProvider,
  type TranscribeResult,
} from './stt-provider'

/**
 * ElevenLabs Scribe v2 batch transcription — the primary provider.
 *
 * Unlike Deepgram this endpoint is multipart: `model_id` plus the audio
 * as a `file` part. Language is auto-detected unless
 * `ELEVENLABS_LANGUAGE` pins it (ISO-639-1 or -3, e.g. `id` / `ind`).
 *
 * Docs:
 *   https://elevenlabs.io/docs/api-reference/speech-to-text/convert
 *   https://elevenlabs.io/docs/developers/resources/errors
 */

const ELEVENLABS_STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text'
const ELEVENLABS_MODEL = 'scribe_v2'
/**
 * Same trick as Deepgram: hide the mobile's non-standard `audio/m4a`
 * mime type and let the provider sniff the container. The filename (and
 * its extension) is kept.
 */
const UPSTREAM_FILE_TYPE = 'application/octet-stream'
/**
 * Shorter than Deepgram's budget: a timeout here is not a user-facing
 * failure, it just hands the memo to Deepgram, so don't make the user
 * wait a full minute before that happens.
 */
const UPSTREAM_TIMEOUT_MS = 30_000

/** The subset of the single-channel `SpeechToTextChunkResponseModel` we read. */
type ElevenLabsSttResponse = {
  text?: string
  language_code?: string
  audio_duration_secs?: number
  transcription_id?: string
}

export class ElevenLabsProvider implements SttProvider {
  readonly name = 'elevenlabs'

  constructor(
    private readonly apiKey: string,
    private readonly language?: string,
  ) {}

  async transcribe(audio: File): Promise<TranscribeResult> {
    const form = new FormData()
    form.set('model_id', ELEVENLABS_MODEL)
    form.set(
      'file',
      new File([audio], audio.name || 'audio', { type: UPSTREAM_FILE_TYPE }),
    )
    // Default is true, which inlines "(laughter)" etc. into the text that
    // becomes the user's chat message.
    form.set('tag_audio_events', 'false')
    if (this.language) form.set('language_code', this.language)

    const json = (await postToProvider(
      this.name,
      new URL(ELEVENLABS_STT_URL),
      // No Content-Type: fetch sets the multipart boundary itself.
      { headers: { 'xi-api-key': this.apiKey }, body: form },
      UPSTREAM_TIMEOUT_MS,
      audio.size,
    )) as ElevenLabsSttResponse | null

    if (typeof json?.text !== 'string') {
      throw new SttProviderError(
        this.name,
        'invalid_response',
        `returned no transcript transcription_id=${json?.transcription_id ?? 'unknown'}`,
      )
    }

    return {
      text: json.text,
      language: json.language_code || undefined,
      duration: json.audio_duration_secs,
    }
  }
}
