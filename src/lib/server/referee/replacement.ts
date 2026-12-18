/**
 * Finding a replacement (PDR 0007). In Prague a referee who cannot make a game may hand it over to
 * a colleague who agrees and is free. The app offers colleagues active in the game's area, most
 * used to that weekday first. Those with a published game the same day that still leaves time for
 * this one are shown apart; those whose game clashes are left out.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import {
	appVenueFix,
	category,
	competition,
	game,
	gameOfficial,
	official,
	venue
} from '../db/schema';
import type { MapProvider, Point } from '../travel/mapy';
import { foldText } from './text';

/** A game in Prague takes an hour and a half, elsewhere count two hours. */
export const PRAGUE_GAME_MINUTES = 90;
export const OTHER_GAME_MINUTES = 120;
/** Referees are at the hall half an hour before the game. */
export const ARRIVAL_MINUTES = 30;
/** Travel between halls when a position is unknown. */
export const UNKNOWN_TRAVEL_MINUTES = 30;
/** Who counts as active in the area: games in the last year. */
const ACTIVE_DAYS = 365;
const MIN_GAMES = 3;

const MINUTE = 60_000;

export const gameMinutes = (city: string | null | undefined) =>
	city && foldText(city).startsWith('praha') ? PRAGUE_GAME_MINUTES : OTHER_GAME_MINUTES;

export interface Hall {
	name: string | null;
	city: string | null;
	lat: number | null;
	lon: number | null;
}

export interface ReplacementGame {
	id: number;
	startsAt: Date | null;
	date: string;
	homeTeam: string | null;
	awayTeam: string | null;
	competition: string | null;
	category: string | null;
	areaId: number | null;
	venue: Hall;
	/** my role on the game: referee1–3 or commissioner */
	role: string;
}

const isCommissioner = (role: string) => role === 'commissioner';

/** The game, when the person is delegated to it. */
export async function replacementGame(
	db: DbOrTx,
	gameId: number,
	myIds: number[]
): Promise<ReplacementGame | null> {
	const [row] = await db
		.select({
			id: game.id,
			startsAt: game.startsAt,
			date: game.scheduledDate,
			homeTeam: game.homeTeamName,
			awayTeam: game.awayTeamName,
			competition: competition.name,
			category: sql<
				string | null
			>`coalesce(${category.name}, ${competition.extra}->>'catname', ${competition.extraV1}->'cat'->>'name')`,
			areaId: competition.areaId,
			venueName: venue.name,
			city: venue.city,
			lat: sql<number | null>`coalesce(${appVenueFix.lat}, ${venue.lat})`,
			lon: sql<number | null>`coalesce(${appVenueFix.lon}, ${venue.lon})`,
			role: gameOfficial.role
		})
		.from(gameOfficial)
		.innerJoin(game, eq(game.id, gameOfficial.gameId))
		.leftJoin(competition, eq(competition.id, game.competitionId))
		.leftJoin(category, eq(category.id, competition.categoryId))
		.leftJoin(venue, eq(venue.id, game.venueId))
		.leftJoin(appVenueFix, eq(appVenueFix.venueId, venue.id))
		.where(and(eq(game.id, gameId), inArray(gameOfficial.officialId, myIds)));
	if (!row || !row.date) return null;
	return {
		id: row.id,
		startsAt: row.startsAt,
		date: row.date,
		homeTeam: row.homeTeam,
		awayTeam: row.awayTeam,
		competition: row.competition,
		category: row.category,
		areaId: row.areaId,
		venue: { name: row.venueName, city: row.city, lat: row.lat, lon: row.lon },
		role: row.role
	};
}

export interface DayGame {
	gameId: number;
	startsAt: Date | null;
	role: string;
	homeTeam: string | null;
	awayTeam: string | null;
	competition: string | null;
	venue: Hall;
}

export interface Candidate {
	/** an official record of the person, for links */
	officialId: number;
	name: string;
	/** games in the area over the last year, in the same kind of role */
	games: number;
	/** of those, on the same weekday as the game */
	sameWeekday: number;
	/** of those, in a competition of the same name */
	sameCompetition: number;
	/** games shared with me, ever */
	together: number;
	lastGame: string | null;
	/** their other published games that day */
	dayGames: DayGame[];
}

const num = (v: unknown) => Number(v ?? 0);
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

