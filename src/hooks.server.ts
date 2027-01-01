import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import {
	SESSION_COOKIE,
	deleteSessionCookie,
	setSessionCookie,
	validateSessionToken
} from '#lib/server/auth/session.ts';
import { ADMIN_EMAILS } from '$app/env/private';
import { parseAdminEmails } from '#lib/server/auth/accounts.ts';
import { getDb } from '#lib/server/db/index.ts';
import { errorMessage, errorStack, log } from '#lib/server/log.ts';
import {
	httpDuration,
	httpRequests,
	metricsPort,
	prime,
	rateLimited,
	rateLimiterKeys,
	startMetricsServer
} from '#lib/server/metrics.ts';
import { clientIp } from '#lib/server/security/client-ip.ts';
import { withSecurityHeaders } from '#lib/server/security/headers.ts';
import {
	RATE_RULES,
	RateLimiter,
	actionName,
	rateChecks,
	tooManyRequests
} from '#lib/server/security/rate-limit.ts';
import {
	runWithRequestContext,
	type RequestContext
} from '#lib/server/security/request-context.ts';

/** Requests not worth a log line: Docker healthchecks and hashed static assets. */
const quiet = (path: string) => path === '/healthz' || path.startsWith('/_app/');

/** The calendar feed URL carries its secret (PDR 0006), which must not end up in the logs. */
const logPath = (path: string) => (path.startsWith('/calendar/') ? '/calendar/…' : path);

/** One instance of the app (ADR 0011): the buckets live in its memory. */
const limiter = new RateLimiter();
prime(
	rateLimited,
	Object.values(RATE_RULES).map((r) => ({ rule: r.name }))
);

/** Metrics label: the usual methods, anything else lumped together (bounded cardinality). */
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const methodLabel = (method: string) => (METHODS.has(method) ? method : 'other');

/** Prometheus metrics on METRICS_PORT, a port the reverse proxy never forwards (ADR 0016). */
export const init: ServerInit = () => {
	const port = metricsPort();
	if (port === null) return;
	startMetricsServer(port, (err) => log.error('metrics server failed', { err: errorMessage(err) }));
	log.info('metrics server started', { port });
};

export const handle: Handle = async ({ event, resolve }) => {
	const started = performance.now();
	event.locals.user = null;
	event.locals.session = null;
	const ctx: RequestContext = {
		method: event.request.method,
		path: logPath(event.url.pathname),
		route: event.route.id,
		ip: quiet(event.url.pathname) ? 'unknown' : clientIp(() => event.getClientAddress()),
		userId: null,
		logged: new Set()
	};

	return runWithRequestContext(ctx, async () => {
		const token = event.cookies.get(SESSION_COOKIE);
		if (token) {
			const result = await validateSessionToken(getDb(), token);
			if (result) {
				// the role follows ADMIN_EMAILS on every request, not only at the last sign-in
				event.locals.user = {
					...result.user,
					role: parseAdminEmails(ADMIN_EMAILS).has(result.user.email.toLowerCase())
						? 'admin'
						: 'user'
				};
				event.locals.session = result.session;
				ctx.userId = result.user.id;
				if (result.renewed) setSessionCookie(event.cookies, token, result.session.expiresAt);
			} else {
				deleteSessionCookie(event.cookies);
			}
		}

		let response: Response | undefined;
		for (const check of rateChecks({
			method: event.request.method,
			routeId: event.route.id,
			action: actionName(event.url),
			userId: ctx.userId,
			ip: ctx.ip,
			params: event.params
		})) {
			const result = limiter.take(check.rule, check.key);
			if (!result.ok) {
				rateLimited.inc({ rule: check.rule.name });
				log.audit(
					'ratelimit.exceeded',
					{
						rule: check.rule.name,
						method: ctx.method,
						path: ctx.path,
						retryAfter: result.retryAfter
					},
					{ level: 'warn' }
				);
				response = tooManyRequests(
					{
						method: event.request.method,
						path: event.url.pathname,
						headers: event.request.headers
					},
					result.retryAfter
				);
				break;
			}
		}
		response ??= await resolve(event);
		response = withSecurityHeaders(response, event.url.protocol === 'https:');

		const labels = { method: methodLabel(ctx.method), route: event.route.id ?? 'unmatched' };
		httpRequests.inc({ ...labels, status: String(response.status) });
		httpDuration.observe(labels, (performance.now() - started) / 1000);
		rateLimiterKeys.set(limiter.size);

		if (!quiet(event.url.pathname)) {
			log.info('request', {
				method: ctx.method,
				path: ctx.path,
				route: event.route.id,
				status: response.status,
				ms: Math.round(performance.now() - started),
				userId: ctx.userId
			});
		}
		return response;
	});
};

export const handleError: HandleServerError = ({ kind, error, event }) => {
	if (kind === 'unknown') {
		// errorStack drops the query parameters Drizzle puts into its messages (ADR 0012)
		log.audit(
			'error.unhandled',
			{
				method: event.request.method,
				path: logPath(event.url.pathname),
				route: event.route.id,
				userId: event.locals.user?.id ?? null,
				err: errorStack(error)
			},
			{ level: 'error', msg: 'unhandled error' }
		);
	}
};
