/**
 * Helpers of the integration tests (*.db.test.ts): a migrated database in TEST_DATABASE_URL,
 * fake cookies and request events, and captured log lines.
 */
import { isRedirect } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { vi } from 'vitest';
import { getDb } from '../db/index';
import type { Db } from '../db/client';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

export async function migratedDb(): Promise<Db> {
	const db = getDb();
	await migrate(db, { migrationsFolder: 'drizzle' });
	return db;
}

/** Empties the app's tables (users cascade to sessions, places, trips, own games). */
export async function resetApp(db: Db) {
	await db.execute(
		sql`truncate app.user, cbf.game_official, cbf.game, cbf.official restart identity cascade`
	);
}

/** Ends getDb()'s pool so that the test worker can exit. */
export function closeDb() {
	process.emit('sveltekit:shutdown' as never);
}

export interface FakeCookies {
	jar: Map<string, string>;
	get(name: string): string | undefined;
	set(name: string, value: string): void;
	delete(name: string): void;
	getAll(): { name: string; value: string }[];
	serialize(): string;
}

export function fakeCookies(initial: Record<string, string> = {}): FakeCookies {
	const jar = new Map(Object.entries(initial));
	return {
		jar,
		get: (name) => jar.get(name),
		set: (name, value) => void jar.set(name, value),
		delete: (name) => void jar.delete(name),
		getAll: () => [...jar].map(([name, value]) => ({ name, value })),
		serialize: () => ''
	};
}

export function form(fields: Record<string, string | number>): Request {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, String(v));
	return new Request('https://ref.example.test/form', { method: 'POST', body });
}

/** JSON lines the code under test wrote to stdout and stderr while `fn` ran. */
export async function logsOf(fn: () => unknown): Promise<Record<string, unknown>[]> {
	const out = vi.spyOn(console, 'log').mockImplementation(() => {});
	const err = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		await fn();
		return [...out.mock.calls, ...err.mock.calls].map((c) => JSON.parse(String(c[0])));
	} finally {
		// restoring also forgets the calls, so read them first
		out.mockRestore();
		err.mockRestore();
	}
}

/** Runs a handler that must redirect; returns the target. */
export async function redirectOf(fn: () => unknown): Promise<string> {
	try {
		await fn();
	} catch (e) {
		if (isRedirect(e)) return e.location;
		throw e;
	}
	throw new Error('expected a redirect');
}
