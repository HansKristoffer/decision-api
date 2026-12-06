// Typed extraction: values read out of text, images and PDFs (spans, numbers,
// dates, estimates) rather than probabilities over a fixed set of answers.
// Served by Cloudflare's Clairic Flash on Workers AI:
// https://developers.cloudflare.com/workers-ai/models/clairic-flash/
// Field specs and answers are Clairic's own, as its input and output schemas
// write them, so its docs apply unchanged.

import { z } from 'zod'
import type { DecisionImage, DecisionPdf } from './media.ts'
import type { DecisionProviderKeys } from './models.ts'
import {
	messageOf,
	postWithRetry,
	runHook,
	TransportError,
	type TransportErrorKind
} from './transport.ts'

export { image, pdf } from './media.ts'

/**
 * Every extraction model. `inputUsdPerMTok` is Cloudflare's list price
 * (2026-12); output is free. Clairic bills per pass: each `text` field takes
 * a pass of its own, the other fields share one, and every pass bills the
 * whole state and every image again, so `usage.inputTokens` already counts
 * them all. `maxImages` and `maxDocuments` are its documented limits.
 */
export const EXTRACT_MODELS = {
	'clairic-flash': {
		provider: 'cloudflare',
		inputUsdPerMTok: 0.1,
		maxImages: 4,
		maxDocuments: 4
	}
} as const

export type ExtractModel = keyof typeof EXTRACT_MODELS

/** Clairic's default; a call holding images, PDFs or many text fields can take longer. */
const DEFAULT_TIMEOUT_MS = 10_000

// ───────────────────────────────── Fields ──────────────────────────────────

type FieldBase = {
	/** What the field should contain. */
	instructions?: string
	/**
	 * `false` keeps text, number, boolean, enum and object answers from being
	 * null. An answer that fails its spec is still null (`valid: false`).
	 */
	nullable?: boolean
}

type NumberFormat = {
	unit?: string
	integer?: boolean
	/** 0 to 6; values are rounded half-up. */
	decimals?: number
}

/** A span of the state, or a generated string. */
export type ExtractTextField = FieldBase & {
	type: 'text'
	minLength?: number
	maxLength?: number
	/** A regular expression the answer must match. */
	pattern?: string
	enum?: readonly string[]
	/** Allows answers from prior knowledge that do not appear in the input. */
	knowledge?: boolean
}

export type ExtractNumberField = FieldBase &
	NumberFormat & {
		type: 'number'
		minimum?: number
		maximum?: number
		exclusiveMinimum?: number
		exclusiveMaximum?: number
		enum?: readonly number[]
		knowledge?: boolean
		/** The answer must be printed in the input, normalized from the printed text. */
		source_only?: boolean
	}

/** A number derived from the input, such as a total or a difference. */
export type ExtractComputeField = FieldBase &
	NumberFormat & {
		type: 'compute'
		/** Probability of null above which the value is null (default 0.5). */
		null_threshold?: number
	}

/** `date` answers `YYYY-MM-DD`; `time` and `datetime` answer ISO 8601. */
export type ExtractDateField = FieldBase & {
	type: 'date' | 'time' | 'datetime'
	source_only?: boolean
	null_threshold?: number
}

export type ExtractDurationField = FieldBase &
	Omit<NumberFormat, 'unit'> & {
		type: 'duration'
		/** The unit the answer is in (default seconds). */
		unit?:
			| 'seconds'
			| 'minutes'
			| 'hours'
			| 'days'
			| 'weeks'
			| 'months'
			| 'years'
		null_threshold?: number
	}

export type ExtractBooleanField = FieldBase & { type: 'boolean' }

export type ExtractEnumField<Option extends string = string> = FieldBase & {
	type: 'enum'
	enum: readonly Option[]
}

/** A property of an object field or of an object list item. */
export type ExtractPropertyField =
	| ExtractTextField
	| ExtractNumberField
	| ExtractBooleanField
	| ExtractEnumField

export type ExtractObjectField = FieldBase & {
	type: 'object'
	properties: Record<string, ExtractPropertyField>
}

export type ExtractListField = FieldBase &
	NumberFormat & {
		type: 'list'
		items:
			| 'text'
			| 'number'
			| 'date'
			| { type: 'object'; properties: Record<string, ExtractPropertyField> }
		max_items?: number
		enum?: readonly (string | number)[]
		knowledge?: boolean
		source_only?: boolean
	}

