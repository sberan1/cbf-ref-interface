import { redirect } from '@sveltejs/kit';
import {
	SESSION_COOKIE,
	deleteSessionCookie,
	invalidateSession
} from '#lib/server/auth/session.ts';
import { getDb } from '#lib/server/db/index.ts';
import { log } from '#lib/server/log.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = () => {
	redirect(303, '/');
};

export const actions: Actions = {
	default: async ({ cookies, locals }) => {
		const token = cookies.get(SESSION_COOKIE);
		if (token) await invalidateSession(getDb(), token);
		if (locals.user) log.audit('auth.logout');
		deleteSessionCookie(cookies);
		redirect(303, '/login');
	}
};
