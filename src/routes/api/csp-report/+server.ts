import { log } from '#lib/server/log.ts';
import { parseCspReports } from '#lib/server/security/csp.ts';
import type { RequestHandler } from './$types';

/** Largest report body read; a browser's report is a few hundred bytes. */
const MAX_BODY = 16 * 1024;

/**
 * Violations of the report-only CSP (ADR 0014), sent by browsers as `application/csp-report` or
 * `application/reports+json`. Logged as `csp.violation` without query strings; rate limited in
 * `handle`. Always 204: a browser does nothing with the answer.
 */
export const POST: RequestHandler = async ({ request }) => {
	const text = (await request.text()).slice(0, MAX_BODY);
	for (const v of parseCspReports(text)) {
		log.audit('csp.violation', { ...v });
	}
	return new Response(null, { status: 204 });
};
