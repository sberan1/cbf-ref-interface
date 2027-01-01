/**
 * Server-side sessions (ADR 0006): a random token in an httpOnly cookie, its SHA-256 in
 * `app.session`. Accounts sign in with Google and are paired with an official by an admin
 * (ADR 0008).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Cookies } from '@sveltejs/kit';
import { eq, lte, or } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { appSession, appUser, official, type UserRole, type UserStatus } from '../db/schema';

export const SESSION_COOKIE = 'cbf_session';

const DAY = 24 * 3600_000;
export const SESSION_TTL_MS = 30 * DAY;
/** Sliding expiry: a session used within its last 15 days is extended to the full TTL again. */
const RENEW_WITHIN_MS = 15 * DAY;
/**
 * Longest total life of a session, counted from the sign-in (ADR 0013): then Google again. Equal
 * to the TTL, so the sliding renewal never goes past the first 30 days.
 */
export const SESSION_MAX_AGE_MS = 30 * DAY;

export interface SessionUser {
	id: number;
	email: string;
	name: string | null;
	avatarUrl: string | null;
	role: UserRole;
	status: UserStatus;
	/** approved pairing; null until an admin approves */
	officialId: number | null;
	requestedOfficialId: number | null;
	/** of the approved official */
	groupId: number | null;
	firstName: string | null;
	lastName: string | null;
	homeAddress: string | null;
	homeLat: number | null;
	homeLon: number | null;
	homeMunicipality: string | null;
}

export interface SessionInfo {
	id: string;
	expiresAt: Date;
}

export function generateSessionToken(): string {
	return randomBytes(32).toString('base64url');
}

export function sessionIdFromToken(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

export function shouldRenew(expiresAt: Date, now: Date): boolean {
	return expiresAt.getTime() - now.getTime() < RENEW_WITHIN_MS;
}

/** Whether a session created at `createdAt` is past its total life. */
export function pastMaxAge(createdAt: Date, now: Date): boolean {
	return now.getTime() - createdAt.getTime() >= SESSION_MAX_AGE_MS;
}

/** Expiry after a renewal at `now`: the full TTL, never past the total life. */
export function renewedExpiry(createdAt: Date, now: Date): Date {
	return new Date(
		Math.min(now.getTime() + SESSION_TTL_MS, createdAt.getTime() + SESSION_MAX_AGE_MS)
	);
}

/** Opens a session for a signed-in user. */
export async function createSession(db: DbOrTx, userId: number, now = new Date()) {
	const token = generateSessionToken();
	const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
	await db
		.insert(appSession)
		.values({ id: sessionIdFromToken(token), userId, createdAt: now, expiresAt });
	return { token, expiresAt };
}

/** Returns the user of a valid session, extending it when it is close to expiry. */
export async function validateSessionToken(
	db: DbOrTx,
	token: string,
	now = new Date()
): Promise<{ user: SessionUser; session: SessionInfo; renewed: boolean } | null> {
	const id = sessionIdFromToken(token);
	const [row] = await db
		.select({
			createdAt: appSession.createdAt,
			expiresAt: appSession.expiresAt,
			user: {
				id: appUser.id,
				email: appUser.email,
				name: appUser.name,
				avatarUrl: appUser.avatarUrl,
				role: appUser.role,
				status: appUser.status,
				officialId: appUser.officialId,
				requestedOfficialId: appUser.requestedOfficialId,
				groupId: official.groupId,
				firstName: official.firstName,
				lastName: official.lastName,
				homeAddress: appUser.homeAddress,
				homeLat: appUser.homeLat,
				homeLon: appUser.homeLon,
				homeMunicipality: appUser.homeMunicipality
			}
		})
		.from(appSession)
		.innerJoin(appUser, eq(appUser.id, appSession.userId))
		.leftJoin(official, eq(official.id, appUser.officialId))
		.where(eq(appSession.id, id));
	if (!row) return null;
	if (row.expiresAt.getTime() <= now.getTime() || pastMaxAge(row.createdAt, now)) {
		await db.delete(appSession).where(eq(appSession.id, id));
		return null;
	}
	let expiresAt = row.expiresAt;
	let renewed = false;
	if (shouldRenew(expiresAt, now)) {
		const next = renewedExpiry(row.createdAt, now);
		if (next.getTime() > expiresAt.getTime()) {
			expiresAt = next;
			renewed = true;
			await db.update(appSession).set({ expiresAt }).where(eq(appSession.id, id));
		}
	}
	return {
		user: row.user,
		session: { id, expiresAt },
		renewed
	};
}

export async function invalidateSession(db: DbOrTx, token: string) {
	await db.delete(appSession).where(eq(appSession.id, sessionIdFromToken(token)));
}

/** Signs a user out everywhere ("Odhlásit ze všech zařízení"); returns how many sessions ended. */
export async function invalidateUserSessions(db: DbOrTx, userId: number): Promise<number> {
	const rows = await db
		.delete(appSession)
		.where(eq(appSession.userId, userId))
		.returning({ id: appSession.id });
	return rows.length;
}

/** Removes expired sessions and those past their total life (the scheduler, every hour). */
export async function deleteExpiredSessions(db: DbOrTx, now = new Date()): Promise<number> {
	const oldest = new Date(now.getTime() - SESSION_MAX_AGE_MS);
	const rows = await db
		.delete(appSession)
		.where(or(lte(appSession.expiresAt, now), lte(appSession.createdAt, oldest)))
		.returning({ id: appSession.id });
	return rows.length;
}

export function setSessionCookie(cookies: Cookies, token: string, expiresAt: Date) {
	// httpOnly and secure (outside dev) are SvelteKit defaults
	cookies.set(SESSION_COOKIE, token, { path: '/', sameSite: 'lax', expires: expiresAt });
}

export function deleteSessionCookie(cookies: Cookies) {
	cookies.delete(SESSION_COOKIE, { path: '/' });
}
