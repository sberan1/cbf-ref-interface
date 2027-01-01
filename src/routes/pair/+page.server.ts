import { fail, redirect } from '@sveltejs/kit';
import { PairingError, requestPairing } from '#lib/server/auth/accounts.ts';
import { canRequestPairing, landingPath, logDenied, requireUser } from '#lib/server/auth/guards.ts';
import { getDb } from '#lib/server/db/index.ts';
import { log } from '#lib/server/log.ts';
import { searchOfficials } from '#lib/server/referee/queries.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const user = requireUser(locals.user);
	if (user.status === 'approved' && user.officialId !== null) redirect(303, landingPath(user));
	// a rejected account may not look again (ADR 0008); /pending tells it to contact the admin
	if (!canRequestPairing(user)) {
		logDenied('pair', 'rejected');
		redirect(303, '/pending');
	}
	const q = (url.searchParams.get('q') ?? '').slice(0, 100);
	return {
		q,
		account: user.email,
		results: q.trim().length >= 2 ? await searchOfficials(getDb(), q) : []
	};
};

export const actions: Actions = {
	request: async ({ locals, request }) => {
		const user = requireUser(locals.user);
		if (!canRequestPairing(user)) {
			logDenied('pair', 'rejected');
			return fail(403, { error: 'Žádost byla zamítnutá. Kontaktuj správce.' });
		}
		const officialId = Number((await request.formData()).get('officialId'));
		if (!Number.isInteger(officialId) || officialId <= 0) {
			return fail(400, { error: 'Vybraný rozhodčí v databázi není.' });
		}
		try {
			await requestPairing(getDb(), user, officialId);
		} catch (err) {
			if (err instanceof PairingError) return fail(400, { error: err.message });
			throw err;
		}
		log.audit('pairing.requested', { userId: user.id, officialId }, { msg: 'pairing requested' });
		redirect(303, user.role === 'admin' ? '/dashboard' : '/pending');
	}
};
