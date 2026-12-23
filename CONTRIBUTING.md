# Contributing

Install Docker Engine, Docker Compose v2 or later, and Make. Run the commands from the repository root. The containers supply Node.js and pnpm. Use the `make` targets: pnpm on the host can strip the container's `node_modules` (`make install` repairs it).

## Develop and test

| Command | What it does |
| --- | --- |
| `make install` | Installs workspace dependencies. Generates the local encryption key in `.env` if it is missing. |
| `make dev` | Starts DynamoDB Local and serves the API on `http://localhost:3000`. The app builds the UI once, at its start, and runs the sweep every 5 minutes. |
| `make lint` | Runs the linter. |
| `make typecheck` | Checks the TypeScript types of the service, the UI and the e2e code. |
| `make test` | Starts an in-memory DynamoDB Local and runs the unit and integration tests. |

After a change in `service/ui`, build the page again and reload it: `docker compose --profile dev exec app pnpm build:ui`. A change in `service/src` restarts the app by itself.

The session cookie has the `__Host-` prefix and the `Secure` flag, and the write routes accept only the `Origin` in `PUBLIC_BASE_URL` (default `http://app.calcom.test:3000`, a name that resolves only inside the Docker network). Use `docker compose --profile dev down` to stop the development stack. The app creates the local table only when it is missing, so after a change to the indexes in `service/src/db/table.ts`, add `-v` to delete the local data and start again. Make the same change in `service/serverless.yml`.

To sign in with Cal.com on a local app:

1. Set `PUBLIC_BASE_URL` in `.env` to an origin that your browser can open, with no path. The cookies need HTTPS, or `http://localhost:3000` in a browser that accepts `Secure` cookies on localhost.
2. Create an OAuth client in Cal.com with the redirect URI `<PUBLIC_BASE_URL>/api/oauth/calcom/callback` and the scopes `PROFILE_READ`, `EVENT_TYPE_READ`, `EVENT_TYPE_WRITE`, `BOOKING_READ` and `BOOKING_WRITE`.
3. Set `CALCOM_CLIENT_ID` and `CALCOM_CLIENT_SECRET` in `.env`, and start the app again.

For the full flow, set `PUBLIC_BASE_URL` to a public HTTPS origin, such as a tunnel to the app: Cal.com and MONEI send their webhooks and callbacks to it, and they cannot reach `localhost`. Paste a `pk_test_` key of your MONEI account, because Connect with MONEI works only on `calcom.monei.com` and `calcom.monei-dev.com`. In test mode, book with the email address of the MONEI account admin. To see a decline without a wait of 2 hours, lower `DEADLINE_MINUTES` in `.env`.

The unit and integration tests make no Cal.com or MONEI calls. Integration tests intercept them with `nock`.

To run one test file, start the in-memory database first and point the run at it:

```sh
docker compose --profile dev up -d --wait dynamodb-test
docker compose --profile dev run --rm --no-deps -e DYNAMODB_ENDPOINT=http://dynamodb-test:8000 app pnpm exec vitest run service/test/integration/locks.test.ts
```

Without `DYNAMODB_ENDPOINT`, the run uses `dynamodb-local`, the database of `make dev`.

## Release

1. Increase the versions in `package.json` and `service/package.json`.
2. Add a `## <version>` section to `CHANGELOG.md`.
3. Publish a GitHub release with the tag `v<version>`.

The publish workflow runs `node scripts/check-release-tag.mjs <tag>`, which fails unless the tag matches both versions and the changelog has the section. Then it runs lint, type checks and tests. Nothing is published to npm. CodeBuild deploys the dev and prod stages. Before a deploy it runs the whole test suite with `scripts/test-without-docker.sh`, which starts DynamoDB Local as a Java process. When you change the DynamoDB Local version, change it there, in `compose.yaml` and in `.github/workflows/ci.yaml`.
