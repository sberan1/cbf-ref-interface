/**
 * Security headers on every response (ADR 0014). The Content-Security-Policy itself comes from
 * SvelteKit (`csp` in vite.config.ts, nonces per page); these are the headers it does not set.
 */

/** one year; only the app's own host (no includeSubDomains, no preload list) */
export const HSTS = 'max-age=31536000';

export const SECURITY_HEADERS: Record<string, string> = {
	'x-content-type-options': 'nosniff',
	// the CSP's frame-ancestors 'none' does the same in current browsers
	'x-frame-options': 'DENY',
	// the app's URLs (the calendar token in /profile links included) never leave the site
	'referrer-policy': 'same-origin'
};

/**
 * Adds the headers the response lacks. HSTS only over HTTPS (the scheme comes from
 * X-Forwarded-Proto of the proxy): a browser ignores it on plain HTTP anyway, and local
 * development must keep working on http://localhost.
 */
export function withSecurityHeaders(response: Response, https: boolean): Response {
	const wanted: Record<string, string> = https
		? { ...SECURITY_HEADERS, 'strict-transport-security': HSTS }
		: SECURITY_HEADERS;
	try {
		for (const [name, value] of Object.entries(wanted)) {
			if (!response.headers.has(name)) response.headers.set(name, value);
		}
		return response;
	} catch {
		// immutable headers (e.g. Response.redirect): copy the response
		const copy = new Response(response.body, response);
		for (const [name, value] of Object.entries(wanted)) {
			if (!copy.headers.has(name)) copy.headers.set(name, value);
		}
		return copy;
	}
}
