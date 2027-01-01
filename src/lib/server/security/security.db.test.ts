/**
 * Integration tests of the security changes (ADR 0011–0013) against a migrated Postgres:
 * `TEST_DATABASE_URL=postgres://… npx vitest run`. Skipped without it.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
	SESSION_COOKIE,
	SESSION_MAX_AGE_MS,
	createSession,
	deleteExpiredSessions,
	validateSessionToken,
	type SessionUser
} from '../auth/session';
import type { Db } from '../db/client';
import { appOwnGame, appPlace, appSession, appTrip, appUser } from '../db/schema/index';
import { game, gameOfficial, official } from '../db/schema/cbf';
import { runWithRequestContext } from './request-context';
import {
	TEST_DATABASE_URL,
	closeDb,
	fakeCookies,
	form,
	logsOf,
	migratedDb,
	redirectOf,
	resetApp
} from '../testing/db';

const DAY = 24 * 3600_000;
let db: Db;

async function makeUser(over: Partial<typeof appUser.$inferInsert> = {}): Promise<SessionUser> {
	const [u] = await db
		.insert(appUser)
		.values({ email: `u${Math.random()}@example.test`, ...over })
		.returning();
	return {
		id: u.id,
		email: u.email,
		name: u.name,
		avatarUrl: u.avatarUrl,
		role: u.role,
		status: u.status,
		officialId: u.officialId,
		requestedOfficialId: u.requestedOfficialId,
		groupId: null,
		firstName: null,
		lastName: null,
		homeAddress: u.homeAddress,
		homeLat: u.homeLat,
		homeLon: u.homeLon,
		homeMunicipality: u.homeMunicipality
	};
}

let nextOfficial = 500;

/** An approved account paired with its own official record (the first one gets 501). */
async function approvedUser() {
	const id = ++nextOfficial;
	await db.insert(official).values({ id, lastName: 'Testová' });
	return makeUser({ status: 'approved', officialId: id, requestedOfficialId: id });
}

/** Runs a route handler inside the request context `handle` sets up, returning its log lines. */
function asRequest<T>(user: SessionUser | null, fn: () => T | Promise<T>) {
	let result: T | undefined;
	let thrown: unknown;
	const lines = logsOf(() =>
		runWithRequestContext(
			{
				method: 'POST',
				path: '/test',
				route: '/test',
				ip: '192.0.2.10',
				userId: user?.id ?? null,
				logged: new Set()
			},
			async () => {
				try {
					result = await fn();
				} catch (e) {
					thrown = e;
				}
			}
		)
	);
	return lines.then((logs) => ({ logs, result, thrown }));
}

const event = (user: SessionUser | null, extra: Record<string, unknown> = {}) =>
	({ locals: { user, session: null }, cookies: fakeCookies(), ...extra }) as never;

