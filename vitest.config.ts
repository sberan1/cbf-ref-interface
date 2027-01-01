import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Unit tests of server-side code (no SvelteKit plugin needed); e2e tests run via Playwright.
// Integration tests (*.db.test.ts) need a migrated Postgres in TEST_DATABASE_URL and skip without.
export default defineConfig({
	resolve: {
		alias: {
			// route modules and getDb() import SvelteKit's env module; tests use a stand-in
			'$app/env/private': fileURLToPath(
				new URL('./src/lib/server/testing/app-env-private.ts', import.meta.url)
			)
		}
	},
	test: {
		include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
		environment: 'node'
	}
});
