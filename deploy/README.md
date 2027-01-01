# Nasazení na VPS (Docker)

Rozhodnutí a důvody: ADR 0007 v `docs/agent-context`.

## Jak to funguje

Workflow `.github/workflows/ci-cd.yml`:

| Job                | Kdy                                 | Co dělá                                                                                                                                                                |
| ------------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint, types, tests | každý PR a push                     | `npm run lint`, `npm run check`, unit testy, kontrola, že schéma má commitnutou migraci                                                                                |
| Docker image       | po úspěšném checku                  | build image, smoke test (migrace, `/healthz`, login za proxy, CSRF, CLI, hlavičky, limity 429, port metrik). Na `master` push do GHCR jako `:<commit sha>` a `:latest` |
| Deploy to VPS      | `master` (push nebo ruční spuštění) | SSH na VPS, nahraje `compose.yaml` + `deploy.sh`, `docker compose pull` + `up -d`, počká, až je aplikace healthy                                                       |

Deploy se přeskočí, dokud v repu není proměnná `VPS_HOST`. Ruční redeploy: Actions → CI/CD → Run
workflow (větev `master`).

Na VPS běží jeden image ve více rolích (`compose.yaml`):

| Služba              | Co                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `db`                | PostgreSQL 17, volume `pgdata`                                                                 |
| `rabbitmq`          | fronta syncu, management UI na `127.0.0.1:15672`                                               |
| `migrate`           | jednorázově aplikuje migrace před každým startem aplikace (idempotentní)                       |
| `app`               | SvelteKit web na `127.0.0.1:3000` a v síti proxy jako `cbf-ref-app:3000`                       |
| `worker`            | stahování z ČBF a normalizace (1 request / 2–3 s)                                              |
| `scheduler`         | denní obnova (`CBF_DAILY_AT`, výchozí 04:30) a okno zápasů každých 6 h, hodinový úklid session |
| `postgres-exporter` | metriky Postgresu pro Prometheus (jen s `POSTGRES_MONITOR_PASSWORD`, krok 6)                   |

Sítě: `proxy` (NPM, jen `app`), `cbf-ref-amqp` (jen RabbitMQ pro jiné aplikace, krok 7) a
`cbf-ref-metrics` (metriky pro tvůj Prometheus, krok 6). Obě sítě založí `deploy.sh` s `--internal`.

## 1. Příprava VPS (jednou)

Potřebuješ Docker Engine ≥ 25 s compose pluginem (`docker compose version`).

```sh
# uživatel pro deploy (členství ve skupině docker = root přístup, klíč podle toho chraň)
sudo adduser --disabled-password --gecos "" deploy
sudo usermod -aG docker deploy
sudo install -d -o deploy -g deploy -m 750 /opt/cbf-ref
```

SSH klíč pro GitHub Actions vygeneruj u sebe (bez hesla, jen pro tenhle deploy):

```sh
ssh-keygen -t ed25519 -N "" -C "github-actions cbf-ref" -f cbf-ref-deploy
```

Veřejný klíč `cbf-ref-deploy.pub` přidej na VPS do `/home/deploy/.ssh/authorized_keys`
(adresář `700`, soubor `600`, vlastník `deploy`).

Konfigurace `/opt/cbf-ref/.env` (šablona je `deploy/.env.example`):

```sh
scp deploy/.env.example deploy@<vps>:/opt/cbf-ref/.env
ssh deploy@<vps>
cd /opt/cbf-ref && chmod 600 .env
sed -i "s/^POSTGRES_PASSWORD=$/POSTGRES_PASSWORD=$(openssl rand -hex 24)/; s/^RABBITMQ_PASSWORD=$/RABBITMQ_PASSWORD=$(openssl rand -hex 24)/" .env
```

Hesla se uloží do volumes při prvním startu Postgresu a RabbitMQ. Pozdější změna v `.env` je
nezmění, musel bys je změnit i v databázi (`ALTER USER cbf PASSWORD …`) a v RabbitMQ
(`rabbitmqctl change_password cbf …`).

## 2. Nastavení na GitHubu

Repo → Settings → Secrets and variables → Actions:

**Secrets**