describe.skipIf(!TEST_DATABASE_URL)('security (database)', () => {
	beforeAll(async () => {
		db = await migratedDb();
	});
	beforeEach(async () => {
		await resetApp(db);
		nextOfficial = 500;
	});
	afterAll(() => closeDb());

	describe('sessions (ADR 0013)', () => {
		it('end 30 days after the sign-in even when renewed before', async () => {
			const user = await approvedUser();
			const t0 = new Date('2026-11-01T10:00:00Z');
			const { token } = await createSession(db, user.id, t0);
			// used on day 20: still valid, but the expiry stays at day 30
			const day20 = await validateSessionToken(db, token, new Date(t0.getTime() + 20 * DAY));
			expect(day20?.session.expiresAt.getTime()).toBe(t0.getTime() + SESSION_MAX_AGE_MS);
			expect(day20?.renewed).toBe(false);
			// a session an older version renewed past day 30 ends all the same
			await db
				.update(appSession)
				.set({ expiresAt: new Date(t0.getTime() + 50 * DAY) })
				.where(eq(appSession.userId, user.id));
			expect(await validateSessionToken(db, token, new Date(t0.getTime() + 31 * DAY))).toBeNull();
			expect(await db.select().from(appSession)).toEqual([]);
		});

		it('the hourly cleanup deletes expired sessions and those past 30 days', async () => {
			const user = await approvedUser();
			const now = new Date('2026-12-15T10:00:00Z');
			await createSession(db, user.id, new Date(now.getTime() - 31 * DAY)); // expired
			const old = await createSession(db, user.id, new Date(now.getTime() - 40 * DAY));
			await db
				.update(appSession)
				.set({ expiresAt: new Date(now.getTime() + DAY) })
				.where(eq(appSession.userId, user.id)); // both "renewed" into the future
			await createSession(db, user.id, new Date(now.getTime() - DAY)); // fresh
			expect(await deleteExpiredSessions(db, now)).toBe(2);
			const left = await db.select().from(appSession);
			expect(left).toHaveLength(1);
			expect(old.token).toBeTruthy();
		});
	});

	describe('profile actions', () => {
		it('"Odhlásit ze všech zařízení" ends every session of the account and logs it', async () => {
			const { actions } = await import('../../../routes/profile/+page.server');
			const user = await approvedUser();
			const other = await approvedUser();
			const a = await createSession(db, user.id);
			await createSession(db, user.id);
			await createSession(db, other.id);
			const cookies = fakeCookies({ [SESSION_COOKIE]: a.token });
			const { logs, thrown } = await asRequest(user, () =>
				actions.logoutAll!({ locals: { user, session: null }, cookies } as never)
			);
			expect(await redirectOf(() => Promise.reject(thrown))).toBe('/login');
			expect(cookies.get(SESSION_COOKIE)).toBeUndefined();
			const left = await db.select().from(appSession);
			expect(left.map((s) => s.userId)).toEqual([other.id]);
			expect(logs).toContainEqual(
				expect.objectContaining({
					event: 'auth.logout_all',
					sessions: 2,
					userId: user.id,
					ip: '192.0.2.10'
				})
			);
		});

		it('logs the calendar switch, renewal and turning off, never the token', async () => {
			const { actions } = await import('../../../routes/profile/+page.server');
			const user = await approvedUser();
			const on = await asRequest(user, () => actions.calendarOn!(event(user)));
			const rotated = await asRequest(user, () => actions.calendarOn!(event(user)));
			const off = await asRequest(user, () => actions.calendarOff!(event(user)));
			expect(on.logs.map((l) => l.event)).toEqual(['calendar.enabled']);
			expect(rotated.logs.map((l) => l.event)).toEqual(['calendar.rotated']);
			expect(off.logs.map((l) => l.event)).toEqual(['calendar.disabled']);
			const [row] = await db.select().from(appUser).where(eq(appUser.id, user.id));
			expect(row.calendarToken).toBeNull();
			expect(JSON.stringify([on.logs, rotated.logs])).not.toMatch(/[A-Za-z0-9_-]{43}/);
		});

		it('logs a new home and places without the addresses', async () => {
			const { actions } = await import('../../../routes/profile/+page.server');
			const user = await approvedUser();
			const address = 'Vinohradská 1234/5, Praha';
			const point = { lat: 50.07, lon: 14.45, municipality: 'Praha' };
			const home = await asRequest(user, () =>
				actions.home!(event(user, { request: form({ address, ...point }) }))
			);
			const place = await asRequest(user, () =>
				actions.addPlace!(event(user, { request: form({ label: 'Novák', address, ...point }) }))
			);
			const [saved] = await db.select().from(appPlace);
			const del = await asRequest(user, () =>
				actions.deletePlace!(event(user, { request: form({ id: saved.id }) }))
			);
			expect(home.logs).toEqual([
				expect.objectContaining({ event: 'profile.home_changed', autoTripsDropped: 0 })
			]);
			expect(place.logs).toEqual([
				expect.objectContaining({ event: 'profile.place_saved', placeId: saved.id })
			]);
			expect(del.logs).toEqual([
				expect.objectContaining({
					event: 'profile.place_deleted',
					placeId: saved.id,
					deleted: true
				})
			]);
			const all = JSON.stringify([home.logs, place.logs, del.logs]);
			expect(all).not.toContain('Vinohradská');
			expect(all).not.toContain('Novák');
		});
	});

	it('logs deleting an own game and a trip', async () => {
		const ownGames = await import('../../../routes/own-games/+page.server');
		const trips = await import('../../../routes/trips/[date]/+page.server');
		const user = await approvedUser();
		const [own] = await db
			.insert(appOwnGame)
			.values({ userId: user.id, date: '2026-11-14', title: 'Turnaj U12', role: 'referee' })
			.returning();
		const stranger = await approvedUser();
		const foreign = await asRequest(stranger, () =>
			ownGames.actions.delete!(event(stranger, { request: form({ id: own.id }) }))
		);
		const mine = await asRequest(user, () =>
			ownGames.actions.delete!(event(user, { request: form({ id: own.id }) }))
		);
		expect(foreign.logs).toEqual([
			expect.objectContaining({ event: 'own_game.deleted', ownGameId: own.id, deleted: false })
		]);
		expect(mine.logs).toEqual([
			expect.objectContaining({ event: 'own_game.deleted', ownGameId: own.id, deleted: true })
		]);

		await db.insert(game).values({ id: 9001, scheduledDate: '2026-11-15' });
		await db.insert(gameOfficial).values({
			gameId: 9001,
			officialId: 501,
			role: 'referee1',
			source: 'test',
			observedAt: new Date()
		});
		await db.insert(appTrip).values({
			userId: user.id,
			date: '2026-11-15',
			status: 'confirmed',
			mode: 'none',
			stops: []
		});
		const reset = await asRequest(user, () =>
			trips.actions.reset!(event(user, { params: { date: '2026-11-15' } }))
		);
		expect(reset.logs).toEqual([
			expect.objectContaining({ event: 'trip.reset', date: '2026-11-15', deleted: 1 })
		]);
		expect(await db.select().from(appTrip)).toEqual([]);
	});

	describe('/pair (ADR 0008)', () => {
		it('a rejected account may not search or ask again', async () => {
			const pair = await import('../../../routes/pair/+page.server');
			await db.insert(official).values({ id: 501, lastName: 'Testová' });
			const user = await makeUser({ status: 'rejected', requestedOfficialId: 501 });
			const load = await asRequest(user, () =>
				pair.load(event(user, { url: new URL('https://x.test/pair?q=Nov') }))
			);
			expect(await redirectOf(() => Promise.reject(load.thrown))).toBe('/pending');
			expect(load.logs).toEqual([
				expect.objectContaining({ event: 'authz.denied', guard: 'pair', reason: 'rejected' })
			]);
			const request = await asRequest(user, () =>
				pair.actions.request!(event(user, { request: form({ officialId: 501 }) }))
			);
			expect(request.result).toMatchObject({ status: 403 });
			const [row] = await db.select().from(appUser).where(eq(appUser.id, user.id));
			expect(row.status).toBe('rejected');
		});

		it('an admin resets a rejected account, which may then search again', async () => {
			const pair = await import('../../../routes/pair/+page.server');
			const admin = await import('../../../routes/admin/+page.server');
			const boss = await makeUser({ role: 'admin', status: 'approved' });
			const user = await makeUser({ status: 'rejected' });
			const review = await asRequest(boss, () =>
				admin.actions.revoke!(event(boss, { request: form({ userId: user.id }) }))
			);
			expect(review.result).toEqual({ userId: user.id, done: 'revoke' });
			expect(review.logs).toEqual([
				expect.objectContaining({
					event: 'account.reviewed',
					accountId: user.id,
					decision: 'revoke'
				})
			]);
			const [row] = await db.select().from(appUser).where(eq(appUser.id, user.id));
			expect(row.status).toBe('pending');
			const again = { ...user, status: row.status };
			const { result } = await asRequest(again, () =>
				pair.load(event(again, { url: new URL('https://x.test/pair?q=Tes') }))
			);
			expect(result).toMatchObject({ q: 'Tes' });
		});

		it('a new account may still search before approval', async () => {
			const pair = await import('../../../routes/pair/+page.server');
			const user = await makeUser();
			const { result, logs } = await asRequest(user, () =>
				pair.load(event(user, { url: new URL('https://x.test/pair?q=Tes') }))
			);
			expect(result).toMatchObject({ q: 'Tes' });
			expect(logs).toEqual([]);
		});
	});

	it('counts accounts, sessions and calendar feeds for Grafana', async () => {
		const { accountStats } = await import('../auth/stats');
		const approved = await approvedUser();
		await makeUser({ status: 'rejected' });
		await makeUser({ requestedOfficialId: 501 });
		await makeUser();
		await makeUser();
		await db
			.update(appUser)
			.set({ calendarToken: 'T'.repeat(43) })
			.where(eq(appUser.id, approved.id));
		const now = new Date('2026-12-01T12:00:00Z');
		await createSession(db, approved.id, now);
		await createSession(db, approved.id, new Date(now.getTime() - 31 * DAY)); // expired
		expect(await accountStats(db, now)).toEqual({
			accounts: { approved: 1, rejected: 1, waiting: 1, new: 2 },
			sessions: 1,
			calendarFeeds: 1
		});
	});

	it('logs a sign-out and an unknown calendar address', async () => {
		const logout = await import('../../../routes/logout/+page.server');
		const feed = await import('../../../routes/calendar/[token].ics/+server');
		const user = await approvedUser();
		const { token } = await createSession(db, user.id);
		const out = await asRequest(user, () =>
			logout.actions.default!({
				locals: { user, session: null },
				cookies: fakeCookies({ [SESSION_COOKIE]: token })
			} as never)
		);
		expect(out.logs).toEqual([expect.objectContaining({ event: 'auth.logout', userId: user.id })]);
		expect(await db.select().from(appSession)).toEqual([]);

		const guess = 'x'.repeat(43);
		const { logs, result } = await asRequest(null, () =>
			feed.GET({ params: { token: guess } } as never)
		);
		expect((result as Response).status).toBe(404);
		expect(logs).toEqual([
			expect.objectContaining({ event: 'calendar.token_invalid', ip: '192.0.2.10' })
		]);
		expect(JSON.stringify(logs)).not.toContain(guess);
	});
});