/** A value predicted on a grid: a number, or a date when `min` and `max` are ISO dates. */
export type ExtractEstimateField = FieldBase & {
	type: 'estimate'
	min: number | string
	max: number | string
	/** A positive number (days for date estimates), or `month` / `year`. */
	step?: number | 'month' | 'year'
	scale?: 'linear' | 'log'
	unit?: string
}

/** One estimate per step ahead. */
export type ExtractForecastField = Omit<ExtractEstimateField, 'type'> & {
	type: 'forecast'
	/** 1 to 64 steps. */
	horizon?: number
	interval?:
		| 'step'
		| 'minute'
		| 'hour'
		| 'day'
		| 'week'
		| 'month'
		| 'quarter'
		| 'year'
}

export type ExtractField =
	| ExtractTextField
	| ExtractNumberField
	| ExtractComputeField
	| ExtractDateField
	| ExtractDurationField
	| ExtractBooleanField
	| ExtractEnumField
	| ExtractObjectField
	| ExtractListField
	| ExtractEstimateField
	| ExtractForecastField

// ───────────────────────────────── Answers ─────────────────────────────────

/** `[start, end]` character offsets into the state. */
export type ExtractSpan = [start: number, end: number]

/** Text, number, boolean, enum and object answers, which the model generates. */
export type ExtractGeneratedAnswer<Type extends string, Value> = {
	type: Type
	/** `null` when the input does not determine it, or when `valid` is false. */
	value: Value | null
	/** Probability of `value` (a null value included); 0 when not valid. */
	confidence: number
	/** Whether the output satisfied the field's spec. */
	valid: boolean
	/** Whether generation ended normally. */
	complete: boolean
	p_null?: number
	/** Where the value is in the state; null when it has no unique match. */
	span?: ExtractSpan | null
	/** `source_only` fields: the text as printed in the input. */
	printed_value?: string | null
	/** Why the answer is not valid, such as `not_in_source`. */
	failure_reason?: string
}

/** Date, time, datetime, duration and compute answers. */
export type ExtractTypedAnswer<Type extends string, Value> = {
	type: Type
	/** `null` when the probability of null is over `null_threshold`. */
	value: Value | null
	/** The best non-null candidate, given even when `value` is null. */
	guess?: Value | null
	/** Probability of `guess`. */
	confidence: number
	p_null?: number
	span?: ExtractSpan | null
	printed_value?: string | null
}

export type ExtractListAnswer<Item> = Omit<
	ExtractGeneratedAnswer<'list', Item[]>,
	'span'
> & {
	/** Per item. */
	confidences?: number[]
	spans?: (ExtractSpan | null)[]
	p_nulls?: number[]
}

/** A predicted distribution: its median and 80% interval, plus the tails outside the grid. */
export type ExtractEstimate<Value> = {
	median: Value
	p10: Value
	p90: Value
	mean?: Value
	/** Probability of a value under `min`, and over `max`. */
	p_below?: number
	p_above?: number
	/** 99 percentiles, with `includeQuantiles`. */
	quantiles?: Value[]
}

export type ExtractEstimateAnswer<Value> = ExtractEstimate<Value> & {
	type: 'estimate'
	value: Value | null
}

export type ExtractForecastAnswer<Value> = {
	type: 'forecast'
	value: unknown
	/** One estimate per step, in order. */
	steps: ExtractEstimate<Value>[]
}

type PropertyValue<F> = F extends { type: 'text'; enum: readonly (infer O)[] }
	? O
	: F extends { type: 'text' }
		? string
		: F extends { type: 'number' }
			? number
			: F extends { type: 'boolean' }
				? boolean
				: F extends { type: 'enum'; enum: readonly (infer O)[] }
					? O
					: never

type ObjectValue<P> = { [K in keyof P]: PropertyValue<P[K]> | null }

type ListItem<I> = I extends 'text'
	? string
	: I extends 'number'
		? number
		: I extends 'date'
			? string
			: I extends { properties: infer P }
				? ObjectValue<P>
				: never

type EstimateValue<F> = F extends { min: string } ? string : number

