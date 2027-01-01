import { DrizzleQueryError } from 'drizzle-orm/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUDIT_EVENTS, REDACTED, errorMessage, errorStack, log, redactFields } from './log';
import { runWithRequestContext } from './security/request-context';

function captured(spy: ReturnType<typeof vi.spyOn>) {
	return spy.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])));
}

afterEach(() => vi.restoreAllMocks());

describe('redactFields', () => {
	it('never lets credentials, addresses, e-mails or form contents through', () => {
		expect(
			redactFields({
				token: 'abc',
				calendarToken: 'abc',
				cookie: 'cbf_session=x',
				code: '4/0Ab',
				state: 's',
				verifier: 'v',
				apiKey: 'k',
				homeAddress: 'Vinohradská 1',
				address: 'x',
				email: 'a@b.cz',
				form: { a: 1 },
				userId: 5,
				hasCode: true,
				status: 403,
				err: 'boom'
			})
		).toEqual({
			token: REDACTED,
			calendarToken: REDACTED,
			cookie: REDACTED,
			code: REDACTED,
			state: REDACTED,
			verifier: REDACTED,
			apiKey: REDACTED,
			homeAddress: REDACTED,
			address: REDACTED,
			email: REDACTED,
			form: REDACTED,
			userId: 5,
			hasCode: true,
			status: 403,
			err: 'boom'
		});
	});

	it('applies to every log line', () => {
		const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
		log.info('x', { token: 'secret-token', n: 1 });
		const [line] = captured(spy);
		expect(line).toMatchObject({ msg: 'x', token: REDACTED, n: 1 });
		expect(JSON.stringify(line)).not.toContain('secret-token');
	});
});

describe('log.audit', () => {
	it('adds the stable event name, the IP, the user and the route of the request', () => {
		const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
		runWithRequestContext(
			{
				method: 'POST',
				path: '/profile',
				route: '/profile',
				ip: '203.0.113.7',
				userId: 42,
				logged: new Set()
			},
			() => log.audit('calendar.disabled')
		);
		expect(captured(spy)).toEqual([
			expect.objectContaining({
				level: 'info',
				msg: 'calendar.disabled',
				event: 'calendar.disabled',
				ip: '203.0.113.7',
				userId: 42,
				route: '/profile'
			})
		]);
	});

	it('keeps an older message and logs warnings to stderr', () => {
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		log.audit(
			'auth.login_failed',
			{ reason: 'bad_state' },
			{ level: 'warn', msg: 'google sign-in: bad state' }
		);
		expect(captured(spy)).toEqual([
			expect.objectContaining({
				level: 'warn',
				msg: 'google sign-in: bad state',
				event: 'auth.login_failed'
			})
		]);
	});

	it('has unique event names', () => {
		expect(new Set(AUDIT_EVENTS).size).toBe(AUDIT_EVENTS.length);
		for (const e of AUDIT_EVENTS) expect(e).toMatch(/^[a-z_]+\.[a-z_]+$/);
	});
});

/** What postgres.js throws: quoted input in the message, the values again in `detail`. */
function postgresError(message: string, fields: Record<string, string>) {
	return Object.assign(new Error(message), { name: 'PostgresError', severity: 'ERROR', ...fields });
}

describe('errorMessage / errorStack', () => {
	const token = 'Zx9sR2v7QmL0pT4yW8nB1cD5fG3hJ6kE0aS2dF4gH6j';

	it('drops the bound parameters Drizzle puts into its message', () => {
		const cause = postgresError('invalid input syntax for type integer: "Vinohradská 12"', {
			code: '22P02',
			detail: `Key (calendar_token)=(${token})`
		});
		const err = new DrizzleQueryError(
			'select "id" from "app"."user" where "calendar_token" = $1',
			[token],
			cause
		);
		const text = errorStack(err);
		expect(text).toContain(
			'Failed query: select "id" from "app"."user" where "calendar_token" = $1'
		);
		expect(text).toContain('PostgresError 22P02: invalid input syntax for type integer: "…"');
		expect(text).toMatch(/\n\s+at /);
		expect(text).not.toContain(token);
		expect(text).not.toContain('Vinohradská');
		expect(text).not.toContain('params');
	});

	it('names the constraint, never the duplicate value', () => {
		const err = postgresError(
			'duplicate key value violates unique constraint "user_email_unique"',
			{
				code: '23505',
				table_name: 'user',
				constraint_name: 'user_email_unique',
				detail: 'Key (email)=(someone@example.cz) already exists.'
			}
		);
		expect(errorMessage(err)).toBe(
			'PostgresError 23505: duplicate key value violates unique constraint "…" (table user, constraint user_email_unique)'
		);
	});

	it('keeps ordinary messages', () => {
		expect(errorMessage(new Error('Mapy.com /v1/geocode: HTTP 503'))).toBe(
			'Mapy.com /v1/geocode: HTTP 503'
		);
		expect(errorMessage('plain')).toBe('plain');
		expect(errorStack(new TypeError('x is undefined'))).toMatch(
			/^TypeError: x is undefined\n\s+at /
		);
	});
});
