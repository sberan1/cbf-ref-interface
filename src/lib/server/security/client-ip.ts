/**
 * The client IP (ADR 0011). adapter-node reads it from `ADDRESS_HEADER` / `XFF_DEPTH` (set in the
 * image: the rightmost X-Forwarded-For address, the one Nginx Proxy Manager appended), so a value
 * the client puts into the header is never used. Without the header (Docker healthcheck, a request
 * straight to the container port) adapter-node throws; that request counts as `unknown`.
 */
export const UNKNOWN_IP = 'unknown';

export function clientIp(getClientAddress: () => string): string {
	let raw: string;
	try {
		raw = getClientAddress();
	} catch {
		return UNKNOWN_IP;
	}
	return normalizeIp(raw);
}

export function normalizeIp(raw: string | undefined | null): string {
	const ip = (raw ?? '').trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
	// an address is short and has no spaces; anything else is not an address
	if (!ip || ip.length > 45 || /\s/.test(ip)) return UNKNOWN_IP;
	return ip;
}