| Název                 | Hodnota                                                                                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VPS_SSH_KEY`         | celý obsah privátního klíče `cbf-ref-deploy`                                                                                                               |
| `VPS_SSH_KNOWN_HOSTS` | výstup `ssh-keyscan -t ed25519 <vps>` (s jiným portem `ssh-keyscan -p 2222 …`). Otisk porovnej s `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` na VPS |

**Variables**

| Název             | Hodnota                        |
| ----------------- | ------------------------------ |
| `VPS_HOST`        | hostname nebo IP VPS (povinné) |
| `VPS_USER`        | výchozí `deploy`               |
| `VPS_SSH_PORT`    | výchozí `22`                   |
| `VPS_DEPLOY_PATH` | výchozí `/opt/cbf-ref`         |

Nic dalšího není potřeba. Image publikuje workflow přes `GITHUB_TOKEN` do
`ghcr.io/sberan1/cbf-ref-interface`. Balíček se automaticky propojí s repem a deploy job ho
stejným tokenem stáhne (na VPS po sobě udělá `docker logout`, žádný token tam nezůstává).
Environment `production` vznikne sám při prvním deployi. Jestli chceš deploy ručně schvalovat,
nastav mu v Settings → Environments required reviewers.

## 3. nginx

Vzor je v `deploy/nginx.conf.example` (TLS, basic auth, proxy na `127.0.0.1:3000`). Povinné jsou
tyhle dvě hlavičky:

```nginx
proxy_set_header Host              $host;
proxy_set_header X-Forwarded-Proto $scheme;
```

Bez nich aplikace nepozná svůj veřejný origin a přihlášení skončí na **403** (SvelteKit u
formulářů kontroluje hlavičku `Origin`). Soubor pro basic auth vytvoříš příkazem
`htpasswd -c /etc/nginx/cbf-ref.htpasswd <jméno>` (balíček `apache2-utils`).

### Proxy v Dockeru (Nginx Proxy Manager)

Kontejner `app` je připojený i do sítě reverse proxy, výchozí je `nginx_default` (síť stacku
Nginx Proxy Manageru). Jinou síť nastavíš v `.env` přes `PROXY_NETWORK`. Síť musí existovat
dřív, než se stack spustí, jinak `docker compose up` skončí chybou `network … not found`.

V NPM nastav proxy host takhle:

- **Forward Hostname / IP:** `cbf-ref-app`
- **Forward Port:** `3000`
- **Scheme:** `http`

NPM posílá `Host`, `X-Forwarded-Proto` i `X-Forwarded-For` sám. Aplikace bere IP klienta
z nejpravější adresy `X-Forwarded-For`, tu připojuje NPM (`ADDRESS_HEADER=x-forwarded-for`,
`XFF_DEPTH=1` v image, ADR 0011). Adresu, kterou si klient do hlavičky napíše sám, tak nepoužije.
Když před NPM přidáš další proxy (např. Cloudflare), nastav v `.env` `XFF_DEPTH=2`. Když access list s basic auth vrací 403 (stránka
`403 Forbidden` / `openresty`), přidej mu v záložce **Access** pravidlo `allow` → `all`.
„Satisfy Any“ nech vypnuté, jinak by stránka šla otevřít i bez hesla.

## 4. Přihlášení přes Google a Mapy.com

Aplikace se přihlašuje Google účtem (ADR 0008). Vzdálenosti pro cestovné počítá přes Mapy.com
(PDR 0003). Obojí se nastavuje v `/opt/cbf-ref/.env` a změna se projeví po
`docker compose up -d app`.

**Google OAuth** ([console.cloud.google.com](https://console.cloud.google.com)):

1. Založ projekt (např. „cbf-ref“).
2. _APIs & Services → OAuth consent screen_ (v novém rozhraní _Google Auth Platform_):
   - typ **External**, název aplikace, support e-mail, autorizovaná doména (tvoje doména),
   - scopes stačí `openid`, `email`, `profile`,
   - aplikaci přepni na **In production**. S těmito základními scopes to nepotřebuje ověření
     Googlem a přihlásit se může kdokoli s Google účtem.
3. _Credentials → Create credentials → OAuth client ID_:
   - typ **Web application**,
   - _Authorized redirect URIs_: `https://<tvoje doména>/login/google/callback`.
4. Do `.env` dej `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` a `ADMIN_EMAILS=<tvůj Google e-mail>`.

Adresa pro návrat se skládá z hlaviček `Host` a `X-Forwarded-Proto`. Musí tedy přesně sedět
s doménou, na které aplikace běží za proxy.

