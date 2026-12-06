// One POST with a deadline and one retry, shared by the decision and
// extraction clients. Each client turns a `TransportError` into its own error.

/** Retried once: the providers' own guidance for these is to back off and retry. */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504, 529])
const RETRY_DELAY_MS = 250
/**
 * A provider asking for a longer pause (`Retry-After`) will not be ready within
 * this call's budget: failing now beats paying for a doomed retry.
 */
const MAX_RETRY_DELAY_MS = 2_000

export type TransportErrorKind =
	| 'request-too-large'
	| 'timeout'
	| 'aborted'
	| 'unauthorized'
	| 'out-of-credits'
	| 'rate-limited'
	| 'request-failed'

export class TransportError extends Error {
	constructor(
		readonly kind: TransportErrorKind,
		message: string,
		readonly status: number | undefined,
		readonly attempts: number
	) {
		super(message)
		this.name = 'TransportError'
	}
}

const KIND_BY_STATUS: Partial<Record<number, TransportErrorKind>> = {
	401: 'unauthorized',
	402: 'out-of-credits',
	403: 'unauthorized',
	429: 'rate-limited'
}

/** One POST: where it goes, and the headers and body it carries. */
export type PostRequest = {
	url: string
	headers: Record<string, string>
	body: string
}

/**
 * The body of the first OK response and how many requests it took. One
 * deadline (`timeoutMs`) bounds every attempt, the pause between them and the
 * body read. A retryable status, a transport error or an abandoned attempt
 * (`attemptTimeoutMs`) is retried once, when the deadline leaves time for it.
 * Every failure is a `TransportError`.
 */
export async function postWithRetry(input: {
	send: (
		request: { url: string; init: RequestInit },
		attempt: number,
		signal: AbortSignal
	) => Promise<Response>
	request: PostRequest
	/** Names the model in failure messages. */
	label: string
	signal: AbortSignal | undefined
	timeoutMs: number
	attemptTimeoutMs: number | undefined
}): Promise<{ text: string; attempts: number }> {
	const endsAt = Date.now() + input.timeoutMs
	let attempts = 0
	const failure = (
		kind: TransportErrorKind,
		message: string,
		status?: number
	) => new TransportError(kind, message, status, attempts)
	const timedOut = () =>
		failure('timeout', `No answer within ${input.timeoutMs} ms`)

	for (let attempt = 0; ; attempt++) {
		if (input.signal?.aborted) throw failure('aborted', 'Aborted by the caller')
		const remainingMs = endsAt - Date.now()
		if (remainingMs <= 0) throw timedOut()
		const canRetry = attempt === 0

		const attemptMs = Math.min(
			input.attemptTimeoutMs ?? remainingMs,
			remainingMs
		)
		const timeout = AbortSignal.timeout(attemptMs)
		const { signal, release } = linkSignals(timeout, input.signal)
		attempts += 1
		let delayMs = RETRY_DELAY_MS
		try {
			const response = await input.send(
				{
					url: input.request.url,
					init: {
						method: 'POST',
						headers: input.request.headers,
						body: input.request.body,
						// React Native's fetch types declare an AbortSignal of their own.
						signal: signal as unknown as NonNullable<RequestInit['signal']>
					}
				},
				attempt,
				signal
			)
			if (response.ok) return { text: await response.text(), attempts }

			delayMs = retryDelayMs(response)
			if (
				!canRetry ||
				!RETRYABLE_STATUSES.has(response.status) ||
				delayMs > MAX_RETRY_DELAY_MS ||
				delayMs >= endsAt - Date.now()
			) {
				const body = (await response.text()).slice(0, 200)
				throw failure(
					kindOf(response.status, body),
					`${input.label} ${response.status}: ${body}`,
					response.status
				)
			}
			// An unread body holds its connection until garbage collection.
			await response.body?.cancel().catch(() => {})
		} catch (error) {
			if (error instanceof TransportError) throw error
			if (input.signal?.aborted) throw failure('aborted', messageOf(error))
			if (timeout.aborted) {
				// The deadline itself, or the last attempt: nothing left to try.
				if (attemptMs >= remainingMs || !canRetry) throw timedOut()
				continue
			}
			if (!canRetry || RETRY_DELAY_MS >= endsAt - Date.now()) {
				throw failure('request-failed', messageOf(error))
			}
		} finally {
			release()
		}
		await pause(delayMs, input.signal).catch(() => {
			throw failure('aborted', 'Aborted by the caller')
		})
	}
}

/** The kind a refused response maps to; anything unlisted is `request-failed`. */
function kindOf(status: number, body: string): TransportErrorKind {
	if (status === 413 || (status === 400 && /max_tokens_exceeded/.test(body))) {
		return 'request-too-large'
	}
	// Gemini answers a bad key with 400 rather than 401.
	if (status === 400 && /API key not valid|API_KEY_INVALID/.test(body)) {
		return 'unauthorized'
	}
	return KIND_BY_STATUS[status] ?? 'request-failed'
}

/** Waits `ms`, or rejects as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined) {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason)
		const timer = setTimeout(done, ms)
		signal?.addEventListener('abort', done, { once: true })
		function done() {
			clearTimeout(timer)
			signal?.removeEventListener('abort', done)
			if (signal?.aborted) reject(signal.reason)
			else resolve()
		}
	})
}

/** The pause a response asks for, in seconds or as a date; our own without one. */
function retryDelayMs(response: Response) {
	const header = response.headers.get('retry-after')?.trim()
	if (!header) return RETRY_DELAY_MS
	const seconds = Number(header)
	const ms = Number.isFinite(seconds)
		? seconds * 1000
		: Date.parse(header) - Date.now()
	return Number.isNaN(ms) ? RETRY_DELAY_MS : Math.max(0, ms)
}

export function messageOf(error: unknown) {
	return error instanceof Error ? error.message : String(error)
}

/**
 * Runs a usage hook without letting it fail the call: a throw and a rejection
 * both reach `onFailure`.
 */
export function runHook(
	hook: () => unknown,
	onFailure: (error: unknown) => void
) {
	Promise.resolve().then(hook).catch(onFailure)
}

/**
 * The timeout plus the caller's signal, whichever fires first. Combined by hand
 * rather than with `AbortSignal.any`, which older DOM libs (React Native's
 * among them) do not declare. `release` unhooks the caller's signal, which may
 * outlive every call made with it.
 */
function linkSignals(timeout: AbortSignal, signal: AbortSignal | undefined) {
	if (!signal) return { signal: timeout, release: () => {} }

	const controller = new AbortController()
	const abort = () => controller.abort()
	if (timeout.aborted || signal.aborted) abort()
	timeout.addEventListener('abort', abort, { once: true })
	signal.addEventListener('abort', abort, { once: true })
	return {
		signal: controller.signal,
		release: () => {
			timeout.removeEventListener('abort', abort)
			signal.removeEventListener('abort', abort)
		}
	}
}
