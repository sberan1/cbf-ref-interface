import { describe, expect, it } from 'vitest';
import { normalizeIp, UNKNOWN_IP, clientIp } from './client-ip';
import { HSTS, withSecurityHeaders } from './headers';

describe('withSecurityHeaders', () => {
	it('adds nosniff, frame, referrer and, over HTTPS, HSTS', () => {
		const res = withSecurityHeaders(new Response('x'), true);
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(res.headers.get('x-frame-options')).toBe('DENY');
		expect(res.headers.get('referrer-policy')).toBe('same-origin');
		expect(res.headers.get('strict-transport-security')).toBe(HSTS);
		expect(HSTS).not.toContain('includeSubDomains');
	});

	it('sends no HSTS over plain HTTP (local development)', () => {
		const res = withSecurityHeaders(new Response('x'), false);
		expect(res.headers.has('strict-transport-security')).toBe(false);
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
	});

	it('keeps a header a route set itself', () => {
		const res = withSecurityHeaders(
			new Response('x', { headers: { 'referrer-policy': 'no-referrer' } }),
			true
		);
		expect(res.headers.get('referrer-policy')).toBe('no-referrer');
	});

	it('copies a response whose headers cannot change', () => {
		const res = withSecurityHeaders(Response.redirect('https://x.cz/login', 303), true);
		expect(res.status).toBe(303);
		expect(res.headers.get('location')).toBe('https://x.cz/login');
		expect(res.headers.get('x-frame-options')).toBe('DENY');
	});
});

describe('clientIp', () => {
	it('takes what adapter-node resolved from X-Forwarded-For', () => {
		expect(clientIp(() => '203.0.113.7')).toBe('203.0.113.7');
		expect(clientIp(() => '::ffff:203.0.113.7')).toBe('203.0.113.7');
		expect(clientIp(() => '2001:db8::1')).toBe('2001:db8::1');
	});

	it('counts a request without the proxy header as unknown instead of failing', () => {
		expect(
			clientIp(() => {
				throw new Error('Address header was specified with ADDRESS_HEADER=x-forwarded-for');
			})
		).toBe(UNKNOWN_IP);
		expect(normalizeIp('')).toBe(UNKNOWN_IP);
		expect(normalizeIp('1.2.3.4 5.6.7.8')).toBe(UNKNOWN_IP);
		expect(normalizeIp('x'.repeat(100))).toBe(UNKNOWN_IP);
	});
});
