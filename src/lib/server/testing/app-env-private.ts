/**
 * Test stand-in for SvelteKit's `$app/env/private` (vitest runs without the SvelteKit plugin, see
 * vitest.config.ts). Route modules and getDb() read it; the integration tests connect to
 * TEST_DATABASE_URL only, never to a DATABASE_URL meant for development.
 */
export const DATABASE_URL: string | undefined = process.env.TEST_DATABASE_URL;
// dummies: the sign-in handlers get past their config check, no test talks to Google
export const GOOGLE_CLIENT_ID: string | undefined = 'test-client-id';
export const GOOGLE_CLIENT_SECRET: string | undefined = 'test-client-secret';
export const ADMIN_EMAILS: string | undefined = 'admin@example.test';
export const MAPY_API_KEY: string | undefined = undefined;