/** The answer a field spec produces, so call sites need no casts. */
export type ExtractAnswerFor<F> = F extends { type: 'text' | 'enum' }
	? ExtractGeneratedAnswer<F['type'], PropertyValue<F>>
	: F extends { type: 'number' | 'boolean' }
		? ExtractGeneratedAnswer<F['type'], PropertyValue<F>>
		: F extends { type: 'object'; properties: infer P }
			? ExtractGeneratedAnswer<'object', ObjectValue<P>>
			: F extends { type: 'list'; items: infer I }
				? ExtractListAnswer<ListItem<I>>
				: F extends { type: 'compute' }
					? ExtractTypedAnswer<'compute', number>
					: F extends { type: 'duration' }
						? ExtractTypedAnswer<'duration', number> & { unit?: string }
						: F extends { type: 'date' | 'time' | 'datetime' }
							? ExtractTypedAnswer<F['type'], string>
							: F extends { type: 'estimate' }
								? ExtractEstimateAnswer<EstimateValue<F>>
								: F extends { type: 'forecast' }
									? ExtractForecastAnswer<EstimateValue<F>>
									: never

export type ExtractAnswers<F extends Record<string, ExtractField>> = {
	[K in keyof F]: ExtractAnswerFor<F[K]>
}

// ───────────────────────────────── Client ──────────────────────────────────

/** What one answered call cost; `costUsd` is priced from `EXTRACT_MODELS`. */
export type ExtractUsage = {
	model: ExtractModel
	provider: 'cloudflare'
	/** Every pass and retry included. */
	inputTokens: number
	outputTokens: number
	/** Sequential decode steps: one per text field, plus one for the rest. */
	passes?: number
	costUsd: number
	/** From the first request to the answer, retries included. */
	latencyMs: number
	/** Requests sent: 2 when the first was retried. */
	attempts: number
}

export type ExtractErrorKind =
	| TransportErrorKind
	/** More images or PDFs than the model takes, or a PDF given as a URL. */
	| 'media-unsupported'
	| 'unreadable-response'
	/** An answer is missing, of another type than its field, or outside its `enum`. */
	| 'answer-mismatch'
	| 'usage-failed'

export class ExtractError extends Error {
	readonly provider: 'cloudflare'
	/** From the start of the call to this failure. Set by the client. */
	latencyMs = 0
	/** Requests sent before this failure: 0 when it failed before sending. */
	attempts = 0

	constructor(
		readonly kind: ExtractErrorKind,
		readonly model: ExtractModel,
		message: string,
		/** The HTTP status, when the provider answered. */
		readonly status?: number
	) {
		super(message)
		this.name = 'ExtractError'
		this.provider = EXTRACT_MODELS[model].provider
	}
}

/** Sends one request. Replace it to route calls through your own budget or proxy. */
export type ExtractFetch = (
	request: { url: string; init: RequestInit },
	info: {
		model: ExtractModel
		provider: 'cloudflare'
		attempt: number
		/** The same signal `init` carries: the call's own, plus its timeout. */
		signal: AbortSignal
	}
) => Promise<Response>

type ExtractCall<F extends Record<string, ExtractField>> = {
	/** The text to read. Text answers are spans of it. May be empty when images or PDFs are sent. */
	state?: string
	fields: F
	/** PNG or JPEG images from `image()`, placed before the state. */
	images?: readonly DecisionImage[]
	/** PDFs from `pdf()`, as bytes or base64: Clairic fetches no URLs. */
	documents?: readonly DecisionPdf[]
	/** An ISO date that anchors dates written without a year. */
	referenceDate?: string
	/** Adds 99 percentiles (`quantiles`) to estimates. */
	includeQuantiles?: boolean
	/** Answers the text spans index into, as `stateText`. */
	returnStateText?: boolean
	signal?: AbortSignal
	/** The whole call, retries and pauses included. */
	timeoutMs?: number
	/** One request; see `attemptTimeoutMs` on `createExtractApi`. */
	attemptTimeoutMs?: number
}

