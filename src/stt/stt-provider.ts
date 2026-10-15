/**
 * Shared contract for the speech-to-text providers behind
 * `POST /chat/transcribe`. Each provider turns the raw audio `File` into
 * the mobile's `{ text, language?, duration? }` shape, or throws an
 * `SttProviderError` so the controller can fall back to the next one.
 */

export type TranscribeResult = {
  text: string
  language?: string
  duration?: number
}

export type SttProviderName = 'elevenlabs' | 'deepgram'

export interface SttProvider {
  readonly name: SttProviderName
  transcribe(audio: File): Promise<TranscribeResult>
}

export type SttFailureKind =
  /** Transport failure or our own timeout — no HTTP response. */
  | 'unreachable'
  /** Non-2xx from the provider. */
  | 'http'
  /** 2xx but the body had no transcript. */
  | 'invalid_response'

export class SttProviderError extends Error {
  constructor(
    readonly provider: SttProviderName,
    readonly kind: SttFailureKind,
    /** One-line, secret-free description for logs. */
    readonly logDetail: string,
    readonly status?: number,
    /** Raw upstream error body, passed through to the client as before. */
    readonly body?: string,
  ) {
    super(`${provider} ${kind}`)
  }
}

/**
 * `fetch` + timeout + non-2xx handling shared by every provider. Returns
 * the parsed JSON body (or `null` if it was not JSON); never logs the
 * audio or the key.
 */
export async function postToProvider(
  provider: SttProviderName,
  url: URL,
  init: { headers: Record<string, string>; body: BodyInit },
  timeoutMs: number,
  audioBytes: number,
): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: init.headers,
      body: init.body,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new SttProviderError(
      provider,
      'unreachable',
      `unreachable bytes=${audioBytes} err=${describeFetchError(err)}`,
    )
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    const code = upstreamErrorCode(body)
    throw new SttProviderError(
      provider,
      'http',
      `upstream failed status=${res.status}${code ? ` code=${code}` : ''} bytes=${audioBytes}`,
      res.status,
      body,
    )
  }

  return res.json().catch(() => null)
}

/**
 * Pull the machine-readable error code out of an upstream error body so
 * the log says *why* (e.g. ElevenLabs `insufficient_credits`, Deepgram
 * `INVALID_AUTH`) without echoing the free-text message.
 *
 *   ElevenLabs: { detail: { code, status } }  → `code/status`
 *   Deepgram:   { err_code }
 */
function upstreamErrorCode(body: string): string | undefined {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!json || typeof json !== 'object') return undefined
  const { detail, err_code } = json as {
    detail?: { code?: unknown; status?: unknown }
    err_code?: unknown
  }
  // ElevenLabs' legacy `status` is often the more specific one
  // (code=unauthorized, status=missing_permissions), so keep both.
  const codes = [detail?.code, detail?.status, err_code].filter(
    (c): c is string => typeof c === 'string' && /^[\w.-]{1,64}$/.test(c),
  )
  return codes.length > 0 ? [...new Set(codes)].join('/') : undefined
}

/**
 * undici wraps every transport failure as `TypeError: fetch failed` and
 * hides the useful part (ETIMEDOUT, ENOTFOUND, cert errors, …) in
 * `cause` — often an AggregateError with one entry per address tried.
 * Flatten that into one loggable string. Timeouts from our own
 * AbortSignal arrive as a DOMException named `TimeoutError`.
 */
export function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = err.cause
  if (!(cause instanceof Error)) return err.name
  const codes =
    cause instanceof AggregateError
      ? cause.errors.map((e) => (e as { code?: string }).code ?? e.name)
      : [(cause as { code?: string }).code ?? cause.name]
  return `${err.name}(${codes.join(',')})`
}