/** Colleagues active in the game's area (not me, not already on the game), with their day. */
export async function replacementCandidates(
	db: DbOrTx,
	target: ReplacementGame,
	myIds: number[],
	today: string
): Promise<Candidate[]> {
	const person = sql`coalesce(o.group_id, o.id)`;
	const roles = isCommissioner(target.role)
		? sql`go.role = 'commissioner'`
		: sql`go.role in ('referee1', 'referee2', 'referee3')`;
	const since = new Date(Date.parse(`${today}T00:00:00Z`) - ACTIVE_DAYS * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const weekday = new Date(`${target.date}T00:00:00Z`).getUTCDay() || 7;
	const activity = (await db.execute(sql`
		with excluded as (
			select distinct coalesce(o.group_id, o.id) as pid
			from ${official} o
			where o.id in ${myIds}
				or o.id in (select official_id from ${gameOfficial} where game_id = ${target.id})
		)
		select ${person} as pid,
			min(o.id) as official_id,
			count(distinct g.id)::int as games,
			count(distinct g.id) filter (where extract(isodow from g.scheduled_date) = ${weekday})::int as same_weekday,
			count(distinct g.id) filter (where lower(c.name) = lower(${target.competition ?? ''}))::int as same_competition,
			max(g.scheduled_date)::text as last_game
		from ${gameOfficial} go
		join ${official} o on o.id = go.official_id
		join ${game} g on g.id = go.game_id
		join ${competition} c on c.id = g.competition_id
		where ${roles}
			and g.scheduled_date between ${since} and ${today}
			${target.areaId !== null ? sql`and c.area_id = ${target.areaId}` : sql``}
			and ${person} not in (select pid from excluded)
		group by 1
		having count(distinct g.id) >= ${MIN_GAMES}
	`)) as unknown as Record<string, unknown>[];
	if (activity.length === 0) return [];
	const pids = activity.map((r) => num(r.pid));

	const [names, together, day] = await Promise.all([
		db.execute(sql`
			select distinct on (coalesce(group_id, id)) coalesce(group_id, id) as pid, first_name, last_name
			from ${official}
			where coalesce(group_id, id) in ${pids}
			order by coalesce(group_id, id), last_seen_at desc nulls last, id desc
		`) as unknown as Promise<Record<string, unknown>[]>,
		db.execute(sql`
			select coalesce(o.group_id, o.id) as pid, count(distinct go.game_id)::int as games
			from ${gameOfficial} go
			join ${official} o on o.id = go.official_id
			where coalesce(o.group_id, o.id) in ${pids}
				and go.game_id in (select game_id from ${gameOfficial} where official_id in ${myIds})
			group by 1
		`) as unknown as Promise<Record<string, unknown>[]>,
		db.execute(sql`
			select coalesce(o.group_id, o.id) as pid, g.id as game_id, g.starts_at, go.role,
				g.home_team_name, g.away_team_name, c.name as competition,
				v.name as venue_name, v.city,
				coalesce(f.lat, v.lat) as lat, coalesce(f.lon, v.lon) as lon
			from ${gameOfficial} go
			join ${official} o on o.id = go.official_id
			join ${game} g on g.id = go.game_id
			left join ${competition} c on c.id = g.competition_id
			left join ${venue} v on v.id = g.venue_id
			left join ${appVenueFix} f on f.venue_id = v.id
			where g.scheduled_date = ${target.date}
				and g.id <> ${target.id}
				and coalesce(o.group_id, o.id) in ${pids}
			order by g.starts_at nulls last
		`) as unknown as Promise<Record<string, unknown>[]>
	]);
	const nameOf = new Map(
		names.map((r) => [
			num(r.pid),
			[str(r.first_name), str(r.last_name)].filter(Boolean).join(' ') || 'Rozhodčí'
		])
	);
	const togetherOf = new Map(together.map((r) => [num(r.pid), num(r.games)]));
	const dayOf = new Map<number, DayGame[]>();
	for (const r of day) {
		const list = dayOf.get(num(r.pid)) ?? [];
		if (!list.some((g) => g.gameId === num(r.game_id))) {
			list.push({
				gameId: num(r.game_id),
				startsAt: r.starts_at === null ? null : new Date(r.starts_at as string | Date),
				role: String(r.role),
				homeTeam: str(r.home_team_name),
				awayTeam: str(r.away_team_name),
				competition: str(r.competition),
				venue: {
					name: str(r.venue_name),
					city: str(r.city),
					lat: r.lat === null ? null : Number(r.lat),
					lon: r.lon === null ? null : Number(r.lon)
				}
			});
		}
		dayOf.set(num(r.pid), list);
	}
	return activity.map((r) => ({
		officialId: num(r.official_id),
		name: nameOf.get(num(r.pid)) ?? 'Rozhodčí',
		games: num(r.games),
		sameWeekday: num(r.same_weekday),
		sameCompetition: num(r.same_competition),
		together: togetherOf.get(num(r.pid)) ?? 0,
		lastGame: str(r.last_game),
		dayGames: dayOf.get(num(r.pid)) ?? []
	}));
}

/** How one of the colleague's games that day sits next to the game to hand over. */
export interface Fit {
	game: DayGame;
	/** their game is before ours */
	before: boolean;
	/** end of the earlier game */
	endsAt: Date;
	travelMinutes: number;
	/** travel was estimated (a hall without position, or no route) */
	travelEstimated: boolean;
	/** minutes to spare after getting there half an hour before the later game */
	reserveMinutes: number;
}

/** Spare minutes between two games: the earlier one ends, travel, be there 30 min before the later. */
export function reserveBetween(
	earlier: { start: Date; minutes: number },
	later: { start: Date },
	travelMinutes: number
): number {
	const end = earlier.start.getTime() + earlier.minutes * MINUTE;
	return Math.floor((later.start.getTime() - end) / MINUTE - travelMinutes - ARRIVAL_MINUTES);
}

export interface Sorted {
	/** have a game that day and can make ours: shown on top, in red */
	alsoPlaying: (Candidate & { fits: Fit[] })[];
	/** a game that day at an unknown time: may or may not work */
	unknownTime: Candidate[];
	/** no published game that day */
	free: Candidate[];
	/** left out: their game clashes */
	clashing: number;
}

const byHabit = (a: Candidate, b: Candidate) =>
	b.sameWeekday - a.sameWeekday ||
	b.sameCompetition - a.sameCompetition ||
	b.games - a.games ||
	b.together - a.together ||
	a.name.localeCompare(b.name, 'cs');

const point = (h: Hall): Point | null =>
	h.lat !== null && h.lon !== null ? { lat: h.lat, lon: h.lon } : null;

/**
 * Splits the colleagues by their day. Travel between halls is routed only when the games are far
 * enough apart to matter, so a busy evening costs few route lookups (they are cached anyway).
 */
export async function sortCandidates(
	maps: Pick<MapProvider, 'route'>,
	target: ReplacementGame,
	candidates: Candidate[]
): Promise<Sorted> {
	const out: Sorted = { alsoPlaying: [], unknownTime: [], free: [], clashing: 0 };
	const ours = target.startsAt
		? { start: target.startsAt, minutes: gameMinutes(target.venue.city) }
		: null;
	for (const c of candidates) {
		if (c.dayGames.length === 0) {
			out.free.push(c);
			continue;
		}
		if (!ours || c.dayGames.some((g) => g.startsAt === null)) {
			out.unknownTime.push(c);
			continue;
		}
		const fits: Fit[] = [];
		let clash = false;
		for (const g of c.dayGames) {
			const theirs = { start: g.startsAt as Date, minutes: gameMinutes(g.venue.city) };
			const before = theirs.start.getTime() < ours.start.getTime();
			const [earlier, later] = before ? [theirs, ours] : [ours, theirs];
			// without any travel it would not work: no need to look up the route
			if (reserveBetween(earlier, later, 0) < 0) {
				clash = true;
				break;
			}
			const from = point(before ? g.venue : target.venue);
			const to = point(before ? target.venue : g.venue);
			let travelMinutes = UNKNOWN_TRAVEL_MINUTES;
			let travelEstimated = true;
			if (from && to) {
				const route = await maps.route(from, to);
				travelMinutes = Math.ceil(route.seconds / 60);
				travelEstimated = route.approximate;
			}
			const reserveMinutes = reserveBetween(earlier, later, travelMinutes);
			if (reserveMinutes < 0) {
				clash = true;
				break;
			}
			fits.push({
				game: g,
				before,
				endsAt: new Date(earlier.start.getTime() + earlier.minutes * MINUTE),
				travelMinutes,
				travelEstimated,
				reserveMinutes
			});
		}
		if (clash) out.clashing++;
		else out.alsoPlaying.push({ ...c, fits });
	}
	out.alsoPlaying.sort(byHabit);
	out.unknownTime.sort(byHabit);
	out.free.sort(byHabit);
	return out;
}