**Mapy.com** ([developer.mapy.com](https://developer.mapy.com)): zaregistruj se, založ projekt a
vytvoř API klíč. Do `.env` ho dej jako `MAPY_API_KEY`. Volá se jen ze serveru a trasy se
ukládají do DB, takže na tarif zdarma to stačí. Bez klíče nefunguje vyhledávání adres a vzdálenosti
se jen odhadují vzdušnou čarou (označené ≈).

**Účty:** kdo se přihlásí poprvé, vybere si svůj záznam rozhodčího a čeká. Správci (e-maily z
`ADMIN_EMAILS`) žádosti schvalují na stránce **Účty**, kde můžou spárovat i s jiným ID nebo
spárování zrušit. Správce se při výběru svého záznamu schválí sám. Basic auth v NPM teď už není
nutný, ale nevadí.

Migrace `0002` smaže staré účty bez hesla a jejich session. Po nasazení se znovu přihlas přes
Google.

## 5. Logy v Graylogu

Všechny služby aplikace (app, worker, scheduler, migrace, Postgres, RabbitMQ) posílají logy přes
GELF do **Graylogu**, který běží ve stejném compose (MongoDB + OpenSearch + Graylog, ADR 0009).
`docker compose logs` funguje dál. Při prvním startu služba `graylog-setup` sama založí vstup
„GELF UDP (docker)“ a extraktor, který z JSON logů aplikace udělá pole s prefixem `app_`
(`app_msg`, `app_level`, `app_path`, `app_status`, `app_ms`, `app_userId`, `app_err`…).

Přidej do `/opt/cbf-ref/.env` (bez nich `deploy.sh` logovací stack přeskočí, aplikace se nasadí i tak; chyba logovacího stacku deploy neshodí):

```sh
cd /opt/cbf-ref
echo "GRAYLOG_ROOT_PASSWORD=$(openssl rand -hex 16)" >> .env
echo "GRAYLOG_PASSWORD_SECRET=$(openssl rand -hex 48)" >> .env
echo "GRAYLOG_EXTERNAL_URI=https://logs.<tvoje doména>/" >> .env
# OpenSearch chce víc memory map oblastí (doporučené, natrvalo):
echo 'vm.max_map_count=262144' | sudo tee /etc/sysctl.d/99-opensearch.conf && sudo sysctl --system
```

- **Paměť:** heapy jsou 512 MB (`OPENSEARCH_HEAP`, `GRAYLOG_HEAP`) a kontejnery mají tvrdé limity
  (`OPENSEARCH_MEM_LIMIT` 1536m, `GRAYLOG_MEM_LIMIT` 1280m, MongoDB 512m). Naměřeno v klidu:
  Graylog 0,85 GB, OpenSearch 1,0 GB, MongoDB 0,2 GB. Heap zvedej spolu s limitem kontejneru.
- **Disk:** logy jdou do indexů po 1 GiB (`GRAYLOG_INDEX_MAX_BYTES`) a drží se 20 nejnovějších
  (`GRAYLOG_MAX_INDICES`), nejstarší se mažou. Logy tak zaberou nejvýš zhruba 21 GB, s journalem
  (`GRAYLOG_JOURNAL_MAX_SIZE`, 1 GB) zhruba 22 GB. Limit nastavuje `graylog-setup` při každém
  deployi i na už běžícím Graylogu. Graylog 6 jinak zakládá index set s mazáním podle stáří
  (30–40 dní) bez limitu velikosti. Image logovacího stacku zaberou dalších ~4,7 GB.
- **Plný disk:** OpenSearch při 95 % zaplnění disku přepne indexy jen pro čtení a Graylog pak logy
  jen hromadí v journalu. Hlídej `df -h`.
- **Web UI:** Graylog je v síti proxy jako `cbf-ref-graylog:9000`. V NPM přidej proxy host
  (např. `logs.<doména>`) s Forward Hostname `cbf-ref-graylog`, port `9000`, scheme `http`. Přihlášení je `admin` a heslo z `GRAYLOG_ROOT_PASSWORD`. Bez proxy přes
  SSH tunel: `ssh -L 9000:127.0.0.1:9000 deploy@<vps>`, pak `http://localhost:9000`.
- **Hledání:**
  - `app_msg:request AND app_status:>=500`: chyby webu.
  - `app_msg:"unhandled error"`: výjimky se stackem.
  - `container_name:cbf-ref-worker-1 AND app_level:(warn OR error)`: problémy stahování.
  - `app_msg:"fetch failed"`: neúspěšné requesty na ČBF (`app_key`, `app_kind`, `app_status`).
  - `app_msg:"normalize failed"`: odpovědi, které nešly zpracovat (`app_stage` parse/write).
  - `app_msg:"cbf error page instead of data"` a `app_msg:"cbf blocked us*"`: výpadky a
    blokace ČBF, při kterých se stahování pozastaví.
  - `app_msg:"task failed permanently"`: co skončilo v dead-letter frontě (`app_endpoint`,
    `app_params`).
  - `app_msg:"account review"`: rozhodnutí o účtech.
- **Bezpečnostní události** (ADR 0012) mají stálý název v `app_event`, IP v `app_ip`, účet
  v `app_userId` a route v `app_route`. Vhodné na alerty (_Alerts → Event Definitions_):
  - `app_event:"authz.denied" AND app_reason:not_admin`: přihlášený uživatel zkouší správu.
  - `app_event:"authz.denied"`: odepřený přístup (`app_guard`, `app_reason`: `anonymous`,
    `pending`, `rejected`, `unpaired`, `not_admin`).
  - `app_event:"ratelimit.exceeded"`: odpovědi 429 (`app_rule`, `app_retryAfter`).
  - `app_event:"auth.login_failed"`: neúspěšné přihlášení (`app_reason`: `bad_state`, `google`,
    `email`, `conflict`).
  - `app_event:"calendar.token_invalid"`: neznámá adresa kalendáře (hádání tokenu).
  - `app_event:"csp.violation"`: co by CSP zablokovala (`app_directive`, `app_blocked`).
  - `app_event:"error.unhandled"`: neošetřené výjimky (bez parametrů dotazů).
  - `app_event:("auth.logout_all" OR "calendar.rotated" OR "profile.home_changed")`: změny účtu.
  - `app_event:"session.cleanup"`: hodinový úklid session (`app_deleted`, `app_sessions`).
  - `app_event:("own_game.deleted" OR "trip.reset" OR "profile.place_deleted")`: mazání dat.
  - `app_ip:unknown AND app_msg:request`: requesty bez IP, tj. proxy neposílá `X-Forwarded-For`.
- **Retence:** výchozí index set Graylogu (rotace a mazání starých indexů). Nastavíš ji v
  _System → Indices_. Data jsou ve volumes `opensearchdata`, `mongodata` a `graylogdata`.
- Když logovací stack neběží, aplikace funguje dál: Docker posílá GELF přes UDP a deploy na
  zdraví Graylogu nečeká.

## 6. Metriky pro Prometheus a Grafanu

App, worker a scheduler mají Prometheus `/metrics` na portu 9464, RabbitMQ na 15692 a Postgres
přes `postgres-exporter` (ADR 0016). Port 9464 reverse proxy nevidí. Všechny tyhle služby jsou
v síti `cbf-ref-metrics` (`METRICS_NETWORK`), kam se připojí tvůj Prometheus. Nic jiného
ze stacku v ní není.

1. Metriky Postgresu (volitelné): do `.env` přidej heslo read-only role `cbf_monitor`.
   `deploy.sh` pak roli založí (`pg_monitor`, bez přístupu k tabulkám) a spustí exporter:

   ```sh
   echo "POSTGRES_MONITOR_PASSWORD=$(openssl rand -hex 24)" >> /opt/cbf-ref/.env
   ```

2. Připoj Prometheus do sítě. Síť vznikne při prvním deployi, do té doby ji vytvoř ručně
   `docker network create --internal cbf-ref-metrics`. Natrvalo v compose Promethea:

   ```yaml
   services:
     prometheus:
       networks: [default, cbf-ref-metrics]
   networks:
     cbf-ref-metrics:
       external: true
   ```

   Nebo jednorázově (do přestavění kontejneru): `docker network connect cbf-ref-metrics <kontejner>`.
   Prometheus mimo Docker se do `--internal` sítě nedostane, v tom případě je potřeba publikovat
   porty na `127.0.0.1`.

3. Do `scrape_configs` vlož joby z `deploy/monitoring/prometheus-scrape.yml`. Názvy jobů
   (`cbf-ref-*`) nech, dashboardy i alerty na nich filtrují.
4. Alerty: `deploy/monitoring/prometheus-rules.yml` přidej do `rule_files` (s Alertmanagerem),
   nebo ho naimportuj do Grafany (_Alerting → Alert rules → Import_, datasource tvůj Prometheus).
5. Dashboardy: v Grafaně _Dashboards → New → Import_ nahraj `deploy/monitoring/grafana/cbf-ref-app.json`
   (provoz, bezpečnost, Mapy.com/Google, procesy) a `cbf-ref-sync.json` (sync ČBF, fronty,
   Postgres), datasource vyber při importu.

Kontrola: v Prometheu _Status → Targets_ jsou joby `cbf-ref-*` ve stavu `UP`. Ručně z kontejneru
Promethea: `wget -qO- http://cbf-ref-app:9464/metrics | head`.

## 7. RabbitMQ pro jinou aplikaci

RabbitMQ je kromě sítě stacku i v síti `cbf-ref-amqp` (`AMQP_NETWORK`). Tam je sám, takže
jiná aplikace, která se připojí jen do ní, nevidí Postgres, MongoDB ani OpenSearch (ADR 0015).
Při prvním deployi ji `deploy.sh` založí s `--internal` a RabbitMQ se jednou restartuje
(worker se sám znovu připojí).

Pro jinou aplikaci založ vlastní vhost a uživatele, heslo `cbf` jí nedávej:

```sh
cd /opt/cbf-ref
docker compose exec rabbitmq rabbitmqctl add_vhost other
docker compose exec rabbitmq rabbitmqctl add_user other '<heslo>'
docker compose exec rabbitmq rabbitmqctl set_permissions -p other other '.*' '.*' '.*'
```

V jejím compose: `networks: { cbf-ref-amqp: { external: true } }`. Připojuje se na
`amqp://other:<heslo>@cbf-ref-rabbitmq:5672/other`.

**Návrat:** odeber síť `amqp` u služby `rabbitmq` v `compose.yaml`, nasaď a pak
`docker network rm cbf-ref-amqp`.

## 8. První spuštění

1. Dokonči kroky 1–5 (6 a 7 jsou volitelné), potom mergni PR do `master`. Workflow image sestaví, publikuje a nasadí.
   Průběh uvidíš v Actions, na VPS přes `docker compose ps` v `/opt/cbf-ref`.
2. Ověř stav:

   ```sh
   cd /opt/cbf-ref
   docker compose ps                         # app (healthy), worker, scheduler, db, rabbitmq běží
   curl -s localhost:3000/healthz            # {"ok":true}
   docker compose logs -f worker scheduler   # scheduler hned zařadí aktuální sezónu
   ```

3. Spusť stažení historie (jednou). Scheduler sám stahuje jen aktuální sezónu a okno zápasů.
   Historii 20 sezón zařadíš ručně:

   ```sh
   docker compose exec worker node dist/cbf.js bootstrap
   ```

   Při 1 requestu / 2–3 s to poběží řádově **1–2 týdny** (odhad v ADR 0005). Jde se nejnovější
   sezónou napřed a průběžné obnovy mají ve frontě přednost. Restarty a deploye nevadí: co je
   stažené a čerstvé, se znovu nestahuje.

4. Sleduj průběh:

   ```sh
   docker compose exec worker node dist/cbf.js stats     # fronty, počty řádků, requesty za hodinu
   ssh -L 15672:127.0.0.1:15672 deploy@<vps>             # pak http://localhost:15672 (cbf / heslo z .env)
   ```

5. Přihlášení: otevři svou doménu, přihlas se přes Google, vyhledej se a klikni „To jsem já“.
   Jako správce se schválíš sám. V **Profilu** nastav bydliště a v **Cestách a náhradách**
   nech spočítat sezónu.

   Rozhodčí jsou jen v detailech zápasů. Najdeš se tedy až po stažení aktuální sezóny (první
   hodiny), starší zápasy přibývají s bootstrapem.

## Provoz

- **Logy:** v Graylogu (krok 5), nebo `docker compose logs -f app worker scheduler`.
- **Ruční příkazy syncu:** `docker compose exec worker node dist/cbf.js help`, kompletní přehled
  je v hlavním README.
- **Rollback:** `IMAGE_TAG=<commit sha> docker compose up -d` (image posledních 14 dní zůstávají
  na VPS), nebo v Actions znovu spusť deploy job staršího běhu. Pozor, migrace se nevracejí.
  Starší kód musí zvládnout novější schéma.
- **Záloha DB** (obsahuje osobní údaje, ukládej ji bezpečně), např. denně z cronu na hostu:

  ```sh
  cd /opt/cbf-ref && docker compose exec -T db pg_dump -U cbf -Fc cbf > /var/backups/cbf-ref-$(date +%F).dump
  ```

  Obnova: `docker compose exec -T db pg_restore -U cbf -d cbf --clean --if-exists < soubor.dump`.

- **Upgrade Postgresu:** image je zamčený na `postgres:17`. Přechod na novou major verzi znamená
  dump a restore, ne jen změnu tagu.
- **Lokální test produkčního image:** `docker build -t cbf-ref:test . && scripts/docker-smoke-test.sh cbf-ref:test`.
