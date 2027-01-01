import { describe, expect, it } from 'vitest';
import {
	generateSessionToken,
	pastMaxAge,
	renewedExpiry,
	SESSION_MAX_AGE_MS,
	SESSION_TTL_MS,
	sessionIdFromToken,
	shouldRenew
} from './session';

describe('session tokens', () => {
	it('generates unguessable tokens and stores only their hash', () => {
		const a = generateSessionToken();
		const b = generateSessionToken();
		expect(a).not.toBe(b);
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(sessionIdFromToken(a)).toMatch(/^[0-9a-f]{64}$/);
		expect(sessionIdFromToken(a)).toBe(sessionIdFromToken(a));
		expect(sessionIdFromToken(a)).not.toBe(a);
	});

	it('renews sessions in the second half of their lifetime', () => {
		const now = new Date('2026-10-14T12:00:00Z');
		expect(shouldRenew(new Date(now.getTime() + SESSION_TTL_MS), now)).toBe(false);
		expect(shouldRenew(new Date(now.getTime() + 10 * 24 * 3600_000), now)).toBe(true);
	});

	it('ends a session 30 days after the sign-in, however often it is used (ADR 0013)', () => {
		const day = 24 * 3600_000;
		const created = new Date('2026-10-01T12:00:00Z');
		expect(SESSION_MAX_AGE_MS).toBe(30 * day);
		expect(pastMaxAge(created, new Date(created.getTime() + 29 * day))).toBe(false);
		expect(pastMaxAge(created, new Date(created.getTime() + 30 * day))).toBe(true);
		// a renewal never moves the expiry past the total life
		const used = new Date(created.getTime() + 20 * day);
		expect(renewedExpiry(created, used).getTime()).toBe(created.getTime() + SESSION_MAX_AGE_MS);
		expect(renewedExpiry(created, created).getTime()).toBe(created.getTime() + SESSION_TTL_MS);
	});
});
