import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Pack and install the actual consumer artifact. Keep those exact bytes for publishing.
const root = process.cwd()
const temporary = mkdtempSync(join(tmpdir(), 'package-consumer-'))
const artifacts = resolve('.artifacts')
mkdirSync(artifacts, { recursive: true })
rmSync(join(artifacts, 'package.tgz'), { force: true })
rmSync(join(artifacts, 'package.json'), { force: true })

try {
	const [packed] = JSON.parse(execFileSync('npm', [
		'pack', '--json', '--ignore-scripts', '--pack-destination', temporary
	], { cwd: root, encoding: 'utf8' }))
	const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
	const files = new Set(packed.files.map(({ path }) => path))
	assert.ok([...files].some((file) => /^readme\.md$/i.test(file)), 'Package needs a README')
	assert.ok(files.has('LICENSE'), 'Package needs its declared license')
	// Agents upgrading an app read node_modules/<pkg>/CHANGELOG.md to see what changed.
	assert.ok(files.has('CHANGELOG.md'), 'Package needs its changelog')
	for (const file of files) {
		assert.ok(!/\.(test|testing)\.[cm]?[jt]s$|\.tsbuildinfo$|\.tgz$/.test(file), `Unwanted package file: ${file}`)
		assert.ok(!file.startsWith('src/') && !file.startsWith('docs/') && !file.startsWith('.github/'), `Unwanted package file: ${file}`)
	}
	const targets = (value) => typeof value === 'string' ? [value] : Object.values(value).flatMap(targets)
	for (const file of targets(pkg.exports)) {
		if (file.startsWith('./')) assert.ok(files.has(file.slice(2)), `Missing export: ${file}`)
	}
	writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
	execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packed.filename)], {
		cwd: temporary, stdio: 'pipe', timeout: 120_000
	})
	execFileSync(process.execPath, ['--input-type=module', '-e', `
		const { createDecisionApi } = await import(${JSON.stringify(pkg.name)})
		const decide = createDecisionApi({ keys: { openai: 'key' }, defaultModel: 'gpt-6-luna' })
		if (JSON.stringify(await decide({ state: '', questions: {} })) !== '{}') process.exit(1)
		const { fakeDecide } = await import(${JSON.stringify(pkg.name + '/testing')})
		const { report, runCases } = await import(${JSON.stringify(pkg.name + '/eval')})
		const fake = fakeDecide(() => ({ refund: 0.9 }))
		const cases = [{ name: 'one', state: '', questions: { refund: { type: 'noul', instructions: 'Refund?' } }, expected: { refund: true } }]
		if (!report(await runCases({ decide: fake, cases })).ok) process.exit(1)
		const { createExtractApi } = await import(${JSON.stringify(pkg.name + '/extract')})
		const extract = createExtractApi({ keys: { cloudflare: { apiToken: 'token', accountId: 'account' } } })
		if (JSON.stringify(await extract({ state: '', fields: {} })) !== '{}') process.exit(1)
	`], { cwd: temporary, stdio: 'inherit', timeout: 30_000 })

	// The types are the product: a strict Node consumer must resolve them and
	// keep rejecting a model whose provider key is missing.
	writeFileSync(join(temporary, 'consumer.ts'), `
		import { createDecisionApi } from ${JSON.stringify(pkg.name)}
		const decide = createDecisionApi({ keys: { openai: 'key' }, defaultModel: 'gpt-6-luna' })
		const answers = await decide({ state: '', questions: { refund: { type: 'noul', instructions: 'Refund?' } } })
		const refund: number | undefined = answers?.refund.noul
		const outcome = await decide.result({ state: '', questions: {} })
		if (outcome.ok) outcome.usage?.attempts
		import { fakeDecide } from ${JSON.stringify(pkg.name + '/testing')}
		import { runCases } from ${JSON.stringify(pkg.name + '/eval')}
		const fake = fakeDecide<typeof decide>(() => null)
		await runCases({ decide: fake, cases: [] })
		import { createExtractApi } from ${JSON.stringify(pkg.name + '/extract')}
		const extract = createExtractApi({ keys: { cloudflare: { apiToken: 'token', accountId: 'account' } } })
		const fields = await extract({ state: '', fields: { total: { type: 'number' }, kind: { type: 'enum', enum: ['a', 'b'] } } })
		const total: number | null | undefined = fields?.total.value
		const kind: 'a' | 'b' | null | undefined = fields?.kind.value
		// @ts-expect-error jev needs a TypeSafe key
		createDecisionApi({ keys: { openai: 'key' }, defaultModel: 'jev' })
	`)
	execFileSync(process.execPath, [
		join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--target', 'esnext',
		'--lib', 'esnext,dom', '--module', 'nodenext', '--moduleResolution', 'nodenext', 'consumer.ts'
	], { cwd: temporary, stdio: 'inherit', timeout: 60_000 })

	copyFileSync(join(temporary, packed.filename), join(artifacts, 'package.tgz'))
	writeFileSync(join(artifacts, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version }) + '\n')
	console.log(`Verified ${pkg.name}@${pkg.version}: ${files.size} files, runtime import and consumer types`)
} finally {
	rmSync(temporary, { recursive: true, force: true })
}
