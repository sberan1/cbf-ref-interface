import { describe, expect, it } from 'vitest';
import {
	RATE_RULES,
	RateLimiter,
	actionName,
	rateChecks,
	tooManyRequests,
	type LimitedRequest
} from './rate-limit';

const rule = { name: 'test', limit: 3, windowMs: 60_000 };

describe('RateLimiter', () => {
	it('lets a burst of `limit` requests through, then answers with the wait', () => {
		let now = 0;
		const limiter = new RateLimiter(() => now);
		expect(limiter.take(rule, 'a')).toEqual({ ok: true });
		expect(limiter.take(rule, 'a')).toEqual({ ok: true });
		expect(limiter.take(rule, 'a')).toEqual({ ok: true });
		// one request refills every 20 s
		expect(limiter.take(rule, 'a')).toEqual({ ok: false, retryAfter: 20 });
		now = 15_000;
		expect(limiter.take(rule, 'a')).toEqual({ ok: false, retryAfter: 5 });
		now = 20_000;
		expect(limiter.take(rule, 'a')).toEqual({ ok: true });
	});

	it('keeps keys and rules apart', () => {
		const limiter = new RateLimiter(() => 0);
		for (let i = 0; i < 3; i++) limiter.take(rule, 'a');
		expect(limiter.take(rule, 'a').ok).toBe(false);
		expect(limiter.take(rule, 'b').ok).toBe(true);
		expect(limiter.take({ ...rule, name: 'other' }, 'a').ok).toBe(true);
	});

	it('forgets refilled buckets and never holds more than maxKeys', () => {
		let now = 0;
		const limiter = new RateLimiter(() => now, 100);
		for (let i = 0; i < 50; i++) limiter.take(rule, `k${i}`);
		expect(limiter.size).toBe(50);
		now = 61_000;
		limiter.take(rule, 'fresh');
		expect(limiter.size).toBe(1);
		for (let i = 0; i < 500; i++) limiter.take(rule, `flood${i}`);
		expect(limiter.size).toBeLessThanOrEqual(100);
	});
});

const req = (over: Partial<LimitedRequest>): LimitedRequest => ({
	method: 'GET',
	routeId: null,
	action: null,
	userId: null,
	ip: '203.0.113.7',
	params: {},
	...over
});

describe('rateChecks', () => {
	it('limits the sign-in by IP', () => {
		expect(rateChecks(req({ routeId: '/login/google' }))).toEqual([
			{ rule: RATE_RULES.login, key: 'ip:203.0.113.7' }
		]);
		expect(rateChecks(req({ routeId: '/login/google/callback', userId: 5 }))).toEqual([
			{ rule: RATE_RULES.callback, key: 'ip:203.0.113.7' }
		]);
	});

	it('limits address suggestions per user', () => {
		expect(rateChecks(req({ routeId: '/api/geo/suggest', userId: 5 }))).toEqual([
			{ rule: RATE_RULES.geo, key: 'user:5' }
		]);
	});

	it('limits the calendar feed per IP and per token, without keeping the token', () => {
		const token = 'A'.repeat(43);
		const checks = rateChecks(req({ routeId: '/calendar/[token].ics', params: { token } }));
		expect(checks.map((c) => c.rule)).toEqual([RATE_RULES.calendarIp, RATE_RULES.calendarToken]);
		expect(checks[1].key).toMatch(/^token:[0-9a-f]{24}$/);
		expect(checks[1].key).not.toContain(token);
	});

	it('limits every form action, the season autofill twice', () => {
		expect(rateChecks(req({ method: 'POST', routeId: '/profile', userId: 5 }))).toEqual([
			{ rule: RATE_RULES.write, key: 'user:5' }
		]);
		expect(rateChecks(req({ method: 'POST', routeId: '/logout' }))).toEqual([
			{ rule: RATE_RULES.write, key: 'ip:203.0.113.7' }
		]);
		expect(
			rateChecks(req({ method: 'POST', routeId: '/trips', action: 'autofill', userId: 5 })).map(
				(c) => c.rule
			)
		).toEqual([RATE_RULES.write, RATE_RULES.heavy]);
		expect(rateChecks(req({ method: 'POST', routeId: '/api/csp-report' }))).toEqual([
			{ rule: RATE_RULES.csp, key: 'ip:203.0.113.7' }
		]);
	});

	it('leaves ordinary pages alone', () => {
		expect(rateChecks(req({ routeId: '/dashboard', userId: 5 }))).toEqual([]);
	});
});

describe('actionName', () => {
	it('reads the named form action', () => {
		expect(actionName(new URL('https://x.cz/trips?/autofill'))).toBe('autofill');
		expect(actionName(new URL('https://x.cz/trips?/save&x=1'))).toBe('save');
		expect(actionName(new URL('https://x.cz/trips?q=1'))).toBeNull();
		expect(actionName(new URL('https://x.cz/logout'))).toBeNull();
	});
});

describe('tooManyRequests', () => {
	it('answers 429 with Retry-After in the shape the client expects', async () => {
		const page = tooManyRequests(
			{ method: 'GET', path: '/login/google', headers: new Headers() },
			42
		);
		expect(page.status).toBe(429);
		expect(page.headers.get('retry-after')).toBe('42');
		expect(page.headers.get('content-type')).toContain('text/plain');
		expect(await page.text()).toContain('42 s');

		const action = tooManyRequests(
			{ method: 'POST', path: '/profile', headers: new Headers({ 'x-sveltekit-action': 'true' }) },
			7
		);
		expect(action.status).toBe(429);
		expect(action.headers.get('retry-after')).toBe('7');
		expect(await action.json()).toMatchObject({
			type: 'error',
			error: { message: expect.any(String) }
		});

		const api = tooManyRequests(
			{ method: 'GET', path: '/api/geo/suggest', headers: new Headers() },
			3
		);
		expect(await api.json()).toHaveProperty('error');
	});
});
