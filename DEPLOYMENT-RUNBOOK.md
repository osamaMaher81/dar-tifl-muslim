# Dar Al-Tifl Deployment Runbook

This document describes the production deployment process for future maintainers
and Copilot sessions. It reflects the current VPS installation and should be
updated if the hosting layout, service manager, or application runtime changes.

## Production layout

| Item | Value |
|---|---|
| Application checkout | `/home/dar/app/dar-tifl-muslim` |
| Application service | `dar-tifl-muslim.service` |
| Service unit | `/etc/systemd/system/dar-tifl-muslim.service` |
| Runtime | Node.js 24, started with `npm start` |
| Application listener | `127.0.0.1:3000` |
| Persistent data | `/home/dar/app/dar-tifl-muslim/data` |
| Public domain | `https://tiflmuslim.com` |
| Nginx site configuration | `/etc/nginx/sites-available/dar-tifl-muslim` |
| Backup directory | `/var/backups/dar-tifl-muslim` |

Nginx terminates HTTPS and proxies requests to the Node.js application on
`127.0.0.1:3000`. Do not expose port 3000 publicly.

The VPS has Docker installed, but the Docker Compose plugin is not available.
The production service therefore runs directly under systemd rather than with
the Docker Compose instructions in `DEPLOYMENT.md`.

## Preconditions

Before deploying:

1. Confirm the working tree and branch:

   ```sh
   cd /home/dar/app/dar-tifl-muslim
   git status --short --branch
   git log --oneline -5
   ```

2. Confirm which revision is intended. Do not silently reconcile or overwrite
   local commits. If the branch is ahead of or behind `origin/main`, clarify
   whether to deploy the current local `HEAD`, fetch `origin/main`, or
   reconcile the histories first.

3. Check the runtime and service:

   ```sh
   node --version
   pnpm --version
   systemctl status dar-tifl-muslim.service --no-pager --full
   ```

4. Ensure `.env` exists and contains the production configuration. Never print
   or send secret values to chat. The important non-secret settings include:

   ```dotenv
   APP_ORIGIN=https://tiflmuslim.com
   PORT=3000
   DATA_DIR=/home/dar/app/dar-tifl-muslim/data
   ```

   Keep `.env` readable only by the account that runs the application:

   ```sh
   chmod 600 /home/dar/app/dar-tifl-muslim/.env
   ```

## Safe deployment procedure

Run all commands from the application checkout.

### 1. Create a data backup

Back up the SQLite database and uploaded media before applying migrations or
restarting the service:

```sh
cd /home/dar/app/dar-tifl-muslim
set -eu
backup_dir=/var/backups/dar-tifl-muslim
mkdir -p "$backup_dir"
backup="$backup_dir/data-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
tar -czf "$backup" -C /home/dar/app/dar-tifl-muslim data
chmod 600 "$backup"
ls -lh "$backup"
```

Keep multiple dated backups. Do not use `docker compose down -v` or delete the
production `data` directory.

### 2. Run validation

Install dependencies only if the lockfile or dependency manifest changed, or
if the existing installation is missing packages:

```sh
pnpm install --frozen-lockfile
```

Run the production build:

```sh
pnpm build
```

Run the integration suite:

```sh
pnpm test
```

The test suite creates an isolated temporary data directory. It must not be
run against production data.

### 3. Apply migrations

```sh
pnpm db:migrate
```

The service also runs migrations during startup through
`scripts/start.mjs`. Running the command explicitly before restart makes
migration errors visible before the service is replaced.

### 4. Restart the application

```sh
systemctl restart dar-tifl-muslim.service
systemctl is-active --quiet dar-tifl-muslim.service
systemctl status dar-tifl-muslim.service --no-pager --full
```

Inspect recent logs if startup fails:

```sh
journalctl -u dar-tifl-muslim.service -n 100 --no-pager
```

### 5. Verify health

Check the application directly and through nginx:

```sh
curl --fail --silent --show-error http://127.0.0.1:3000/api/app
curl --fail --silent --show-error https://tiflmuslim.com/api/app
```

Both responses should be valid JSON and should report the unauthenticated
application state, for example:

```json
{"user":null,"setup":false,"canSetup":false}
```

After deployment, manually verify login, a representative save operation, and
an upload if the release changes authentication, persistence, or media handling.

## Nginx changes

Only edit the site configuration when the proxy or TLS configuration needs to
change:

```sh
sudoedit /etc/nginx/sites-available/dar-tifl-muslim
nginx -t
systemctl reload nginx
```

The nginx configuration should continue to:

- redirect or serve the configured HTTPS domain;
- proxy to `http://127.0.0.1:3000`;
- pass the original host and forwarded protocol;
- keep port 3000 bound to loopback;
- allow uploads up to the application’s configured request size.

## Known validation caveat

At the time this runbook was written, `pnpm test` could fail at
`tests/selfhost.mjs:311` with an expected salary of `7500` and an actual value
of `0`. The test creates attendance using the current date but requests a
salary for hard-coded September 2026. On December 2, 2026, that attendance is
outside the requested month.

Treat this as a test-fixture/date issue only when all of the following remain
true:

- the failing test and salary implementation are unchanged;
- `pnpm build` passes;
- the failure is exactly the month mismatch described above;
- the production health checks pass.

Do not ignore new failures or different assertions. Fix the fixture to use one
consistent test month before treating the suite as a release gate again.

## Rollback guidance

Do not roll back by deleting data. First preserve the current state:

```sh
systemctl stop dar-tifl-muslim.service
```

Restore the application code to a known compatible revision using the normal
Git workflow, then restore a backup only when the code and data schema are
known to be compatible. Afterward:

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
systemctl start dar-tifl-muslim.service
systemctl status dar-tifl-muslim.service --no-pager --full
curl --fail --silent --show-error https://tiflmuslim.com/api/app
```

Schema migrations are not automatically reversible. A rollback may require
both a compatible code revision and a compatible data backup.

## Instructions for future Copilot sessions

When asked to deploy this repository:

1. Inspect `git status`, the target revision, and the recent commits.
2. Confirm the deployment target if it is not explicitly stated. This checkout
   is already on the VPS; the application path is
   `/home/dar/app/dar-tifl-muslim`, not the nginx configuration path.
3. Do not use Docker Compose unless the Compose plugin has been installed and
   the deployment has intentionally been migrated to Compose.
4. Back up `data` before migrations or restart.
5. Run `pnpm build`; run `pnpm test` and report any failure precisely.
6. Run `pnpm db:migrate`, restart `dar-tifl-muslim.service`, and inspect logs.
7. Verify both loopback and public `/api/app` health endpoints.
8. Never disclose `.env` contents, credentials, authentication tokens, database
   contents, or uploaded user media in responses.
9. Do not run destructive commands such as `git reset --hard`,
   `docker compose down -v`, or deletion of the production data directory
   without explicit authorization.

