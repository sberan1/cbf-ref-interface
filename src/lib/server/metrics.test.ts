import { afterEach, describe, expect, it, vi } from 'vitest';
import { CbfHttpClient } from './cbf/http';
import { endpoints } from './cbf/endpoints';
import { RateLimiter } from './cbf/rate-limiter';
import { log } from './log';
import {
	auditEvents,
	cbfApiRequests,
	externalRequests,
	httpRequests,
	metricsPort,
	reasonLabel,
	registry,
	startMetricsServer,
	timeExternal
} from './metrics';
import { mapyProvider } from './travel/mapy';

/** Current value of a counter for the given labels. */
async function value(
	metric: { get(): Promise<{ values: { labels: object; value: number }[] }> },
	labels: object
) {
	const { values } = await metric.get();
	const hit = values.find((v) => JSON.stringify(v.labels) === JSON.stringify(labels));
	return hit?.value ?? 0;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('labels', () => {
	it('keeps only short code-defined reasons', () => {
		expect(reasonLabel('not_admin')).toBe('not_admin');
		expect(reasonLabel('a@b.cz')).toBe('');
		expect(reasonLabel(42)).toBe('');
		expect(reasonLabel(undefined)).toBe('');
	});

	it('reads METRICS_PORT, off when unset or invalid', () => {
		expect(metricsPort('9464')).toBe(9464);
		expect(metricsPort(undefined)).toBeNull();
		expect(metricsPort('')).toBeNull();
		expect(metricsPort('abc')).toBeNull();
		expect(metricsPort('70000')).toBeNull();
	});
});

describe('counting', () => {
	it('starts known series at 0, so that increase() sees the first event', async () => {
		const { values } = await auditEvents.get();
		const has = (event: string, reason: string) =>
			values.some((v) => v.labels.event === event && v.labels.reason === reason);
		expect(has('auth.login_failed', 'bad_state')).toBe(true);
		expect(has('authz.denied', 'not_admin')).toBe(true);
		expect(has('error.unhandled', '')).toBe(true);
	});

	it('counts audit events by name and reason, even below LOG_LEVEL', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.stubEnv('LOG_LEVEL', 'error');
		const labels = { event: 'authz.denied', reason: 'rejected' };
		const before = await value(auditEvents, labels);
		log.audit('authz.denied', { reason: 'rejected', email: 'x@y.cz' });
		expect(await value(auditEvents, labels)).toBe(before + 1);
		vi.unstubAllEnvs();
	});

	it('times outside calls with their outcome', async () => {
		const ok = { service: 'test', operation: 'op', outcome: 'ok' };
		const err = { service: 'test', operation: 'op', outcome: 'error' };
		const [okBefore, errBefore] = [
			await value(externalRequests, ok),
			await value(externalRequests, err)
		];
		await timeExternal('test', 'op', async () => 1);
		await expect(
			timeExternal('test', 'op', () => Promise.reject(new Error('x')))
		).rejects.toThrow();
		expect(await value(externalRequests, ok)).toBe(okBefore + 1);
		expect(await value(externalRequests, err)).toBe(errBefore + 1);
	});

	it('counts Mapy.com answers by operation, without the API key', async () => {
		const fetchFn = vi.fn(async () => new Response('{}', { status: 429 }));
		const labels = { service: 'mapy', operation: 'geocode', outcome: 'rate_limited' };
		const before = await value(externalRequests, labels);
		await expect(mapyProvider('secret-key', fetchFn as never).geocode('Praha')).rejects.toThrow();
		expect(await value(externalRequests, labels)).toBe(before + 1);
		expect(await registry.metrics()).not.toContain('secret-key');
	});

	it('counts ČBF API requests by endpoint and outcome', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const def = endpoints['v2.seasonList'];
		const client = new CbfHttpClient(
			{
				baseUrl: 'https://cbf.example/',
				userAgent: 'test',
				minIntervalMs: 0,
				jitterMs: 0,
				timeoutMs: 1000,
				blockPauseMs: 1
			},
			new RateLimiter(0, 0)
		);
		const ok = { endpoint: 'v2.seasonList', outcome: 'ok' };
		const blocked = { endpoint: 'v2.seasonList', outcome: 'blocked' };
		const [okBefore, blockedBefore] = [
			await value(cbfApiRequests, ok),
			await value(cbfApiRequests, blocked)
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('[]', { status: 200 }))
		);
		await client.get(def, {});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('', { status: 429 }))
		);
		await expect(client.get(def, {})).rejects.toThrow();
		expect(await value(cbfApiRequests, ok)).toBe(okBefore + 1);
		expect(await value(cbfApiRequests, blocked)).toBe(blockedBefore + 1);
	});
});

describe('startMetricsServer', () => {
	it('serves /metrics and nothing else', async () => {
		const server = startMetricsServer(0, () => {});
		await new Promise((r) => server.once('listening', r));
		const { port } = server.address() as { port: number };
		try {
			httpRequests.inc({ method: 'GET', route: '/dashboard', status: '200' });
			const res = await fetch(`http://127.0.0.1:${port}/metrics`);
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).toContain('http_requests_total{method="GET",route="/dashboard",status="200"}');
			expect(text).toContain('process_cpu_seconds_total');
			expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
			expect((await fetch(`http://127.0.0.1:${port}/metrics`, { method: 'POST' })).status).toBe(
				404
			);
		} finally {
			server.close();
		}
	});
});
