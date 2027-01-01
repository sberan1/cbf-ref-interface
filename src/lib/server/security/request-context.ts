/**
 * Per-request context for security logging (ADR 0012): `handle` runs the request inside it, so
 * guards and actions can log the client IP and user without passing the event around.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
	method: string;
	/** path as logged (the calendar token is hidden) */
	path: string;
	route: string | null;
	/** client IP (ADR 0011), `unknown` when the proxy header is missing */
	ip: string;
	userId: number | null;
	/** events already logged for this request: one denial line even when two guards refuse */
	logged: Set<string>;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
	return storage.run(ctx, fn);
}

/** The context of the current request; undefined in the worker, the CLI and unit tests. */
export function requestContext(): RequestContext | undefined {
	return storage.getStore();
}
