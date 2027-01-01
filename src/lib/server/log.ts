/**
 * JSON-lines logger shared by the web app, the sync worker and the scheduler. Docker ships stdout
 * and stderr to Graylog over GELF, where the JSON extractor turns the keys into fields (ADR 0009).
 * Security and audit events carry a stable `event` name plus the client IP and user (ADR 0012).
 */
import { auditEvents, logMessages, prime, reasonLabel } from './metrics';
import { requestContext } from './security/request-context';

type Level = 'debug' | 'info' | 'warn' | 'error';

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Field names whose values never reach the logs: credentials (session and calendar tokens,
 * cookies, the OAuth code, state and verifier, API keys) and personal data (home addresses,
 * e-mails, form contents). A safety net: callers should not pass them in the first place.
 */
const SECRET_FIELD =
	/token|cookie|secret|password|authorization|verifier|api_?key|address|e-?mail|^(code|state|form|formData|body)$/i;

export const REDACTED = '[redacted]';

export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(fields)) {
		out[key] = SECRET_FIELD.test(key) && value != null && value !== '' ? REDACTED : value;
	}
	return out;
}

function write(level: Level, msg: string, fields?: Record<string, unknown>) {
	// read on every call: the CLI loads .env after this module is imported
	const threshold = order[process.env.LOG_LEVEL as Level] ?? order.info;
	if (order[level] < threshold) return;
	logMessages.inc({ level });
	const line = JSON.stringify({
		t: new Date().toISOString(),
		level,
		msg,
		...(fields && redactFields(fields))
	});
	if (level === 'error' || level === 'warn') console.error(line);
	else console.log(line);
}

/**
 * Stable names of security and audit events (Graylog field `app_event`). Never rename one:
 * saved searches and alerts match on them. Add new names instead.
 */
export const AUDIT_EVENTS = [
	'auth.login',
	'auth.login_failed',
	'auth.logout',
	'auth.logout_all',
	'authz.denied',
	'ratelimit.exceeded',
	'pairing.requested',
	'account.reviewed',
	'profile.home_changed',
	'profile.place_saved',
	'profile.place_deleted',
	'calendar.enabled',
	'calendar.rotated',
	'calendar.disabled',
	'calendar.token_invalid',
	'own_game.saved',
	'own_game.deleted',
	'trip.saved',
	'trip.reset',
	'venue.fixed',
	'venue.fix_removed',
	'session.cleanup',
	'csp.violation',
	'error.unhandled'
] as const;

export type AuditEvent = (typeof AUDIT_EVENTS)[number];

/** Stable `reason` values of events that carry one (Graylog `app_reason`, metrics label). */
export const AUDIT_REASONS: Partial<Record<AuditEvent, readonly string[]>> = {
	'auth.login_failed': ['bad_state', 'google', 'email', 'conflict'],
	'authz.denied': ['anonymous', 'pending', 'rejected', 'unpaired', 'not_admin']
};

prime(
	logMessages,
	(Object.keys(order) as Level[]).map((level) => ({ level }))
);
prime(auditEvents, [
	...AUDIT_EVENTS.filter((event) => !AUDIT_REASONS[event]).map((event) => ({ event, reason: '' })),
	...Object.entries(AUDIT_REASONS).flatMap(([event, reasons]) =>
		(reasons ?? []).map((reason) => ({ event, reason }))
	)
]);

/** IP, user and route of the current web request (nothing in the worker and the CLI). */
function requestFields(): Record<string, unknown> {
	const ctx = requestContext();
	return ctx ? { ip: ctx.ip, userId: ctx.userId, route: ctx.route } : {};
}

export const log = {
	debug: (msg: string, fields?: Record<string, unknown>) => write('debug', msg, fields),
	info: (msg: string, fields?: Record<string, unknown>) => write('info', msg, fields),
	warn: (msg: string, fields?: Record<string, unknown>) => write('warn', msg, fields),
	error: (msg: string, fields?: Record<string, unknown>) => write('error', msg, fields),
	/**
	 * A security or audit event: `event` is its stable name, IP, user and route come from the
	 * current request. `msg` defaults to the event name; older events keep their message so that
	 * existing searches (`app_msg:"account review"`) keep working.
	 */
	audit: (
		event: AuditEvent,
		fields?: Record<string, unknown>,
		opts: { level?: Level; msg?: string } = {}
	) => {
		// counted for Grafana (ADR 0016) even when LOG_LEVEL hides the line
		auditEvents.inc({ event, reason: reasonLabel(fields?.reason) });
		write(opts.level ?? 'info', opts.msg ?? event, { event, ...requestFields(), ...fields });
	}
};

export type Logger = typeof log;

interface PostgresLikeError {
	code?: unknown;
	severity?: unknown;
	table_name?: unknown;
	column_name?: unknown;
	constraint_name?: unknown;
	routine?: unknown;
}

function isPostgresError(err: unknown): err is Error & PostgresLikeError {
	return (
		err instanceof Error && typeof (err as PostgresLikeError).code === 'string' && 'severity' in err
	);
}

function isQueryError(err: unknown): err is Error & { query: string; params: unknown } {
	return (
		err instanceof Error &&
		typeof (err as { query?: unknown }).query === 'string' &&
		'params' in err
	);
}

/** Postgres quotes offending input in its messages (`invalid input syntax …: "…"`). */
function redactQuoted(message: string): string {
	return message.replace(/"[^"]*"/g, '"…"').replace(/'[^']*'/g, "'…'");
}

function describePostgres(err: Error & PostgresLikeError): string {
	const where = [
		err.table_name && `table ${err.table_name}`,
		err.column_name && `column ${err.column_name}`,
		err.constraint_name && `constraint ${err.constraint_name}`
	]
		.filter(Boolean)
		.join(', ');
	// never `detail`: it repeats the values (`Key (email)=(…) already exists`)
	return `PostgresError ${err.code}: ${redactQuoted(err.message)}${where ? ` (${where})` : ''}`;
}

/**
 * One-line description of an error that is safe to log (ADR 0012). Drizzle puts the bound
 * parameters into its message (`Failed query: … params: …`), which may hold a calendar token,
 * an address or an e-mail: only the SQL with its placeholders is kept, and of the Postgres cause
 * its code, the table or constraint and the message without quoted values.
 */
export function errorMessage(err: unknown): string {
	if (isQueryError(err)) {
		const cause = (err as { cause?: unknown }).cause;
		const reason = cause === undefined ? '' : `; caused by ${errorMessage(cause)}`;
		return `Failed query: ${err.query.slice(0, 500)}${reason}`;
	}
	if (isPostgresError(err)) return describePostgres(err);
	if (err instanceof Error) return `${err.message}`.slice(0, 1000);
	return String(err).slice(0, 1000);
}

/** Like `errorMessage`, with the stack frames (the message lines of the stack are replaced). */
export function errorStack(err: unknown): string {
	if (!(err instanceof Error)) return errorMessage(err);
	const frames = (err.stack ?? '')
		.split('\n')
		.filter((line) => /^\s+at /.test(line))
		.slice(0, 20)
		.join('\n');
	const head = `${err.name}: ${errorMessage(err)}`;
	return frames ? `${head}\n${frames}` : head;
}
