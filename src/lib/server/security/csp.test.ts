import { describe, expect, it } from 'vitest';
import { CSP_REPORT_PATH, cspConfig, parseCspReports } from './csp';

describe('cspConfig', () => {
	it('enforces frame-ancestors now and reports the rest', () => {
		expect(cspConfig.mode).toBe('auto');
		expect(cspConfig.directives).toEqual({ 'frame-ancestors': ['none'] });
		const report = cspConfig.reportOnly!;
		expect(report['report-uri']).toEqual([CSP_REPORT_PATH]);
		expect(report['script-src']).toEqual(['self']);
		expect(report['object-src']).toEqual(['none']);
		expect(report['frame-ancestors']).toEqual(['none']);
		// inline style attributes of the chart and app.html
		expect(report['style-src']).toContain('unsafe-inline');
		// no third-party origins: Google avatars are not shown, Mapy.com is server-side only
		const all = Object.values(report).flat();
		expect(all.some((s) => String(s).includes('google') || String(s).includes('mapy'))).toBe(false);
	});
});

describe('parseCspReports', () => {
	it('reads a CSP level 2 report, without query strings or paths of the blocked URL', () => {
		const [v] = parseCspReports(
			JSON.stringify({
				'csp-report': {
					'document-uri': 'https://ref.example.cz/trips/2026-11-14?x=secret',
					'violated-directive': 'script-src-elem',
					'effective-directive': 'script-src-elem',
					'blocked-uri': 'https://evil.example/steal.js?c=cookie',
					'source-file': 'https://ref.example.cz/_app/x.js?v=1',
					'line-number': 12,
					disposition: 'report'
				}
			})
		);
		expect(v).toEqual({
			directive: 'script-src-elem',
			blocked: 'https://evil.example',
			page: '/trips/2026-11-14',
			source: 'https://ref.example.cz/_app/x.js',
			line: 12,
			disposition: 'report'
		});
	});

	it('reads the Reporting API format and keywords like inline', () => {
		const list = parseCspReports(
			JSON.stringify([
				{
					type: 'csp-violation',
					body: {
						documentURL: 'https://ref.example.cz/calendar/abc.ics',
						effectiveDirective: 'style-src-attr',
						blockedURL: 'inline',
						disposition: 'report'
					}
				},
				{ type: 'deprecation', body: {} }
			])
		);
		expect(list).toEqual([
			{
				directive: 'style-src-attr',
				blocked: 'inline',
				page: '/calendar/…',
				source: null,
				line: null,
				disposition: 'report'
			}
		]);
	});

	it('ignores anything that is not a report', () => {
		expect(parseCspReports('not json')).toEqual([]);
		expect(parseCspReports('{"a":1}')).toEqual([]);
		expect(
			parseCspReports(JSON.stringify(Array(50).fill({ type: 'csp-violation', body: {} })))
		).toHaveLength(10);
	});
});
