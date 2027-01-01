import { isRedirect } from '@sveltejs/kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithRequestContext, type RequestContext } from '../security/request-context';
import { canRequestPairing, requireAdmin, requireApproved } from './guards';
import type { SessionUser } from './session';

const user = (over: Partial<SessionUser>): SessionUser => ({
	id: 7,
	email: 'a@x.cz',
	name: null,
	avatarUrl: null,
	role: 'user',
	status: 'pending',
	officialId: null,
	requestedOfficialId: null,
	groupId: null,
	firstName: null,
	lastName: null,
	homeAddress: null,
	homeLat: null,
	homeLon: null,
	homeMunicipality: null,
	...over
});

const ctx = (userId: number | null): RequestContext => ({
	method: 'GET',
	path: '/admin',
	route: '/admin',
	ip: '198.51.100.4',
	userId,
	logged: new Set()
});

/** Runs a guard that must refuse; returns the redirect target and the log lines. */
function refused(fn: () => unknown, userId: number | null) {
	const out = vi.spyOn(console, 'log').mockImplementation(() => {});
	const err = vi.spyOn(console, 'error').mockImplementation(() => {});
	let location: string | undefined;
	runWithRequestContext(ctx(userId), () => {
		try {
			fn();
		} catch (e) {
			if (!isRedirect(e)) throw e;
			location = e.location;
		}
	});
	const lines = [...out.mock.calls, ...err.mock.calls].map((c) => JSON.parse(String(c[0])));
	out.mockRestore();
	err.mockRestore();
	return { location, lines };
}

afterEach(() => vi.restoreAllMocks());

describe('guards log refused requests', () => {
	it('a signed-in user on an admin page: warn with IP and user', () => {
		const { location, lines } = refused(
			() => requireAdmin(user({ status: 'approved', officialId: 3 })),
			7
		);
		expect(location).toBe('/dashboard');
		expect(lines).toEqual([
			expect.objectContaining({
				level: 'warn',
				event: 'authz.denied',
				guard: 'requireAdmin',
				reason: 'not_admin',
				ip: '198.51.100.4',
				userId: 7,
				path: '/admin'
			})
		]);
	});

	it('an account waiting for approval or rejected, and a signed-out visitor: info', () => {
		expect(refused(() => requireApproved(user({})), 7).lines).toEqual([
			expect.objectContaining({ level: 'info', event: 'authz.denied', reason: 'pending' })
		]);
		expect(
			refused(() => requireApproved(user({ status: 'rejected', requestedOfficialId: 2 })), 7).lines
		).toEqual([expect.objectContaining({ reason: 'rejected' })]);
		const anonymous = refused(() => requireApproved(null), null);
		expect(anonymous.location).toBe('/login');
		expect(anonymous.lines).toEqual([
			expect.objectContaining({ reason: 'anonymous', userId: null, guard: 'requireApproved' })
		]);
		expect(refused(() => requireAdmin(null), null).lines).toEqual([
			expect.objectContaining({ reason: 'anonymous', guard: 'requireAdmin' })
		]);
	});

	it('logs one line per request even when two guards refuse', () => {
		const { lines } = refused(() => {
			try {
				requireApproved(user({}));
			} catch {
				requireAdmin(user({}));
			}
		}, 7);
		expect(lines).toHaveLength(1);
	});

	it('lets allowed users through silently', () => {
		const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
		const approved = user({ status: 'approved', officialId: 3 });
		expect(requireApproved(approved)).toBe(approved);
		const admin = user({ role: 'admin' });
		expect(requireAdmin(admin)).toBe(admin);
		expect(spy).not.toHaveBeenCalled();
	});
});

describe('canRequestPairing', () => {
	it('keeps a rejected account from asking again; an admin may', () => {
		expect(canRequestPairing(user({}))).toBe(true);
		expect(canRequestPairing(user({ requestedOfficialId: 4 }))).toBe(true);
		expect(canRequestPairing(user({ status: 'rejected', requestedOfficialId: 4 }))).toBe(false);
		expect(canRequestPairing(user({ status: 'rejected', role: 'admin' }))).toBe(true);
	});
});
