/**
 * Content-Security-Policy (ADR 0014), used by `sveltekit({ csp })` in vite.config.ts. SvelteKit
 * adds a nonce for its inline scripts on every rendered page.
 *
 * - Enforced now: only `frame-ancestors 'none'` (nobody frames this app, so nothing can break).
 * - Report-only: the rest. Browsers report what it would block to `/api/csp-report`, which logs
 *   `csp.violation`; once Graylog stays quiet, the directives move to the enforced policy.
 *
 * Verified sources: scripts, styles and images are all served by the app. Google avatars are
 * stored but not shown, Mapy.com is called from the server only (the UI just links to it),
 * the favicon may be inlined as a `data:` URL. Inline `style` attributes (the chart, app.html)
 * need `'unsafe-inline'` for styles, which SvelteKit then leaves without a nonce.
 */
import type { Config } from '@sveltejs/kit/vite';

export const CSP_REPORT_PATH = '/api/csp-report';

export const cspConfig: NonNullable<Config['csp']> = {
	mode: 'auto',
	directives: {
		'frame-ancestors': ['none']
	},
	reportOnly: {
		'default-src': ['self'],
		'script-src': ['self'],
		'style-src': ['self', 'unsafe-inline'],
		'img-src': ['self', 'data:'],
		'font-src': ['self'],
		'connect-src': ['self'],
		'form-action': ['self'],
		'base-uri': ['self'],
		'object-src': ['none'],
		'frame-ancestors': ['none'],
		'report-uri': [CSP_REPORT_PATH]
	}
};

export interface CspViolation {
	directive: string;
	/** `inline`, `eval`, `data` or the origin of the blocked resource (never its path or query) */
	blocked: string;
	/** path of the page, without the query string */
	page: string;
	/** script that caused it: origin and path, without the query string */
	source: string | null;
	line: number | null;
	disposition: string;
}

const MAX_REPORTS = 10;

/** Origin (or keyword) of a blocked URL: its path and query may carry personal data. */
function blockedTarget(value: unknown): string {
	const raw = typeof value === 'string' ? value : '';
	if (!raw) return 'unknown';
	if (/^(inline|eval|self|wasm-eval|trusted-types-\w+)$/.test(raw)) return raw;
	try {
		const url = new URL(raw);
		return url.protocol === 'http:' || url.protocol === 'https:'
			? url.origin
			: url.protocol.replace(/:$/, '');
	} catch {
		return raw.slice(0, 40);
	}
}

function pagePath(value: unknown): string {
	if (typeof value !== 'string' || !value) return 'unknown';
	try {
		const path = new URL(value).pathname;
		return path.startsWith('/calendar/') ? '/calendar/…' : path.slice(0, 200);
	} catch {
		return 'unknown';
	}
}

function sourceFile(value: unknown): string | null {
	if (typeof value !== 'string' || !value) return null;
	try {
		const url = new URL(value);
		return `${url.origin}${url.pathname}`.slice(0, 200);
	} catch {
		return value.slice(0, 40);
	}
}

function str(value: unknown, fallback: string): string {
	return typeof value === 'string' && value ? value.slice(0, 80) : fallback;
}

function fromBody(body: Record<string, unknown>): CspViolation {
	// CSP level 2 (`application/csp-report`) uses dashed names, the Reporting API camelCase
	return {
		directive: str(
			body.effectiveDirective ?? body['effective-directive'] ?? body['violated-directive'],
			'unknown'
		).split(' ')[0],
		blocked: blockedTarget(body.blockedURL ?? body['blocked-uri']),
		page: pagePath(body.documentURL ?? body['document-uri']),
		source: sourceFile(body.sourceFile ?? body['source-file']),
		line: Number(body.lineNumber ?? body['line-number']) || null,
		disposition: str(body.disposition, 'report')
	};
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/** Violations in a report body, in either format; anything else gives an empty list. */
export function parseCspReports(text: string): CspViolation[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return [];
	}
	if (isObject(data) && isObject(data['csp-report'])) return [fromBody(data['csp-report'])];
	if (Array.isArray(data)) {
		return data
			.filter((r) => isObject(r) && r.type === 'csp-violation' && isObject(r.body))
			.slice(0, MAX_REPORTS)
			.map((r) => fromBody((r as { body: Record<string, unknown> }).body));
	}
	return [];
}