type ExtractApiOptions<Context> = {
	keys: Required<Pick<DecisionProviderKeys, 'cloudflare'>>
	/**
	 * Called after every answered call. Whatever its second parameter is typed
	 * as becomes required on every call, so usage can be attributed.
	 */
	registerUsage?: (usage: ExtractUsage, context: Context) => unknown
	/** Every reason a call answered `null`. */
	onError?: (error: ExtractError, context: Context) => void
	/** The signal of a call that passes none. */
	defaultSignal?: () => AbortSignal | undefined
	fetch?: ExtractFetch
	/** The whole call, retries and pauses included. Defaults to 10 s. */
	timeoutMs?: number
	/**
	 * Abandon a request that has not answered by then and send one more, while
	 * `timeoutMs` leaves time. Off by default; the abandoned request may still
	 * be billed.
	 */
	attemptTimeoutMs?: number
}

/** What `extract.result()` answers: the answers and their usage, or why there are none. */
export type ExtractResult<F extends Record<string, ExtractField>> =
	| {
			ok: true
			answers: ExtractAnswers<F>
			/** True when any generated answer or list is not valid or not complete. */
			truncated: boolean
			/** With `returnStateText`: the text the spans index into. */
			stateText?: string
			/** `null` only for a call with no fields, which sends nothing. */
			usage: ExtractUsage | null
	  }
	| { ok: false; error: ExtractError }

/**
 * Read typed values out of a state. **Answers `null` rather than throwing**,
 * and `onError` says why; `extract.result()` takes the same arguments and
 * answers the usage with the answers, or the error instead of `null`.
 */
export type ExtractApi<Context> = {
	<const F extends Record<string, ExtractField>>(
		input: ExtractCall<F> & Context
	): Promise<ExtractAnswers<F> | null>
	result<const F extends Record<string, ExtractField>>(
		input: ExtractCall<F> & Context
	): Promise<ExtractResult<F>>
}

