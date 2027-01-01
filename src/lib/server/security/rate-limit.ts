/**
 * Limits on incoming requests (ADR 0011): token buckets in the memory of the one app instance,
 * checked in `handle` before the route runs. A restart or a deploy empties them, which is fine
 * for limits meant to stop floods and guessing, not to meter usage.
 */
import { createHash } from 'node:crypto';

const MINUTE = 60_000;

export interface RateRule {
	name: string;
	/** requests allowed in a burst, refilled evenly over `windowMs` */
	limit: number;
	windowMs: number;
}

/** The limits; a bucket of `limit` requests refills fully over `windowMs`. */
export const RATE_RULES = {
	/** starting a Google sign-in, per IP */
	login: { name: 'login', limit: 10, windowMs: 10 * MINUTE },
	/** Google's redirect back, per IP */
	callback: { name: 'callback', limit: 10, windowMs: 10 * MINUTE },
	/** address suggestions while typing (Mapy.com credits), per user */
	geo: { name: 'geo', limit: 60, windowMs: MINUTE },
	/** calendar feed, per token: calendar apps poll every few minutes to hours */
	calendarToken: { name: 'calendar-token', limit: 20, windowMs: 15 * MINUTE },
	/** calendar feed, per IP (guessing tokens, floods of 404s) */
	calendarIp: { name: 'calendar-ip', limit: 120, windowMs: 15 * MINUTE },
	/** every form action (POST), per user or per IP when signed out */
	write: { name: 'write', limit: 30, windowMs: MINUTE },
	/** "Spočítat nevyplněné dny": dozens of Mapy.com routes at once, per user */
	heavy: { name: 'heavy', limit: 5, windowMs: 10 * MINUTE },
	/** CSP violation reports from browsers, per IP */
	csp: { name: 'csp', limit: 30, windowMs: MINUTE }
} as const satisfies Record<string, RateRule>;

export type RateResult = { ok: true } | { ok: false; retryAfter: number };

interface Bucket {
	tokens: number;
	updated: number;
	rule: RateRule;
}

export class RateLimiter {
	readonly #buckets = new Map<string, Bucket>();
	#lastSweep = 0;

	constructor(
		private readonly now: () => number = Date.now,
		private readonly maxKeys = 50_000
	) {}

	/** Takes one request from the bucket of `rule` and `key`; `retryAfter` is in seconds. */
	take(rule: RateRule, key: string): RateResult {
		const now = this.now();
		this.#sweep(now);
		const id = `${rule.name}:${key}`;
		const perMs = rule.limit / rule.windowMs;
		const bucket = this.#buckets.get(id);
		const tokens = bucket
			? Math.min(rule.limit, bucket.tokens + (now - bucket.updated) * perMs)
			: rule.limit;
		// re-insert: the map's order is then least recently used first
		this.#buckets.delete(id);
		if (tokens < 1) {
			this.#buckets.set(id, { tokens, updated: now, rule });
			return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) };
		}
		this.#buckets.set(id, { tokens: tokens - 1, updated: now, rule });
		return { ok: true };
	}

	get size(): number {
		return this.#buckets.size;
	}

	/** Drops refilled buckets once a minute, and the oldest ones beyond `maxKeys`. */
	#sweep(now: number) {
		if (now - this.#lastSweep < MINUTE && this.#buckets.size < this.maxKeys) return;
		this.#lastSweep = now;
		for (const [id, b] of this.#buckets) {
			if (b.tokens + ((now - b.updated) * b.rule.limit) / b.rule.windowMs >= b.rule.limit) {
				this.#buckets.delete(id);
			}
		}
		let excess = this.#buckets.size - this.maxKeys + 1;
		for (const id of this.#buckets.keys()) {
			if (excess-- <= 0) break;
			this.#buckets.delete(id);
		}
	}
}

export interface LimitedRequest {
	method: string;
	routeId: string | null;
	/** name of the form action (`?/autofill`), null for the default action or a GET */
	action: string | null;
	userId: number | null;
	ip: string;
	params: Partial<Record<string, string>>;
}

export interface RateCheck {
	rule: RateRule;
	key: string;
}

/** The calendar token must not sit in memory as a key: a short hash identifies it enough. */
const tokenKey = (token: string) =>
	`token:${createHash('sha256').update(token).digest('hex').slice(0, 24)}`;

/** The buckets a request draws from; an empty list means no limit. */
export function rateChecks(req: LimitedRequest): RateCheck[] {
	const ip = `ip:${req.ip}`;
	const who = req.userId === null ? ip : `user:${req.userId}`;
	if (req.method === 'GET' || req.method === 'HEAD') {
		switch (req.routeId) {
			case '/login/google':
				return [{ rule: RATE_RULES.login, key: ip }];
			case '/login/google/callback':
				return [{ rule: RATE_RULES.callback, key: ip }];
			case '/api/geo/suggest':
				return [{ rule: RATE_RULES.geo, key: who }];
			case '/calendar/[token].ics':
				return [
					{ rule: RATE_RULES.calendarIp, key: ip },
					{ rule: RATE_RULES.calendarToken, key: tokenKey(req.params.token ?? '') }
				];
			default:
				return [];
		}
	}
	if (req.routeId === '/api/csp-report') return [{ rule: RATE_RULES.csp, key: ip }];
	const checks: RateCheck[] = [{ rule: RATE_RULES.write, key: who }];
	if (req.routeId === '/trips' && req.action === 'autofill') {
		checks.push({ rule: RATE_RULES.heavy, key: who });
	}
	return checks;
}

/** `?/autofill` → `autofill`; null for the default action and for other query strings. */
export function actionName(url: URL): string | null {
	if (!url.search.startsWith('?/')) return null;
	return decodeURIComponent(url.search.slice(2).split('&')[0]) || null;
}

export const TOO_MANY_MESSAGE = 'Příliš mnoho požadavků. Zkus to prosím za chvíli znovu.';

/**
 * The 429 answer. A form sent by `use:enhance` expects an action result, which SvelteKit shows
 * on the error page; the address API answers JSON; everything else plain text.
 */
export function tooManyRequests(
	req: { method: string; path: string; headers: Headers },
	retryAfter: number
): Response {
	const headers = new Headers({
		'retry-after': String(retryAfter),
		'cache-control': 'no-store'
	});
	const message = `${TOO_MANY_MESSAGE} (za ${retryAfter} s)`;
	if (req.method === 'POST' && req.headers.get('x-sveltekit-action') === 'true') {
		headers.set('content-type', 'application/json');
		return new Response(JSON.stringify({ type: 'error', error: { message } }), {
			status: 429,
			headers
		});
	}
	if (req.path.startsWith('/api/')) {
		headers.set('content-type', 'application/json');
		return new Response(JSON.stringify({ error: message }), { status: 429, headers });
	}
	headers.set('content-type', 'text/plain; charset=utf-8');
	return new Response(message, { status: 429, headers });
}
