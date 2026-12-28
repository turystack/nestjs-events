import path from 'node:path'

import { defineConfig } from 'vitest/config'

/**
 * End-to-end tests: no mocks, a real DynamoDB Local (`TEST_DYNAMODB_ENDPOINT`,
 * default `http://localhost:8100`, the port `@turystack/nestjs-database`
 * uses) and a real PostgreSQL (`TEST_DATABASE_URL`, default port 5443). Kept in its own config so the unit run neither needs it nor pays for it.
 */
export default defineConfig({
	cacheDir: path.resolve(__dirname, 'node_modules/.vite'),
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src'),
		},
		// Linked from the workspace, nestjs-database brings a Nest of its own;
		// two copies of Nest do not share their tokens.
		dedupe: [
			'@nestjs/common',
			'@nestjs/core',
			'drizzle-orm',
		],
	},
	test: {
		fileParallelism: false,
		include: ['**/*.e2e.test.ts'],
		root: './src',
		server: {
			deps: {
				inline: [
					/nestjs-database/,
				],
			},
		},
		setupFiles: ['../vitest.setup.ts'],
		testTimeout: 30_000,
	},
})
