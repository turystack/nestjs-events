import { describe, expect, it } from 'vitest'

import { MASKED_VALUE, maskedEnvironmentLines } from '@/infra/infra.local.js'

describe('maskedEnvironmentLines', () => {
	it('lists every key, sorted, with its value masked — never the value nor its length', () => {
		const lines = maskedEnvironmentLines({
			ANTHROPIC_API_KEY: 'sk-ant-zz-not-a-real-key',
			GEMINI_API_KEY: '',
			TRANSLATION_PROVIDER: 'anthropic',
		})

		expect(lines).toEqual([
			`  ANTHROPIC_API_KEY     ${MASKED_VALUE}`,
			'  GEMINI_API_KEY        (empty)',
			`  TRANSLATION_PROVIDER  ${MASKED_VALUE}`,
		])
		const printed = lines.join('\n')
		expect(printed).not.toContain('sk-ant')
		expect(printed).not.toContain('anthropic')
		expect(printed).not.toMatch(/\d/)
	})

	it('prints nothing for an empty environment', () => {
		expect(maskedEnvironmentLines({})).toEqual([])
	})
})
