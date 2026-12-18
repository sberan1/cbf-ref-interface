import { error } from '@sveltejs/kit';
import { requireApproved } from '#lib/server/auth/guards.ts';
import { getDb } from '#lib/server/db/index.ts';
import { log } from '#lib/server/log.ts';
import { personOfficialIds, pragueToday, roleNames } from '#lib/server/referee/queries.ts';
import {
	ARRIVAL_MINUTES,
	gameMinutes,
	replacementCandidates,
	replacementGame,
	sortCandidates
} from '#lib/server/referee/replacement.ts';
import { getMaps } from '#lib/server/travel/service.ts';
import type { PageServerLoad } from './$types';

/** Hledání náhrady (PDR 0007) for one of the person's upcoming delegations. */
export const load: PageServerLoad = async ({ locals, params }) => {
	const user = requireApproved(locals.user);
	if (!/^\d{1,9}$/.test(params.game)) error(404, 'Zápas nenalezen');
	const db = getDb();
	const today = pragueToday();
	const ids = await personOfficialIds(db, user);
	const target = await replacementGame(db, Number(params.game), ids);
	if (!target) error(404, 'Tenhle zápas nemáš v delegaci');
	if (target.date < today) error(404, 'Zápas už se odehrál');

	const candidates = await replacementCandidates(db, target, ids, today);
	const sorted = await sortCandidates(getMaps(db), target, candidates);
	log.info('replacement search', {
		userId: user.id,
		gameId: target.id,
		candidates: candidates.length,
		clashing: sorted.clashing
	});
	return {
		game: {
			...target,
			roleName: roleNames[target.role] ?? target.role,
			minutes: gameMinutes(target.venue.city)
		},
		arrivalMinutes: ARRIVAL_MINUTES,
		myName: user.firstName ?? user.name ?? '',
		...sorted
	};
};
