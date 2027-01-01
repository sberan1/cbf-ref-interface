import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';
import { handle, handleError } from './hooks.server';
import { fakeCookies, logsOf, redirectOf } from './lib/server/testing/db';

function event(
	path: string,
	{
		method = 'GET',
		route = path,
		ip = '203.0.113.50',
		params = {},
		headers = {}
	}: {
		method?: string;
		route?: string | null;
		ip?: string | null;
		params?: Record<string, string>;
		headers?: Record<string, string>;
	} = {}
) {
	const url = new URL(`https://ref.example.test${path}`);
	return {
		request: new Request(url, { method, headers }),
		url,
		route: { id: route },
		params,
		cookies: fakeCookies(),
		locals: {},
		getClientAddress: () => {
			if (ip === null) throw new Error('Address header was specified with ADDRESS_HEADER');
			return ip;
		}
	} as never;
}

const ok = async () => new Response('ok');

describe('handle', () => {
	it('answers the 11th sign-in within 10 minutes with 429, logged with the IP', async () => {
		const ip = '203.0.113.51';
		for (let i = 0; i < 10; i++) {
			const res = await handle({ event: event('/login/google', { ip }), resolve: ok });
			expect(res.status).toBe(200);
		}
		let res: Response | undefined;
		const logs = await logsOf(async () => {
			res = await handle({ event: event('/login/google', { ip }), resolve: ok });
		});
		expect(res!.status).toBe(429);
		expect(Number(res!.headers.get('retry-after'))).toBeGreaterThan(0);
		expect(res!.headers.get('x-content-type-options')).toBe('nosniff');
		expect(logs).toContainEqual(
			expect.objectContaining({
				level: 'warn',
				event: 'ratelimit.exceeded',
				rule: 'login',
				ip,
				path: '/login/google'
			})
		);
		// another address is not affected
		const other = await handle({
			event: event('/login/google', { ip: '203.0.113.52' }),
			resolve: ok
		});
		expect(other.status).toBe(200);
	});

	it('limits the calendar feed per address without logging the token', async () => {
		const token = 'C'.repeat(43);
		const path = `/calendar/${token}.ics`;
		const opts = { route: '/calendar/[token].ics', params: { token } };
		for (let i = 0; i < 20; i++) {
			await handle({ event: event(path, { ...opts, ip: `198.51.100.${i}` }), resolve: ok });
		}
		let res: Response | undefined;
		const logs = await logsOf(async () => {
			res = await handle({ event: event(path, { ...opts, ip: '198.51.100.99' }), resolve: ok });
		});
		expect(res!.status).toBe(429);
		expect(JSON.stringify(logs)).not.toContain(token);
		expect(logs).toContainEqual(
			expect.objectContaining({
				event: 'ratelimit.exceeded',
				rule: 'calendar-token',
				path: '/calendar/…'
			})
		);
	});

	it('counts requests by route id, never by path', async () => {
		const { httpRequests, rateLimited } = await import('./lib/server/metrics');
		const token = 'D'.repeat(43);
		await handle({
			event: event(`/calendar/${token}.ics`, { route: '/calendar/[token].ics', params: { token } }),
			resolve: ok
		});
		const text = JSON.stringify((await httpRequests.get()).values);
		expect(text).toContain('/calendar/[token].ics');
		expect(text).not.toContain(token);
		const limited = (await rateLimited.get()).values.find((v) => v.labels.rule === 'login');
		expect(limited?.value).toBeGreaterThan(0);
	});

	it('adds the security headers and HSTS over HTTPS', async () => {
		const res = await handle({ event: event('/dashboard'), resolve: ok });
		expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
		expect(res.headers.get('x-frame-options')).toBe('DENY');
		expect(res.headers.get('referrer-policy')).toBe('same-origin');
	});

	it('serves a request without the proxy header (healthcheck, direct access) as unknown IP', async () => {
		const res = await handle({ event: event('/healthz', { ip: null }), resolve: ok });
		expect(res.status).toBe(200);
		const page = await handle({ event: event('/login', { ip: null }), resolve: ok });
		expect(page.status).toBe(200);
	});
});

describe('handleError', () => {
	it('logs error.unhandled without the query parameters of a failed query', async () => {
		const address = 'Vinohradská 1234/5';
		const err = new DrizzleQueryError(
			'update "app"."user" set "home_address" = $1 where "id" = $2',
			[address, 7],
			new Error('connection terminated')
		);
		const logs = await logsOf(() =>
			handleError({
				kind: 'unknown',
				error: err,
				event: event('/profile', { method: 'POST' }),
				status: 500,
				message: 'Internal Error'
			} as never)
		);
		expect(logs).toEqual([
			expect.objectContaining({ level: 'error', msg: 'unhandled error', event: 'error.unhandled' })
		]);
		expect(JSON.stringify(logs)).not.toContain('Vinohradská');
		expect(String(logs[0].err)).toContain('Failed query: update "app"."user"');
	});
});

describe('routes', () => {
	it('/api/csp-report logs each violation as csp.violation', async () => {
		const { POST } = await import('./routes/api/csp-report/+server');
		const body = JSON.stringify({
			'csp-report': {
				'document-uri': 'https://ref.example.test/dashboard?x=1',
				'effective-directive': 'img-src',
				'blocked-uri': 'https://lh3.googleusercontent.com/a/photo'
			}
		});
		let res: Response | undefined;
		const logs = await logsOf(async () => {
			res = await POST({
				request: new Request('https://x.test', { method: 'POST', body })
			} as never);
		});
		expect(res!.status).toBe(204);
		expect(logs).toEqual([
			expect.objectContaining({
				event: 'csp.violation',
				directive: 'img-src',
				blocked: 'https://lh3.googleusercontent.com',
				page: '/dashboard'
			})
		]);
	});

	it('the Google callback logs a bad state as auth.login_failed, without the code', async () => {
		const { GET } = await import('./routes/login/google/callback/+server');
		const cookies = fakeCookies({ google_oauth_state: 'expected', google_code_verifier: 'v' });
		let location = '';
		const logs = await logsOf(async () => {
			location = await redirectOf(() =>
				GET({
					cookies,
					url: new URL('https://x.test/login/google/callback?state=forged&code=4/0AbSecretCode')
				} as never)
			);
		});
		expect(location).toBe('/login?error=state');
		expect(logs).toEqual([
			expect.objectContaining({
				level: 'warn',
				event: 'auth.login_failed',
				reason: 'bad_state',
				hasCode: true
			})
		]);
		expect(JSON.stringify(logs)).not.toContain('4/0AbSecretCode');
		expect(JSON.stringify(logs)).not.toContain('forged');
	});
});