export function createExtractApi<Context extends object = Record<never, never>>(
	options: ExtractApiOptions<Context>
): ExtractApi<Context> {
	const model: ExtractModel = 'clairic-flash'
	const limits = EXTRACT_MODELS[model]
	const send: ExtractFetch =
		options.fetch ?? ((request) => fetch(request.url, request.init))
	type Result = ExtractResult<Record<string, ExtractField>>

	const result = async (
		input: ExtractCall<Record<string, ExtractField>> & Context
	): Promise<Result> => {
		const calledAt = Date.now()
		const {
			state,
			fields,
			images = [],
			documents = [],
			referenceDate,
			includeQuantiles,
			returnStateText,
			signal,
			timeoutMs,
			attemptTimeoutMs,
			...rest
		} = input
		const context = rest as Context

		const report = (error: ExtractError): Result => {
			error.latencyMs = Date.now() - calledAt
			options.onError?.(error, context)
			return { ok: false, error }
		}
		const fail = (kind: ExtractErrorKind, message: string, attempts = 0) => {
			const error = new ExtractError(kind, model, message)
			error.attempts = attempts
			return report(error)
		}

		if (Object.keys(fields).length === 0) {
			return { ok: true, answers: {}, truncated: false, usage: null }
		}
		if (images.length > limits.maxImages) {
			return fail(
				'media-unsupported',
				`${images.length} images, over ${model}'s ${limits.maxImages}`
			)
		}
		if (documents.length > limits.maxDocuments) {
			return fail(
				'media-unsupported',
				`${documents.length} PDFs, over ${model}'s ${limits.maxDocuments}`
			)
		}
		if (documents.some((item) => item.uri !== undefined)) {
			return fail(
				'media-unsupported',
				`${model} fetches no URLs: pass the PDF's bytes`
			)
		}

		const { cloudflare } = options.keys
		const body = {
			model,
			...(state !== undefined && { state }),
			fields,
			...(images.length > 0 && { images: images.map(toWireFile) }),
			...(documents.length > 0 && { documents: documents.map(toWireFile) }),
			...(referenceDate !== undefined && { reference_date: referenceDate }),
			...((includeQuantiles || returnStateText) && {
				options: {
					...(includeQuantiles && { include_quantiles: true }),
					...(returnStateText && { return_state_text: true })
				}
			})
		}

		const startedAt = Date.now()
		let sent: { text: string; attempts: number }
		try {
			sent = await postWithRetry({
				send: (request, attempt, signal) =>
					send(request, { model, provider: limits.provider, attempt, signal }),
				label: model,
				request: {
					url: `https://api.cloudflare.com/client/v4/accounts/${cloudflare.accountId}/ai/run/@cf/cloudflare/${model}`,
					headers: {
						authorization: `Bearer ${cloudflare.apiToken}`,
						'content-type': 'application/json'
					},
					body: JSON.stringify(body)
				},
				signal: signal ?? options.defaultSignal?.(),
				timeoutMs: timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				attemptTimeoutMs: attemptTimeoutMs ?? options.attemptTimeoutMs
			})
		} catch (error) {
			if (!(error instanceof TransportError)) {
				return fail('request-failed', messageOf(error))
			}
			const failure = new ExtractError(
				error.kind,
				model,
				error.message,
				error.status
			)
			failure.attempts = error.attempts
			return report(failure)
		}

		let json: unknown
		try {
			json = JSON.parse(sent.text)
		} catch (error) {
			return fail('unreadable-response', messageOf(error), sent.attempts)
		}
		const parsed = EnvelopeSchema.safeParse(json)
		if (!parsed.success) {
			return fail(
				'unreadable-response',
				parsed.error.issues[0]?.message ?? 'unknown',
				sent.attempts
			)
		}

		const response = parsed.data.result
		const usage: ExtractUsage = {
			model,
			provider: limits.provider,
			inputTokens: response.usage.input_tokens,
			outputTokens: response.usage.output_tokens,
			...(response.usage.passes !== undefined && {
				passes: response.usage.passes
			}),
			costUsd: (response.usage.input_tokens * limits.inputUsdPerMTok) / 1e6,
			latencyMs: Date.now() - startedAt,
			attempts: sent.attempts
		}
		reportUsage(usage, context)

		for (const [key, field] of Object.entries(fields)) {
			const mismatch = answerMismatch(field, response.answers[key])
			if (mismatch) {
				return fail(
					'answer-mismatch',
					`Answer to "${key}" ${mismatch}`,
					sent.attempts
				)
			}
		}
		// Every requested key and type was checked above.
		return {
			ok: true,
			answers: response.answers as ExtractAnswers<Record<string, ExtractField>>,
			truncated: response.truncated,
			...(response.state_text !== undefined && {
				stateText: response.state_text
			}),
			usage
		}
	}

	const extract = async (input: Parameters<typeof result>[0]) => {
		const outcome = await result(input)
		return outcome.ok ? outcome.answers : null
	}

	// The call signatures above are checked per call; one implementation serves them all.
	return Object.assign(extract, { result }) as unknown as ExtractApi<Context>

	/** A failing hook never fails the call; it reaches `onError` as `usage-failed`. */
	function reportUsage(usage: ExtractUsage, context: Context) {
		const { registerUsage } = options
		if (!registerUsage) return
		if (usage.inputTokens <= 0 && usage.outputTokens <= 0) return
		runHook(
			() => registerUsage(usage, context),
			(error) => {
				const failure = new ExtractError(
					'usage-failed',
					usage.model,
					messageOf(error)
				)
				options.onError?.(failure, context)
			}
		)
	}
}

function toWireFile(item: DecisionImage | DecisionPdf) {
	return { content_type: item.mimeType, base64: item.base64 }
}

/** Why an answer does not fit its field, or undefined when it does. */
function answerMismatch(
	field: ExtractField,
	answer: z.infer<typeof AnswerSchema> | undefined
) {
	if (!answer) return 'is missing'
	if (answer.type !== field.type) {
		return `is a ${answer.type}, not a ${field.type}`
	}
	if (
		field.type === 'enum' &&
		answer.value !== null &&
		!field.enum.includes(answer.value as string)
	) {
		return `is ${JSON.stringify(answer.value)}, not one of its enum`
	}
	return undefined
}

// Answers pass through as Clairic writes them; only what the client relies on
// is checked here.
const AnswerSchema = z.looseObject({ type: z.string(), value: z.unknown() })

// Workers AI wraps every model's output in its own envelope.
const EnvelopeSchema = z.object({
	result: z.object({
		answers: z.record(z.string(), AnswerSchema),
		truncated: z.boolean(),
		state_text: z.string().optional(),
		usage: z.object({
			input_tokens: z.number().int().nonnegative(),
			output_tokens: z.number().int().nonnegative(),
			passes: z.number().int().nonnegative().optional()
		})
	})
})
