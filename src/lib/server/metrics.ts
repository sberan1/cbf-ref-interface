/**
 * Prometheus metrics of the web app, the sync worker and the scheduler (ADR 0016). Every process
 * serves its own registry on METRICS_PORT, a port the reverse proxy never forwards; Prometheus in
 * the monitoring stack scrapes it, Grafana draws it.
 *
 * Labels stay bounded: route ids (not paths), endpoint keys, event names and reasons defined in
 * code. Never a user id, an IP, a token or a query string.
 */
import { createServer, type Server } from 'node:http';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });

// --- all processes ------------------------------------------------------------------------

export const logMessages = new Counter({
	name: 'log_messages_total',
	help: 'Log lines written, by level',
	labelNames: ['level'] as const,
	registers: [registry]
});

export const auditEvents = new Counter({
	name: 'audit_events_total',
	help: 'Security and audit events (ADR 0012) by stable name and, where given, reason',
	labelNames: ['event', 'reason'] as const,
	registers: [registry]
});

// --- web app ------------------------------------------------------------------------------

export const httpRequests = new Counter({
	name: 'http_requests_total',
	help: 'HTTP requests answered, by route id and status',
	labelNames: ['method', 'route', 'status'] as const,
	registers: [registry]
});

export const httpDuration = new Histogram({
	name: 'http_request_duration_seconds',
	help: 'Time to answer a request, by route id',
	labelNames: ['method', 'route'] as const,
	buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
	registers: [registry]
});

export const rateLimited = new Counter({
	name: 'ratelimit_exceeded_total',
	help: 'Requests refused with 429 (ADR 0011), by rule',
	labelNames: ['rule'] as const,
	registers: [registry]
});

export const rateLimiterKeys = new Gauge({
	name: 'ratelimit_tracked_keys',
	help: 'Buckets the in-memory rate limiter holds',
	registers: [registry]
});

export const externalRequests = new Counter({
	name: 'external_requests_total',
	help: 'Calls to outside APIs (Mapy.com, Google), by operation and outcome',
	labelNames: ['service', 'operation', 'outcome'] as const,
	registers: [registry]
});

export const externalDuration = new Histogram({
	name: 'external_request_duration_seconds',
	help: 'Duration of calls to outside APIs',
	labelNames: ['service', 'operation'] as const,
	buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
	registers: [registry]
});

// --- sync worker ----------------------------------------------------------------------------

export const cbfTasks = new Counter({
	name: 'cbf_tasks_total',
	help: 'Sync tasks handled by the worker, by queue, endpoint and outcome (ok, retry, dead, invalid)',
	labelNames: ['role', 'endpoint', 'outcome'] as const,
	registers: [registry]
});

export const cbfTaskDuration = new Histogram({
	name: 'cbf_task_duration_seconds',
	help: 'Time to handle one sync task, rate-limit waits included',
	labelNames: ['role', 'endpoint'] as const,
	buckets: [0.05, 0.25, 1, 2.5, 5, 10, 30, 60, 120],
	registers: [registry]
});

export const cbfApiRequests = new Counter({
	name: 'cbf_api_requests_total',
	help: 'Requests to the ČBF API, by endpoint and outcome (ok, not_found, blocked, server, client, timeout, network)',
	labelNames: ['endpoint', 'outcome'] as const,
	registers: [registry]
});

export const cbfApiDuration = new Histogram({
	name: 'cbf_api_request_duration_seconds',
	help: 'Duration of one ČBF API request, without the rate-limit wait',
	labelNames: ['endpoint'] as const,
	buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
	registers: [registry]
});

export const cbfApiBytes = new Counter({
	name: 'cbf_api_response_bytes_total',
	help: 'Bytes downloaded from the ČBF API',
	labelNames: ['endpoint'] as const,
	registers: [registry]
});

// --- scheduler ------------------------------------------------------------------------------

export const schedulerRuns = new Counter({
	name: 'cbf_scheduler_runs_total',
	help: 'Scheduler jobs run, by schedule (daily, window, sessions) and outcome',
	// not `job`: Prometheus sets that label to the scrape job
	labelNames: ['schedule', 'outcome'] as const,
	registers: [registry]
});

export const schedulerLastSuccess = new Gauge({
	name: 'cbf_scheduler_last_success_timestamp_seconds',
	help: 'When a scheduler job last succeeded (Unix time)',
	labelNames: ['schedule'] as const,
	registers: [registry]
});

export const schedulerEnqueued = new Counter({
	name: 'cbf_scheduler_enqueued_tasks_total',
	help: 'Fetch tasks the scheduler put into the queue, by schedule',
	labelNames: ['schedule'] as const,
	registers: [registry]
});

export const appAccounts = new Gauge({
	name: 'app_accounts',
	help: 'Accounts by status (pending = waiting for an admin), refreshed hourly by the scheduler',
	labelNames: ['status'] as const,
	registers: [registry]
});

export const appSessions = new Gauge({
	name: 'app_sessions_active',
	help: 'Valid sessions after the hourly cleanup',
	registers: [registry]
});

export const appCalendarFeeds = new Gauge({
	name: 'app_calendar_feeds_enabled',
	help: 'Accounts with the calendar feed switched on',
	registers: [registry]
});

// --- helpers --------------------------------------------------------------------------------

/**
 * Sets counters to 0 for label sets known in advance. A series that appears only with its first
 * event loses that event in `increase()` (no earlier sample), so the first login failure after a
 * restart would never reach an alert.
 */
export function prime<L extends string>(
	counter: Counter<L>,
	labelSets: Iterable<Partial<Record<L, string>>>
) {
	for (const labels of labelSets) counter.inc(labels, 0);
}

/** A reason label for audit events: short snake_case words from code, anything else dropped. */
export function reasonLabel(reason: unknown): string {
	return typeof reason === 'string' && /^[a-z_]{1,24}$/.test(reason) ? reason : '';
}

/**
 * Times an outside call; `fn` decides the outcome label from its result, a throw counts as
 * `error` (or `timeout`).
 */
export async function timeExternal<T>(
	service: string,
	operation: string,
	fn: () => Promise<T>,
	outcome: (result: T) => string = () => 'ok'
): Promise<T> {
	const end = externalDuration.startTimer({ service, operation });
	try {
		const result = await fn();
		externalRequests.inc({ service, operation, outcome: outcome(result) });
		return result;
	} catch (err) {
		const timeout = err instanceof Error && err.name === 'TimeoutError';
		externalRequests.inc({ service, operation, outcome: timeout ? 'timeout' : 'error' });
		throw err;
	} finally {
		end();
	}
}

/**
 * Serves the registry on `port` (all interfaces of the container: the Docker network of the
 * stack). Anything but GET /metrics is 404.
 */
export function startMetricsServer(port: number, onError: (err: Error) => void): Server {
	const server = createServer((req, res) => {
		if (req.method !== 'GET' || req.url?.split('?')[0] !== '/metrics') {
			res.writeHead(404).end();
			return;
		}
		registry.metrics().then(
			(body) => res.writeHead(200, { 'content-type': registry.contentType }).end(body),
			(err) => {
				onError(err);
				res.writeHead(500).end();
			}
		);
	});
	server.on('error', onError);
	server.listen(port);
	server.unref();
	return server;
}

/** METRICS_PORT as a port number, or null when metrics are off (local development). */
export function metricsPort(value = process.env.METRICS_PORT): number | null {
	const port = Number(value);
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}
