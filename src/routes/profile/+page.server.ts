import { fail, redirect } from '@sveltejs/kit';
import { and, asc, eq } from 'drizzle-orm';
import { requireApproved } from '#lib/server/auth/guards.ts';
import { deleteSessionCookie, invalidateUserSessions } from '#lib/server/auth/session.ts';
import { calendarToken, setCalendarToken } from '#lib/server/calendar/feed.ts';
import { getDb } from '#lib/server/db/index.ts';
import { appPlace, appTrip, appUser } from '#lib/server/db/schema/index.ts';
import { log } from '#lib/server/log.ts';
import { addressNotFound, getMaps, locate } from '#lib/server/travel/service.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const user = requireApproved(locals.user);
	const [places, token] = await Promise.all([
		getDb()
			.select()
			.from(appPlace)
			.where(eq(appPlace.userId, user.id))
			.orderBy(asc(appPlace.label)),
		calendarToken(getDb(), user.id)
	]);
	return {
		calendarUrl: token ? `${url.origin}/calendar/${token}.ics` : null,
		home: {
			address: user.homeAddress,
			municipality: user.homeMunicipality,
			lat: user.homeLat,
			lon: user.homeLon
		},
		places,
		mapsLive: getMaps(getDb()).live,
		email: user.email
	};
};

export const actions: Actions = {
	/** turns the calendar feed on, or replaces its URL with a new one (PDR 0006) */
	calendarOn: async ({ locals }) => {
		const user = requireApproved(locals.user);
		const renewed = (await calendarToken(getDb(), user.id)) !== null;
		await setCalendarToken(getDb(), user.id, true);
		log.audit(renewed ? 'calendar.rotated' : 'calendar.enabled');
		return { calendarRenewed: renewed };
	},
	calendarOff: async ({ locals }) => {
		const user = requireApproved(locals.user);
		await setCalendarToken(getDb(), user.id, false);
		log.audit('calendar.disabled');
		return { calendarOff: true };
	},
	/** "Odhlásit ze všech zařízení": ends every session of the account, this one included */
	logoutAll: async ({ cookies, locals }) => {
		const user = requireApproved(locals.user);
		const sessions = await invalidateUserSessions(getDb(), user.id);
		log.audit('auth.logout_all', { sessions });
		deleteSessionCookie(cookies);
		redirect(303, '/login');
	},
	home: async ({ locals, request }) => {
		const user = requireApproved(locals.user);
		const form = await request.formData();
		const address = String(form.get('address') ?? '').trim();
		if (!address) return fail(400, { homeError: 'Zadej adresu.' });
		if (address.length > 300) return fail(400, { homeError: 'Adresa je moc dlouhá.' });
		const found = await locate(getDb(), form, address);
		if (!found) return fail(400, { homeError: addressNotFound(getDb()) });
		const autoTrips = await getDb().transaction(async (tx) => {
			await tx
				.update(appUser)
				.set({
					homeAddress: address,
					homeLat: found.lat,
					homeLon: found.lon,
					homeMunicipality: found.municipality ?? null
				})
				.where(eq(appUser.id, user.id));
			// default trips start at the old home: drop them, "Spočítat nevyplněné dny" recomputes them;
			// confirmed ones get the new home when opened and saved in the wizard
			const dropped = await tx
				.delete(appTrip)
				.where(and(eq(appTrip.userId, user.id), eq(appTrip.status, 'auto')))
				.returning({ id: appTrip.id });
			return dropped.length;
		});
		// never the address itself (ADR 0012)
		log.audit('profile.home_changed', { autoTripsDropped: autoTrips });
		return { homeSaved: true };
	},
	addPlace: async ({ locals, request }) => {
		const user = requireApproved(locals.user);
		const form = await request.formData();
		const label = String(form.get('label') ?? '')
			.trim()
			.slice(0, 80);
		const address = String(form.get('address') ?? '').trim();
		if (!label || !address) return fail(400, { placeError: 'Vyplň název i adresu.' });
		if (address.length > 300) return fail(400, { placeError: 'Adresa je moc dlouhá.' });
		const found = await locate(getDb(), form, address);
		if (!found) return fail(400, { placeError: addressNotFound(getDb()) });
		const values = {
			userId: user.id,
			label,
			address,
			lat: found.lat,
			lon: found.lon,
			municipality: found.municipality ?? null,
			updatedAt: new Date()
		};
		const [place] = await getDb()
			.insert(appPlace)
			.values(values)
			.onConflictDoUpdate({ target: [appPlace.userId, appPlace.label], set: values })
			.returning({ id: appPlace.id });
		log.audit('profile.place_saved', { placeId: place?.id ?? null });
		return { placeSaved: label };
	},
	deletePlace: async ({ locals, request }) => {
		const user = requireApproved(locals.user);
		const id = Number((await request.formData()).get('id'));
		if (!Number.isInteger(id)) return fail(400, { placeError: 'Neplatné místo.' });
		const deleted = await getDb()
			.delete(appPlace)
			.where(and(eq(appPlace.id, id), eq(appPlace.userId, user.id)))
			.returning({ id: appPlace.id });
		log.audit('profile.place_deleted', { placeId: id, deleted: deleted.length > 0 });
		return { placeDeleted: true };
	}
};
