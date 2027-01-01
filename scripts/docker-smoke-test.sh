#!/bin/sh
# Boots a built image against a throwaway Postgres and checks what a deploy relies on:
# migrations (twice, idempotent), /healthz, the login page behind a TLS proxy, the CSRF origin
# check, the bundled CLI, security headers and CSP, rate limits keyed on the proxy's client IP
# and the metrics port. Usage: scripts/docker-smoke-test.sh <image>
set -eu

image="$1"
name="cbf-smoke-$$"
url="postgres://cbf:cbf@$name-db:5432/cbf"

cleanup() {
	status=$?
	if [ "$status" -ne 0 ]; then docker logs "$name-app" 2>&1 | tail -n 50 || true; fi
	docker rm --force "$name-db" "$name-app" >/dev/null 2>&1 || true
	docker network rm "$name" >/dev/null 2>&1 || true
	exit "$status"
}
trap cleanup EXIT

retry() {
	for _ in $(seq 1 30); do
		if "$@" >/dev/null 2>&1; then return 0; fi
		sleep 1
	done
	echo "timed out: $*" >&2
	return 1
}

docker network create "$name" >/dev/null
docker run --detach --name "$name-db" --network "$name" \
	-e POSTGRES_USER=cbf -e POSTGRES_PASSWORD=cbf -e POSTGRES_DB=cbf postgres:17 >/dev/null
retry docker exec "$name-db" pg_isready -h 127.0.0.1 -U cbf -d cbf

echo '== migrations'
docker run --rm --network "$name" -e DATABASE_URL="$url" "$image" node dist/migrate.js
docker run --rm --network "$name" -e DATABASE_URL="$url" "$image" node dist/migrate.js

echo '== CLI bundle'
docker run --rm "$image" node dist/cbf.js help | head -n 1

echo '== web app'
docker run --detach --name "$name-app" --network "$name" --publish 127.0.0.1::3000 \
	-e DATABASE_URL="$url" "$image" >/dev/null
port=$(docker port "$name-app" 3000/tcp | head -n 1 | sed 's/.*://')
base="http://127.0.0.1:$port"
retry curl --fail --silent "$base/healthz"
curl --fail --silent "$base/healthz" | grep -q '"ok":true'
curl --fail --silent -H 'X-Forwarded-Proto: https' "$base/login?q=smoke" | grep -q 'Přihlášení rozhodčího'

# a form action (logout): cross-origin posts must be refused by SvelteKit's origin check
post_form() {
	curl --silent --output /dev/null --write-out '%{http_code}' -H 'X-Forwarded-Proto: https' \
		-H "Origin: $1" -H 'Content-Type: application/x-www-form-urlencoded' \
		--data 'x=1' "$base/logout"
}
cross=$(post_form https://evil.example)
same=$(post_form "https://127.0.0.1:$port")
echo "form POST: cross-origin $cross, same-origin $same"
[ "$cross" = 403 ]
[ "$same" != 403 ] && [ "$same" -lt 500 ]

echo '== security headers (ADR 0014)'
headers=$(curl --silent --dump-header - --output /dev/null -H 'X-Forwarded-Proto: https' "$base/login")
check_header() {
	printf '%s' "$headers" | tr -d '\r' | grep -qi "^$1" || {
		echo "missing header: $1" >&2
		printf '%s\n' "$headers" >&2
		return 1
	}
}
check_header 'x-content-type-options: nosniff'
check_header 'x-frame-options: DENY'
check_header 'referrer-policy: same-origin'
check_header 'strict-transport-security: max-age=31536000$'
check_header "content-security-policy: frame-ancestors 'none'"
check_header 'content-security-policy-report-only: .*report-uri /api/csp-report'
# no HSTS for plain HTTP (without the header adapter-node assumes https, as behind the proxy)
if curl --silent --dump-header - --output /dev/null -H 'X-Forwarded-Proto: http' "$base/login" |
	grep -qi '^strict-transport-security'; then
	echo 'HSTS over plain HTTP' >&2
	exit 1
fi
report=$(curl --silent --output /dev/null --write-out '%{http_code}' -H 'Content-Type: application/csp-report' \
	--data '{"csp-report":{"document-uri":"https://x/login","effective-directive":"img-src","blocked-uri":"https://evil.example/x.png"}}' \
	"$base/api/csp-report")
echo "CSP report: $report"
[ "$report" = 204 ]

echo '== rate limit on the sign-in, keyed on the rightmost X-Forwarded-For (ADR 0011)'
login() {
	curl --silent --output /dev/null --write-out '%{http_code}' -H "X-Forwarded-For: $1" "$base/login/google"
}
for _ in $(seq 1 10); do
	code=$(login 198.51.100.7)
	[ "$code" != 429 ] || { echo "limited too early" >&2; exit 1; }
done
limited=$(curl --silent --dump-header - --output /dev/null -H 'X-Forwarded-For: 198.51.100.7' "$base/login/google" | tr -d '\r')
printf '%s\n' "$limited" | head -n 1 | grep -q ' 429' || { echo "expected 429: $limited" >&2; exit 1; }
printf '%s\n' "$limited" | grep -qi '^retry-after: [0-9]' || { echo 'no Retry-After' >&2; exit 1; }
# a forged address in front of the proxy's own does not reset the limit
spoofed=$(login '203.0.113.99, 198.51.100.7')
other=$(login 198.51.100.8)
echo "11th sign-in: 429, forged prefix: $spoofed, other client: $other"
[ "$spoofed" = 429 ]
[ "$other" != 429 ]

echo '== metrics port (ADR 0016), not published'
docker exec "$name-app" node -e "fetch('http://127.0.0.1:9464/metrics').then((r) => r.text()).then((t) => process.exit(t.includes('http_requests_total{method=\"GET\",route=\"/login/google\",status=\"429\"}') && t.includes('ratelimit_exceeded_total{rule=\"login\"}') ? 0 : 1), () => process.exit(1))"
if docker port "$name-app" 9464/tcp >/dev/null 2>&1; then
	echo 'metrics port is published' >&2
	exit 1
fi

echo 'smoke test passed'
