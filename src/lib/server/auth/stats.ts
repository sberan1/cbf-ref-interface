/** Account and session counts for the monitoring gauges (ADR 0016), refreshed by the scheduler. */
import { count, gt, isNotNull, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { appSession, appUser } from '../db/schema';

/** `waiting`: pending with a pairing request (an admin should act); `new`: signed in only. */
export type AccountState = 'approved' | 'rejected' | 'waiting' | 'new';

export interface AccountStats {
	accounts: Record<AccountState, number>;
	sessions: number;
	calendarFeeds: number;
}

export async function accountStats(db: DbOrTx, now = new Date()): Promise<AccountStats> {
	const state = sql<AccountState>`case
		when ${appUser.status} = 'approved' then 'approved'
		when ${appUser.status} = 'rejected' then 'rejected'
		when ${appUser.requestedOfficialId} is not null then 'waiting'
		else 'new' end`;
	const rows = await db.select({ state, n: count() }).from(appUser).groupBy(state);
	const accounts: Record<AccountState, number> = { approved: 0, rejected: 0, waiting: 0, new: 0 };
	for (const r of rows) accounts[r.state] = r.n;
	const [sessions] = await db
		.select({ n: count() })
		.from(appSession)
		.where(gt(appSession.expiresAt, now));
	const [feeds] = await db
		.select({ n: count() })
		.from(appUser)
		.where(isNotNull(appUser.calendarToken));
	return { accounts, sessions: sessions?.n ?? 0, calendarFeeds: feeds?.n ?? 0 };
}
