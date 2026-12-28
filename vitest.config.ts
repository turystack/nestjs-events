import path from 'node:path'

import { defineConfig } from 'vitest/config'

export default defineConfig({
	// Vitest's root is `src`, and Vite writes its cache to `<root>/node_modules`.
	// Left alone that puts a `node_modules` directory inside the source tree,
	// which is both noise in a diff and a module-resolution root anything under
	// `src` would find first.
	cacheDir: path.resolve(__dirname, 'node_modules/.vite'),
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src'),
		},
	},
	test: {
		// The e2e suite needs DynamoDB Local and has its own config; the unit
		// run must not pick it up and fail on a machine without the container.
		exclude: ['**/*.e2e.test.ts'],
		coverage: {
			exclude: [
				'**/*.test.ts',
				'**/index.ts',
				// 3-line process entry (argv/cwd/exitCode → runCli); runCli is covered
				'**/infra.bin.ts',
			],
			include: ['**/*.ts'],
			reportsDirectory: '../coverage',
			thresholds: {
				branches: 85,
				functions: 85,
				lines: 85,
				perFile: true,
				statements: 85,
			},
		},
		include: ['**/*.test.ts'],
		root: './src',
		setupFiles: ['../vitest.setup.ts'],
	},
})
