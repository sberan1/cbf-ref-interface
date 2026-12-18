import { describe, expect, it } from 'vitest';
import type { Point, RouteResult } from '../travel/mapy';
import {
	gameMinutes,
	reserveBetween,
	sortCandidates,
	type Candidate,
	type DayGame,
	type Hall,
	type ReplacementGame
} from './replacement';

const strahov = { name: 'Hala Strahov', city: 'Praha 6', lat: 50.08, lon: 14.39 };
const vysehrad = { name: 'Sokolovna Vyšehrad', city: 'Praha 2', lat: 50.07, lon: 14.41 };
const kladno = { name: 'Sportovní hala Kladno', city: 'Kladno', lat: 50.15, lon: 14.1 };

// Thursday 11. 12. 2026, 20:00 in Prague (CET, UTC+1)
const target: ReplacementGame = {
	id: 1,
	startsAt: new Date('2026-12-11T19:00:00Z'),
	date: '2026-12-11',
	homeTeam: 'Kačeři A',
	awayTeam: 'Sokol Pražský B',
	competition: 'Pohár mužů PBS',
	category: 'muži',
	areaId: 1,
	venue: vysehrad,
	role: 'referee2'
};

const dayGame = (id: number, startsAt: string | null, venue: Hall = strahov): DayGame => ({
	gameId: id,
	startsAt: startsAt ? new Date(startsAt) : null,
	role: 'referee1',
	homeTeam: 'Domácí',
	awayTeam: 'Hosté',
	competition: 'Přebor A',
	venue
});

const candidate = (name: string, sameWeekday: number, dayGames: DayGame[] = []): Candidate => ({
	officialId: sameWeekday * 10,
	name,
	games: 20,
	sameWeekday,
	sameCompetition: 0,
	together: 0,
	lastGame: '2026-12-04',
	dayGames
});

/** 20 minutes between any two halls; remembers what was asked */
function fakeMaps() {
	const asked: [Point, Point][] = [];
	return {
		asked,
		async route(from: Point, to: Point): Promise<RouteResult> {
			asked.push([from, to]);
			return { meters: 8000, seconds: 20 * 60, approximate: false };
		}
	};
}

describe('replacement timing', () => {
	it('counts an hour and a half in Prague, two hours elsewhere', () => {
		expect(gameMinutes('Praha 2')).toBe(90);
		expect(gameMinutes('PRAHA')).toBe(90);
		expect(gameMinutes('Kladno')).toBe(120);
		expect(gameMinutes(null)).toBe(120);
	});

	it('leaves the reserve after the earlier game, the travel and arriving 30 min early', () => {
		// 17:00 + 90 min = 18:30, + 20 min travel, at the hall 19:30 for 20:00: 40 min to spare
		expect(
			reserveBetween(
				{ start: new Date('2026-12-11T16:00:00Z'), minutes: 90 },
				{ start: new Date('2026-12-11T19:00:00Z') },
				20
			)
		).toBe(40);
	});
});

describe('sortCandidates', () => {
	it('puts colleagues who can make it after their own game on top, leaves out clashes', async () => {
		const maps = fakeMaps();
		const sorted = await sortCandidates(maps, target, [
			candidate('Volný Málo', 2),
			candidate('Volný Často', 9),
			// 17:00 at Strahov: ends 18:30, 20 min across Prague, 40 min to spare
			candidate('Stihne Před', 5, [dayGame(11, '2026-12-11T16:00:00Z')]),
			// 19:00: still playing at 20:00
			candidate('Kryje Se', 7, [dayGame(12, '2026-12-11T18:00:00Z')]),
			// 22:00 after ours: ours ends 21:30, no time to get there half an hour early
			candidate('Potom Brzy', 4, [dayGame(13, '2026-12-11T21:00:00Z')]),
			// 23:00 after ours: 21:30 + 20 min + 30 min early = 22:20, 40 min to spare
			candidate('Potom Pozdě', 3, [dayGame(14, '2026-12-11T22:00:00Z')]),
			// 17:30 in Kladno counts two hours: 19:30, then 20 min, 30 min early: late
			candidate('Kladno', 6, [dayGame(15, '2026-12-11T16:30:00Z', kladno)]),
			candidate('Neznámý Čas', 8, [dayGame(16, null)])
		]);

		expect(sorted.free.map((c) => c.name)).toEqual(['Volný Často', 'Volný Málo']);
		expect(sorted.unknownTime.map((c) => c.name)).toEqual(['Neznámý Čas']);
		expect(sorted.clashing).toBe(3);
		expect(sorted.alsoPlaying.map((c) => c.name)).toEqual(['Stihne Před', 'Potom Pozdě']);
		const [before, after] = sorted.alsoPlaying.map((c) => c.fits[0]);
		expect(before).toMatchObject({ before: true, travelMinutes: 20, reserveMinutes: 40 });
		expect(before.endsAt.toISOString()).toBe('2026-12-11T17:30:00.000Z');
		expect(after).toMatchObject({ before: false, reserveMinutes: 40 });
		expect(after.endsAt.toISOString()).toBe('2026-12-11T20:30:00.000Z');
		// a game that overlaps ours needs no route lookup
		expect(maps.asked).toHaveLength(4);
	});

	it('estimates the travel when a hall has no position', async () => {
		const maps = fakeMaps();
		const sorted = await sortCandidates(maps, target, [
			candidate('Bez Polohy', 1, [
				dayGame(21, '2026-12-11T15:00:00Z', { name: 'Hala', city: 'Praha 4', lat: null, lon: null })
			])
		]);
		expect(maps.asked).toHaveLength(0);
		expect(sorted.alsoPlaying[0].fits[0]).toMatchObject({
			travelMinutes: 30,
			travelEstimated: true,
			// 16:00 + 90 min = 17:30, + 30 min travel = 18:00, at the hall by 19:30: 90 min to spare
			reserveMinutes: 90
		});
	});

	it('cannot judge the timing of a game without a start time', async () => {
		const sorted = await sortCandidates(fakeMaps(), { ...target, startsAt: null }, [
			candidate('Má Zápas', 1, [dayGame(31, '2026-12-11T16:00:00Z')]),
			candidate('Volný', 2)
		]);
		expect(sorted.unknownTime.map((c) => c.name)).toEqual(['Má Zápas']);
		expect(sorted.free.map((c) => c.name)).toEqual(['Volný']);
	});
});
