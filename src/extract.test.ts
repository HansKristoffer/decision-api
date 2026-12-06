import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import {
	createExtractApi,
	type ExtractError,
	type ExtractUsage,
	image,
	pdf
} from './extract.ts'

const KEYS = {
	cloudflare: { apiToken: 'cloudflare-token', accountId: 'account-1' }
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
const PDF = new TextEncoder().encode('%PDF-1.7\n')

const INVOICE =
	'Invoice INV-2291, issued 2026-09-02, net 30. 4 pallets at $250, shipping $80.'

function respond(result: unknown, status = 200) {
	const calls: {
		url: string
		body: Record<string, unknown>
		headers: Headers
	}[] = []
	spyOn(globalThis, 'fetch').mockImplementation((async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1]
	) => {
		calls.push({
			url: String(input),
			body: JSON.parse(String(init?.body)),
			headers: new Headers(init?.headers)
		})
		return status === 200
			? Response.json({ result, success: true, errors: [], messages: [] })
			: new Response('{"errors":[{"message":"no"}]}', { status })
	}) as typeof fetch)
	return calls
}

const generated = (type: string, value: unknown) => ({
	type,
	value,
	confidence: 0.97,
	valid: true,
	complete: true
})

const USAGE = { input_tokens: 2_000, output_tokens: 12, passes: 2 }

afterEach(() => {
	spyOn(globalThis, 'fetch').mockRestore()
})

test('sends the fields as Clairic writes them and types each answer from its field', async () => {
	const calls = respond({
		model: 'clairic-flash',
		answers: {
			invoice_number: { ...generated('text', 'INV-2291'), span: [8, 16] },
			due_date: {
				type: 'date',
				value: '2026-10-02',
				guess: '2026-10-02',
				confidence: 0.9
			},
			total: generated('number', 1080),
			currency: generated('enum', 'usd'),
			lines: generated('list', [{ item: 'pallet', qty: 4 }]),
			days_to_pay: {
				type: 'estimate',
				value: 31,
				median: 31,
				p10: 22,
				p90: 45
			}
		},
		truncated: false,
		usage: USAGE
	})
	const extract = createExtractApi({ keys: KEYS })

	const answers = await extract({
		state: INVOICE,
		fields: {
			invoice_number: { type: 'text', instructions: 'The invoice number' },
			due_date: { type: 'date' },
			total: { type: 'number', decimals: 2, unit: 'USD' },
			currency: { type: 'enum', enum: ['usd', 'eur'] },
			lines: {
				type: 'list',
				items: {
					type: 'object',
					properties: { item: { type: 'text' }, qty: { type: 'number' } }
				}
			},
			days_to_pay: { type: 'estimate', min: 0, max: 120, step: 1 }
		},
		referenceDate: '2026-12-06',
		includeQuantiles: true
	})

	const [call] = calls
	expect(call?.url).toBe(
		'https://api.cloudflare.com/client/v4/accounts/account-1/ai/run/@cf/cloudflare/clairic-flash'
	)
	expect(call?.headers.get('authorization')).toBe('Bearer cloudflare-token')
	expect(call?.body).toMatchObject({
		model: 'clairic-flash',
		state: INVOICE,
		reference_date: '2026-12-06',
		options: { include_quantiles: true },
		fields: { total: { type: 'number', decimals: 2, unit: 'USD' } }
	})
	expect(call?.body).not.toHaveProperty('images')

	const number: string | null | undefined = answers?.invoice_number.value
	const due: string | null | undefined = answers?.due_date.value
	const total: number | null | undefined = answers?.total.value
	const currency: 'usd' | 'eur' | null | undefined = answers?.currency.value
	const qty: number | null | undefined = answers?.lines.value?.[0]?.qty
	const median: number | undefined = answers?.days_to_pay.median
	expect([number, due, total, currency, qty, median]).toEqual([
		'INV-2291',
		'2026-10-02',
		1080,
		'usd',
		4,
		31
	])
	expect(answers?.invoice_number.span).toEqual([8, 16])
})

test('sends images and PDFs as base64 files', async () => {
	const calls = respond({
		answers: { total: generated('number', 12) },
		truncated: false,
		usage: USAGE
	})
	const extract = createExtractApi({ keys: KEYS })

	await extract({
		images: [image(PNG)],
		documents: [pdf(PDF)],
		fields: { total: { type: 'number' } }
	})

	expect(calls[0]?.body.images).toEqual([
		{ content_type: 'image/png', base64: btoa(String.fromCharCode(...PNG)) }
	])
	expect(calls[0]?.body.documents).toEqual([
		{
			content_type: 'application/pdf',
			base64: btoa(String.fromCharCode(...PDF))
		}
	])
	expect(calls[0]?.body).not.toHaveProperty('state')
})

test('a call with no fields answers {} without a request', async () => {
	const calls = respond({})
	const extract = createExtractApi({ keys: KEYS })

	expect(await extract({ state: INVOICE, fields: {} })).toEqual({})
	expect(calls).toHaveLength(0)
})

