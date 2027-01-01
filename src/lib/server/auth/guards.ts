/** Where a visitor belongs given their account state (ADR 0008), and route guards. */
import { redirect } from '@sveltejs/kit';
import { log } from '../log';
import { requestContext } from '../security/request-context';
import type { SessionUser } from './session';

export function landingPath(user: SessionUser | null): string {
	if (!user) return '/login';
	if (user.status === 'approved' && user.officialId !== null) return '/dashboard';
	if (user.requestedOfficialId !== null) return '/pending';
	return '/pair';
}

export type ApprovedUser = SessionUser & { officialId: number };

export type DenialReason = 'anonymous' | 'pending' | 'rejected' | 'unpaired' | 'not_admin';

export function denialReason(user: SessionUser | null): DenialReason {
	if (!user) return 'anonymous';
	if (user.status === 'rejected') return 'rejected';
	if (user.status === 'pending') return 'pending';
	return 'unpaired';
}

/**
 * Logs a refused request once per request (ADR 0012). A signed-in user on an admin page is worth
 * an alert (`warn`); a visitor whose session expired or who waits for approval is routine.
 */
export function logDenied(guard: string, reason: DenialReason) {
	const ctx = requestContext();
	if (ctx?.logged.has('authz.denied')) return;
	ctx?.logged.add('authz.denied');
	log.audit(
		'authz.denied',
		{ guard, reason, method: ctx?.method, path: ctx?.path },
		{ level: reason === 'not_admin' ? 'warn' : 'info' }
	);
}

/** The signed-in user with an approved pairing, otherwise a redirect to where they belong. */
export function requireApproved(user: SessionUser | null): ApprovedUser {
	if (user && user.status === 'approved' && user.officialId !== null) return user as ApprovedUser;
	logDenied('requireApproved', denialReason(user));
	redirect(303, landingPath(user));
}

export function requireUser(user: SessionUser | null): SessionUser {
	if (!user) redirect(303, '/login');
	return user;
}

export function requireAdmin(user: SessionUser | null): SessionUser {
	if (!user) logDenied('requireAdmin', 'anonymous');
	const u = requireUser(user);
	if (u.role !== 'admin') {
		logDenied('requireAdmin', 'not_admin');
		redirect(303, landingPath(u));
	}
	return u;
}

/**
 * Who may look for their official record on /pair and ask to be paired (ADR 0008): accounts
 * waiting for approval or without a request. A rejected account may not ask again; an admin
 * can reset it to pending (revoke) or approve it.
 */
export function canRequestPairing(user: SessionUser): boolean {
	return user.status !== 'rejected' || user.role === 'admin';
}