test('refuses media Clairic does not take, before sending', async () => {
	const calls = respond({})
	const onError = mock((_error: ExtractError) => {})
	const extract = createExtractApi({ keys: KEYS, onError })
	const fields = { total: { type: 'number' } } as const

	const photos = Array.from({ length: 5 }, () => image(PNG))
	expect(await extract({ images: photos, fields })).toBeNull()
	const remote = pdf({ uri: 'https://example.com/invoice.pdf' })
	expect(await extract({ documents: [remote], fields })).toBeNull()

	expect(calls).toHaveLength(0)
	expect(onError.mock.calls.map(([error]) => error.message)).toEqual([
		"5 images, over clairic-flash's 4",
		"clairic-flash fetches no URLs: pass the PDF's bytes"
	])
	expect(
		onError.mock.calls.every(([e]) => e.kind === 'media-unsupported')
	).toBe(true)
})

test('an answer that is missing, of another type or outside its enum fails the call', async () => {
	const onError = mock((_error: ExtractError) => {})
	const extract = createExtractApi({ keys: KEYS, onError })
	const fields = {
		total: { type: 'number' },
		currency: { type: 'enum', enum: ['usd', 'eur'] }
	} as const

	for (const answers of [
		{ total: generated('number', 1) },
		{ total: generated('text', '1'), currency: generated('enum', 'usd') },
		{ total: generated('number', 1), currency: generated('enum', 'dkk') }
	]) {
		respond({ answers, truncated: false, usage: USAGE })
		expect(await extract({ state: INVOICE, fields })).toBeNull()
	}

	expect(onError.mock.calls.map(([error]) => error.message)).toEqual([
		'Answer to "currency" is missing',
		'Answer to "total" is a text, not a number',
		'Answer to "currency" is "dkk", not one of its enum'
	])
	expect(onError.mock.calls[0]?.[0].attempts).toBe(1)
})

test('a null answer fits its field', async () => {
	respond({
		answers: {
			po_number: { ...generated('text', null), p_null: 0.98 }
		},
		truncated: false,
		usage: USAGE
	})
	const extract = createExtractApi({ keys: KEYS })

	const answers = await extract({
		state: INVOICE,
		fields: { po_number: { type: 'text' } }
	})

	expect(answers?.po_number.value).toBeNull()
})

test('result() answers usage priced per input token, truncation and the state text', async () => {
	respond({
		answers: { total: generated('number', 1080) },
		truncated: true,
		state_text: INVOICE,
		usage: USAGE
	})
	const registerUsage = mock(
		(_usage: ExtractUsage, _context: { customerId: string }) => {}
	)
	const extract = createExtractApi({ keys: KEYS, registerUsage })

	const outcome = await extract.result({
		state: INVOICE,
		fields: { total: { type: 'number' } },
		returnStateText: true,
		customerId: 'c_1'
	})

	if (!outcome.ok) throw outcome.error
	expect(outcome.truncated).toBe(true)
	expect(outcome.stateText).toBe(INVOICE)
	expect(outcome.usage).toMatchObject({
		model: 'clairic-flash',
		provider: 'cloudflare',
		inputTokens: 2_000,
		outputTokens: 12,
		passes: 2,
		costUsd: 0.0002,
		attempts: 1
	})
	await Promise.resolve()
	expect(registerUsage.mock.calls[0]?.[1]).toEqual({ customerId: 'c_1' })

	// @ts-expect-error the usage context is required once registerUsage types it
	extract({ state: INVOICE, fields: {} })
})

test('a refused request maps to its kind and status', async () => {
	respond({}, 401)
	const extract = createExtractApi({ keys: KEYS })

	const outcome = await extract.result({
		state: INVOICE,
		fields: { total: { type: 'number' } }
	})

	expect(outcome.ok).toBe(false)
	if (outcome.ok) return
	expect(outcome.error).toMatchObject({
		kind: 'unauthorized',
		status: 401,
		model: 'clairic-flash',
		provider: 'cloudflare',
		attempts: 1
	})
})

test('a body without the Workers AI envelope is unreadable', async () => {
	spyOn(globalThis, 'fetch').mockImplementation((async () =>
		Response.json({ answers: {} })) as unknown as typeof fetch)
	const extract = createExtractApi({ keys: KEYS })

	const outcome = await extract.result({
		state: INVOICE,
		fields: { total: { type: 'number' } }
	})

	expect(outcome.ok ? undefined : outcome.error.kind).toBe(
		'unreadable-response'
	)
})

test('fields are type-checked against Clairic’s specs', () => {
	const extract = createExtractApi({ keys: KEYS })
	const state = INVOICE
	// Type checks only: never called.
	const _unchecked = () => {
		// @ts-expect-error an enum field needs its values
		extract({ state, fields: { kind: { type: 'enum' } } })
		// @ts-expect-error a list field needs its item type
		extract({ state, fields: { tags: { type: 'list' } } })
		// @ts-expect-error an estimate needs its range
		extract({ state, fields: { days: { type: 'estimate' } } })
		// @ts-expect-error no such field type
		extract({ state, fields: { x: { type: 'noul' } } })
	}
	expect(_unchecked).toBeFunction()
})
