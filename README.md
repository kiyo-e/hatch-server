# hatch-server

[![CI](https://github.com/kiyo-e/hatch-server/actions/workflows/ci.yml/badge.svg)](https://github.com/kiyo-e/hatch-server/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English | [日本語](README.ja.md)

On-demand PR preview environments on **AWS Lambda MicroVMs**, served by **one small server process** with its state in **a single SQLite file**.

`hatch` turns a MicroVM image ARN into a live preview URL (`https://pr-123.preview.example.com`)—handling cold-start provisioning, 8-hour lifetime rotation, JWE proxy authentication, HTTP/WebSocket proxying, and automatic cleanup. It is a plain Node.js program built on [Hono](https://hono.dev/), in one container: run it on an EC2 instance, Lightsail, or any other machine with a local disk that can reach the AWS API.

This is the self-hosted sibling of [hatch](https://github.com/kiyo-e/hatch), which runs the same idea on Cloudflare Workers and Durable Objects. The register, destroy and list endpoints that CI calls have the same shape, so the example workflows work with either.

## Architecture

```mermaid
flowchart LR
  CI["CI (GitHub Actions)"] -->|"POST /register\nDELETE /destroy"| Edge
  Browser["Reviewer Browser"] -->|"https://pr-123.preview.example.com"| Edge
  Admin["Operator Browser"] -->|"https://api.preview.example.com/admin"| Edge

  Edge["TLS + Cloudflare Access\n(e.g. Cloudflare Tunnel)"] -->|"HTTP"| Hatch

  subgraph Host["One container"]
    Hatch["hatch\n(Node.js)"] --- DB[("SQLite\nhatch.db")]
  end

  Hatch -->|"RunMicrovm / AuthToken\nTerminate / DeleteImage"| AWS["AWS Lambda MicroVMs"]
  Hatch -->|"HTTP / WebSocket\n+ X-aws-proxy-auth"| AWS
```

`hatch` itself only speaks plain HTTP. TLS, the wildcard hostname and user authentication are handled by whatever sits in front of it; the reference setup uses a Cloudflare Tunnel with Cloudflare Access (Zero Trust), which needs no inbound ports.

## Features

- **One Process, One File**: No queue, no external database, no platform-specific runtime. All state lives in one SQLite database, every change to an environment is a single transaction, and a restart picks up exactly where the previous process left off. Where the process has no disk of its own, the state can live in PostgreSQL instead (see [State in PostgreSQL](#state-in-postgresql)).
- **Boot on Demand, Exactly Once**: The first request to `pr-123.preview.example.com` boots its MicroVM. Concurrent requests share that one boot, nothing is relayed before AWS reports the MicroVM `RUNNING`, and a boot that finishes after the environment was re-registered or destroyed is discarded and terminated.
- **Transparent 8-Hour Rotation**: AWS Lambda MicroVMs have an 8-hour (28,800s) maximum lifetime. `hatch` enforces a **7h 45m** effective TTL and transparently provisions a replacement MicroVM while terminating the old one.
- **Self-Healing Proxy**: If a MicroVM terminates unexpectedly (its endpoint answers `404` / `410` / `502` or stops accepting connections, and AWS reports it `TERMINATED` / `NOT_FOUND`) or a proxy JWE token expires (`403`), `hatch` verifies state, re-issues tokens or re-provisions, and retries the request.
- **HTTP & WebSocket Support**: Injects `X-aws-proxy-auth`, `X-aws-proxy-port`, `X-Forwarded-Host`, and `X-Forwarded-Proto`. HTTP is reverse-proxied with Hono's proxy helper (streamed in both directions), and `Upgrade: websocket` (e.g. ActionCable) connections are relayed as they are.
- **Cold-Start Loading Page**: When `COLD_START_LOADING_PAGE=true`, browser navigations (`Accept: text/html`) arriving during cold start receive a lightweight auto-reloading `503` page (`Retry-After: 3`) while the MicroVM boots in the background.
- **Automatic Cleanup**: Environments are destroyed `ZOMBIE_TTL_DAYS` (default: `14`) after their last registration, even if a PR close webhook is missed. Terminations and image deletions that fail are recorded and retried every 10 minutes, including after a restart.
- **Cloudflare Access Built In**: `hatch` verifies the Access JWT on every request (previews, WebSockets and the Admin UI), so a request that bypasses Cloudflare is rejected as well.
- **Built-in Admin UI**: Inspect registered environments, PR metadata, MicroVM status, CloudWatch logs, and pending cleanups; restart MicroVMs, manage runtime Config Vars, or destroy environments manually at `https://<API_HOSTNAME>/admin`.
- **Runtime Config Vars & Teardown Webhooks**: Inject per-environment overrides via Lambda MicroVMs `runHookPayload` without rebuilding the image, and emit signed `env.destroyed` webhooks when environments are torn down by the Admin UI or idle sweep.
- **Roles, Not Keys**: AWS credentials come from the standard provider chain, so an instance or task role works without storing long-lived access keys.

## Quick Start (Local)

`hatch` runs its TypeScript sources directly on Node.js (the version is specified in [`.nvmrc`](.nvmrc)); there is no build step:

```bash
npm ci
cp .env.example .env
npm run dev
```

- **Admin UI**: `http://api.localhost:8787/admin` (Access verification is bypassed on `localhost` until it is configured)
- **Management API**: `http://api.localhost:8787/api/envs` and `/api/envs/:envId/*`
- **Preview URL**: `http://<envId>.localhost:8787`

Image registration, status inspection, and the Admin UI work without AWS credentials. Booting a MicroVM uses whatever credentials the AWS CLI would use on your machine (`aws sso login`, `AWS_PROFILE`, environment variables, ...).

Run type checks and tests:

```bash
npm run typecheck
npm test
```

The store tests run against SQLite. Given a PostgreSQL server they may create schemas in, set `TEST_DATABASE_URL` to run the same tests against PostgreSQL as well (each test gets a schema of its own and drops it afterwards):

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npm test
```

### Testing against AWS Emulator

`npm test` uses a fake MicroVM backend. To exercise the real AWS client, credential chain and proxy path without an AWS account, a second suite runs the server against [AWS Emulator](https://github.com/aws/aws-emulator), which implements the Lambda MicroVMs API, runs a small guest program as the MicroVM, and enforces `X-aws-proxy-auth` on its endpoint:

```bash
test/emulator/run-in-docker.sh                          # macOS or Linux, needs Docker
test/emulator/with-emulator.sh npm run test:emulator    # Linux with aws-emulator installed
```

The suite covers boot on first request, relaying to the guest, re-issuing a token the MicroVM no longer accepts, resuming a suspended MicroVM (with and without an expired token), the cold-start page, replacing a MicroVM terminated behind `hatch`'s back, re-registration, shell access being granted when `AWS_SHELL_INGRESS` is on, and destroy including an image deletion AWS refuses at first. WebSockets are not covered (the emulator's guest has no WebSocket support). With `TEST_DATABASE_URL` set, the same suite runs with `hatch` keeping its state in PostgreSQL. The CI workflow runs it both ways.

To point a running `hatch` at the emulator yourself, set `AWS_ENDPOINT_URL` (see Configuration) together with the emulator's credential files and `NODE_EXTRA_CA_CERTS`, as [`test/emulator/with-emulator.sh`](test/emulator/with-emulator.sh) does.

## Deployment

`hatch` needs three things from where it runs:

- **Exactly one instance.** Boots are deduplicated inside the process, so do not run several replicas against the same database. When replacing it, stop the old instance before starting the new one.
- **A persistent local disk** for the SQLite file (`DATABASE_PATH`, `/data/hatch.db` in the container image). Use a volume on the machine's own disk (e.g. EBS), not a network file system such as EFS or NFS: SQLite's locking is not reliable there. No disk is needed when the state is kept in PostgreSQL.
- **A TLS-terminating proxy in front** that forwards `API_HOSTNAME` and `*.PREVIEW_BASE_DOMAIN` to it over HTTP.

A container image for `linux/amd64` and `linux/arm64` is published to `ghcr.io/kiyo-e/hatch-server` by [`publish.yml`](.github/workflows/publish.yml): `sha-<commit>` for every push to `main`, and the version for tags named `v1.2.3`. Pin one of those rather than `main` or `latest`.

The steps below use an AWS instance with a Cloudflare Tunnel, as in [`examples/deploy/`](examples/deploy/).

### 1. AWS IAM Permissions

Create an IAM role with [`examples/aws/hatch-role-policy.json`](examples/aws/hatch-role-policy.json) and attach it to the instance that runs `hatch`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "lambda:RunMicrovm",
        "lambda:GetMicrovm",
        "lambda:TerminateMicrovm",
        "lambda:CreateMicrovmAuthToken",
        "lambda:DeleteMicrovmImage"
      ],
      "Resource": "*"
    }
  ]
}
```

If you enable `ADMIN_LOGS_ENABLED=true` to view recent CloudWatch logs inside the Admin UI, also grant `logs:FilterLogEvents` on `arn:aws:logs:<region>:<account>:log-group:/aws/lambda-microvms/*` (or your configured `AWS_LOG_GROUP_PREFIX`).

On a machine that cannot assume a role, set `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` for an IAM user with the same policy instead.

### 2. Cloudflare Tunnel and Access

1. In Cloudflare Zero Trust, create a tunnel and add two public hostnames that point to `http://hatch:8787`: `api.preview.example.com` and `*.preview.example.com`. Add a proxied wildcard `CNAME` record for `*.preview.example.com` to `<tunnel-id>.cfargotunnel.com`.
2. Create an Access application for `api.preview.example.com/admin` and note its AUD tag (`CF_ACCESS_ADMIN_AUD`).
3. Optionally create an Access application for `*.preview.example.com` and note its AUD tag (`CF_ACCESS_AUD`).

> [!NOTE]
> Make sure `/api/*` on `<API_HOSTNAME>` is **not** covered by an Access policy so CI can authenticate with `X-CI-Secret`.

### 3. Run

```bash
cd examples/deploy
cp .env.example .env   # tunnel token, hostnames, CI secret, Access settings
docker compose up -d
```

[`compose.yml`](examples/deploy/compose.yml) runs `hatch` and `cloudflared` side by side; `hatch` is not published on the host, so the tunnel is the only way in. To deploy a new version, rebuild and `docker compose up -d` again: state is in the `hatch-data` volume, and running MicroVMs are picked up by the new process.

### State and Recovery

Everything `hatch` knows is in the SQLite file, so backing up the volume (or copying the file) is the whole backup story. If the file is lost, nothing needs to be repaired by hand: previews come back the next time CI registers them, MicroVMs that were running suspend when idle and expire within 8 hours, and the daily sweep workflow below removes leftover images.

### State in PostgreSQL

By default the state is kept in the SQLite file. With `DATABASE_URL` set it is kept in PostgreSQL instead, which suits runtimes without a disk of their own (Fargate and the like) and setups that already run a PostgreSQL for the previews.

```bash
DATABASE_URL=postgres://hatch:password@db.internal:5432/hatch
```

- `hatch` creates its tables (`hatch_envs`, `hatch_cleanups`, `hatch_schema_version`) on first start, so the user it connects as must be allowed to create tables. The `hatch_` prefix lets them share a database with an application.
- **Still exactly one instance.** Boots are deduplicated inside the process, not by the database. Avoid rolling deployments, which run the old and the new instance side by side.
- `hatch` reads the database once per preview request, so use a database in the same network (VPC) as `hatch`. While the database is unreachable previews answer `502`, and they recover by themselves once it is back.
- TLS options such as `sslmode` are interpreted by the Node.js [`pg`](https://node-postgres.com/features/ssl) client.
- There is no migration from the SQLite file. After switching, previews come back the next time CI registers their images, exactly as after losing the file.
- Backups are whatever the database already provides.

## Configuration

All settings are environment variables (`.env` locally, the container environment in production).

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `API_HOSTNAME` | Yes | — | Hostname for `/api/*` and `/admin` |
| `PREVIEW_BASE_DOMAIN` | Yes | — | Base domain for previews (`<envId>.<PREVIEW_BASE_DOMAIN>`) |
| `CI_WEBHOOK_SECRET` | Yes | — | Shared secret checked against the `X-CI-Secret` header |
| `AWS_REGION` | Yes | — | AWS region where Lambda MicroVMs run |
| `APP_TARGET_PORT` | No | `8080` | Listening port inside the MicroVM |
| `PORT` / `HOST` | No | `8787` / `0.0.0.0` | Address `hatch` listens on |
| `DATABASE_PATH` | No | `./data/hatch.db` | SQLite database file |
| `DATABASE_URL` | No | — | PostgreSQL connection URL (`postgres://…`). When set, the state is kept in PostgreSQL instead of the SQLite file (see [State in PostgreSQL](#state-in-postgresql)) |
| `COLD_START_LOADING_PAGE` | No | `true` | Return auto-reloading HTML (`503`) to browsers while booting |
| `ZOMBIE_TTL_DAYS` | No | `14` | Days after the last registration before an environment is destroyed automatically |
| `SWEEP_INTERVAL_SECONDS` | No | `60` | How often expired environments and due cleanup retries are processed |
| `AWS_ENDPOINT_URL` | No | — | Send AWS API calls to this URL instead of AWS, e.g. a local AWS Emulator (`AWS_ENDPOINT_URL_LAMBDA` takes precedence; `AWS_ENDPOINT_URL_LOGS` overrides CloudWatch Logs). Never set this in production |
| `AWS_MICROVM_EXECUTION_ROLE_ARN` | No | — | IAM execution role ARN passed to `RunMicrovm` |
| `AWS_EGRESS_NETWORK_CONNECTORS` | No | — | Comma-separated Egress Network Connector ARNs |
| `AWS_SHELL_INGRESS` | No | `false` | Set to `true` to start MicroVMs with shell access (see [Shell Access to a MicroVM](#shell-access-to-a-microvm)) |
| `ADMIN_LOGS_ENABLED` | No | `false` | Set to `true` to enable `/admin/envs/:envId/logs` using CloudWatch `FilterLogEvents` |
| `AWS_LOG_GROUP_PREFIX` | No | `/aws/lambda-microvms` | CloudWatch log group prefix used for Admin UI links and log fetching |
| `DESTROY_WEBHOOK_URL` | No | — | HTTP(S) webhook URL notified on Admin UI / idle TTL destroys (or `DELETE /destroy?notify=true`) |
| `DESTROY_WEBHOOK_SECRET` | No | `CI_WEBHOOK_SECRET` | Shared secret used for the `X-Hatch-Signature-256` HMAC-SHA256 webhook signature |
| `CF_ACCESS_TEAM_DOMAIN` | For Access | — | Cloudflare Access team domain (e.g. `your-team.cloudflareaccess.com`) |
| `CF_ACCESS_ADMIN_AUD` | For `/admin` | — | Access Application AUD protecting `<API_HOSTNAME>/admin` (fails closed with `503` if unset) |
| `CF_ACCESS_AUD` | No | — | Access Application AUD protecting preview subdomains (requires `CF_ACCESS_TEAM_DOMAIN`; previews are open when unset) |

AWS credentials are resolved by the standard AWS provider chain (instance or task role, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`, shared config and SSO).

## Shell Access to a MicroVM

A debugging aid for running commands inside a running preview (`bin/rails console` and the like), built on the shell access of AWS Lambda MicroVMs.

1. Set `AWS_SHELL_INGRESS=true` for `hatch` and restart it.
2. Restart the MicroVM (`POST /api/envs/<envId>/restart` or the Admin UI **Restart MicroVM** button). Shell access can only be attached when a MicroVM starts, so MicroVMs that were already running stay closed.
3. Look up `microvmId` in `GET /api/envs/<envId>/status`, select that MicroVM in the Lambda console and choose **Connect**. From the CLI, issue a token with `aws lambda-microvms create-microvm-shell-auth-token --microvm-identifier <microvmId> --expiration-in-minutes 30`.
4. Inside the shell, enter the application container (images built with [`build-microvm-image.sh`](actions/deploy/build-microvm-image.sh) automatically load runtime Config Vars into interactive shells and provide `hatch-exec`):

   ```bash
   ctr task ls
   ctr task exec -t --exec-id shell <task id> /bin/sh
   # Or run a command directly with runtime Config Vars and WORKDIR applied:
   ctr task exec -t --exec-id console <task id> hatch-exec bin/rails console
   ```

Things to know:

- Whoever connects needs `lambda:CreateMicrovmShellAuthToken` on their own IAM identity. `hatch` issues no shell tokens, so its role does not need that action.
- The setting changes `RunMicrovm` for every environment. If previews stop booting after you turn it on and the `hatch` log shows `RunMicrovm failed (403)`, add `lambda:PassNetworkConnector` to the `hatch` role. Whether naming an AWS-managed connector needs that action is not documented by AWS and has not been verified on real AWS.
- When enabled, `hatch` passes both the `HTTP_INGRESS` and the `SHELL_INGRESS` Network Connector to `RunMicrovm`, because naming any connector replaces the default (`HTTP_INGRESS` alone).
- A MicroVM is suspended after 5 minutes without requests to its endpoint. The AWS documentation does not say whether an open shell keeps it running; if your session drops, keep the preview open in a browser.
- AWS advises against attaching `SHELL_INGRESS` to production MicroVMs. Leave it off if you use `hatch` for anything other than previews.
- Attaching the connectors and issuing a token are covered by the AWS Emulator tests. Opening a shell on real AWS has not been verified yet.

## Management API

All `/api/envs` endpoints require the `X-CI-Secret` header. `:envId` must be a valid DNS label (lowercase alphanumeric and hyphens, 1–63 characters).

### List Environments

```bash
curl "https://api.preview.example.com/api/envs" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

Returns registered environments with their status as recorded by hatch (no AWS calls), most recently updated first. Destroyed and destroying environments are excluded.

```json
{
  "envs": [
    {
      "envId": "pr-123",
      "state": "running",
      "url": "https://pr-123.preview.example.com/",
      "imageIdentifier": "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:pr-123",
      "imageVersion": "3",
      "microvmId": "...",
      "metadata": {
        "title": "Add preview UI",
        "branch": "feat/ui",
        "commitSha": "0123456789abcdef",
        "sourceUrl": "https://github.com/org/repo/pull/123",
        "author": "alice"
      },
      "configKeys": ["FEATURE_FLAG"],
      "registeredAt": "2026-11-20T01:23:45.000Z",
      "updatedAt": "2026-11-24T05:00:00.000Z",
      "createdAt": "2026-11-24T05:01:10.000Z",
      "expiresAt": "2026-11-24T12:46:10.000Z",
      "zombieAt": "2026-12-08T05:00:00.000Z"
    }
  ]
}
```

`state` is one of `running` (a MicroVM is recorded and within its lifetime; if AWS terminated it early, the next preview request replaces it), `booting` or `idle` (registered, no MicroVM yet). `metadata` and `configKeys` appear when set (`configKeys` lists variable names only, never values). `zombieAt` is when the environment is destroyed automatically unless it is registered again. `cleanupPending` appears when AWS resources or teardown webhooks are queued for retry.

### Register an Image

```bash
curl -X POST "https://api.preview.example.com/api/envs/pr-123/register" \
  -H "Content-Type: application/json" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET" \
  -d '{
    "imageIdentifier": "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:pr-123",
    "metadata": { "title": "Add preview UI", "branch": "feat/ui", "commitSha": "01234567", "sourceUrl": "https://github.com/org/repo/pull/123", "author": "alice" }
  }'
```

`imageId` (alias for `imageIdentifier`), `imageVersion`, `metadata` (`title`, `branch`, `commitSha`, `sourceUrl`, `author`), and `config` (initial readable Config Vars), `secrets` (initial secret Config Vars) are optional. Registering again is safe: the previous MicroVM is terminated, existing runtime Config Vars are preserved when `config` is omitted, and the next request boots the new image.

### Check Status

```bash
curl "https://api.preview.example.com/api/envs/pr-123/status" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

Includes `metadata` and `configKeys` when present.

### Restart a MicroVM

```bash
curl -X POST "https://api.preview.example.com/api/envs/pr-123/restart" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

Terminates the running MicroVM (if any) without changing the registered image or Config Vars; the next request boots a fresh MicroVM. Returns `404` if the environment is not registered.

### Runtime Config Vars

```bash
curl "https://api.preview.example.com/api/envs/pr-123/config" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"

curl -X PATCH "https://api.preview.example.com/api/envs/pr-123/config" \
  -H "Content-Type: application/json" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET" \
  -d '{"vars":{"FEATURE_FLAG":"true","OLD_VAR":null}}'
```

Config Vars come in two kinds. A **var** is readable: `GET` returns it with its value and the Admin UI shows it. A **secret** is write-only: `GET` and the Admin UI list its name, and its value can be replaced or removed but never read back. Both reach the app the same way, as environment variables.

```bash
# {"envId":"pr-123","vars":{"FEATURE_FLAG":"true"},"secrets":["API_TOKEN"]}
curl "https://api.preview.example.com/api/envs/pr-123/config" -H "X-CI-Secret: $CI_WEBHOOK_SECRET"

curl -X PATCH "https://api.preview.example.com/api/envs/pr-123/config" \
  -H "Content-Type: application/json" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET" \
  -d '{"secrets":{"API_TOKEN":"..."}}'
```

Setting a key through `secrets` makes it a secret and setting it through `vars` makes it readable, whatever it was before; `null` in either removes it. A key cannot be given in both. The response to `PATCH` has the same shape as `GET`. On `register`, `config` sets readable vars and `secrets` sets secrets; giving either replaces the whole set, giving neither keeps it. In the Admin UI, new values are sensitive unless the "Sensitive" box is unticked. Config Vars stored by a version that did not have the two kinds are all treated as secrets.

`PATCH` merges `vars` (`null` removes a key), bumps the environment generation, and terminates any running MicroVM. On every `RunMicrovm` call, `hatch` sends `runHookPayload` containing `{"env":{"HATCH_ENV_ID":"pr-123","HATCH_PREVIEW_URL":"https://pr-123.preview.example.com/",...}}` (max 50 keys, 4,096 bytes serialized), so Config Vars act as the single source of truth for runtime configuration without rebuilding the MicroVM image. (For backward compatibility with images built without a `/run` hook, `hatch` falls back to booting without `runHookPayload` only when no user Config Vars are set.)

By default, [`build-microvm-image.sh`](actions/deploy/build-microvm-image.sh) automatically wraps your container image—without modifying your `Dockerfile`—with the single statically linked Go binary built from [`actions/deploy/hatch-run-hook/`](actions/deploy/hatch-run-hook/) (no Node.js, Ruby, or libc required in the base image), and enables the `/ready` + `/run` hooks on port `9000`. On every `/run`, the wrapper:

1. Merges `runHookPayload` `env` overrides into the environment (ignoring reserved wrapper control keys such as `HATCH_ENV_FILE`, which are only honored from the image environment)
2. Writes `/tmp/hatch-runtime-env.sh` (`0600`) so interactive shells (`AWS_SHELL_INGRESS`) and `hatch-exec` see the exact same Config Vars (e.g. `bin/rails console`)
3. Starts the application with the merged environment and answers the hook right away, without waiting for the app to listen (the `/run` hook is limited to 60 seconds, and an app restored from a snapshot starts from a cold disk). For the first 3 minutes of a MicroVM, `hatch` treats a `502` from it as "still starting": browsers see the cold-start page and other retryable requests are held until the app answers. If the app exits, the wrapper exits too, so the MicroVM terminates; when that happens while the app is starting, `hatch` reports the preview unavailable and waits 30 seconds before booting it again

### Destroy an Environment

```bash
curl -X DELETE "https://api.preview.example.com/api/envs/pr-123/destroy" \
  -H "X-CI-Secret: $CI_WEBHOOK_SECRET"
```

Terminates the running MicroVM, deletes the image, and removes the environment. Returns `502` with the leftovers in `cleanupPending` if any AWS cleanup call or teardown webhook fails; they are retried automatically every 10 minutes. Destroying an unknown environment succeeds.

When `DESTROY_WEBHOOK_URL` is configured, `hatch` emits a signed `POST` (`X-Hatch-Event: env.destroyed`, `X-Hatch-Timestamp`, `X-Hatch-Signature-256: sha256=<hmac-sha256("${timestamp}.${body}", secret)>`) when an environment is destroyed via the Admin UI (`reason: "admin"`), idle TTL sweep (`reason: "zombie"`), or `DELETE /destroy?notify=true` (`reason: "api"`). Plain `DELETE /destroy` skips the webhook unless `?notify=true` is passed.

## CI Integration (GitHub Actions)

Example workflows for your application repository are provided in [`examples/github-actions/`](examples/github-actions/). They assume an external database (PostgreSQL) where each PR gets its own isolated database.

| Workflow | Trigger | Purpose |
| :--- | :--- | :--- |
| [`preview-deploy.yml`](examples/github-actions/preview-deploy.yml) | PR open / update / label | Create GitHub Deployment → push app image to ECR → set up/migrate PR DB → build/update MicroVM image → register image + PR metadata (and initial `DATABASE_URL` Config Var) with `hatch` → prune old versions → comment preview URL & update Deployment status |
| [`preview-cleanup.yml`](examples/github-actions/preview-cleanup.yml) | PR close / unlabel / manual | Destroy environment via `hatch` → drop PR DB → delete ECR tag & S3 build artifacts → mark GitHub Deployments `inactive` |
| [`preview-sweep.yml`](examples/github-actions/preview-sweep.yml) | Daily / manual | Clean up leftover DBs and MicroVM images for closed PRs |

### Deploy Action

[`actions/deploy`](actions/deploy/action.yml) is the part of a deploy that is the same for every application: it builds the MicroVM image from your container image, registers it with `hatch`, writes Config Vars and prunes old image versions. Building the container image and preparing the database stay in your workflow, because they differ per application.

```yaml
- uses: kiyo-e/hatch-server/actions/deploy@<commit SHA>
  with:
    env-id: pr-${{ github.event.pull_request.number }}
    container-image: ${{ steps.image.outputs.pinned }} # <registry>/<repository>@sha256:...
    artifact-bucket: ${{ vars.PREVIEW_ARTIFACT_BUCKET }}
    build-role-arn: ${{ vars.PREVIEW_BUILD_ROLE_ARN }}
    api-base-url: ${{ vars.HATCH_API_BASE_URL }}
    ci-secret: ${{ secrets.CI_WEBHOOK_SECRET }}
    seed-secrets: ${{ env.PREVIEW_SEED_SECRETS }} # JSON object, e.g. {"DATABASE_URL":"..."}
```

Run it after AWS credentials are configured (for example with `aws-actions/configure-aws-credentials`). The action receives the CI secret and your Config Vars, so pin a commit SHA rather than a branch.

| Input | Required | Description |
| :--- | :--- | :--- |
| `env-id` | yes | Environment ID on `hatch`; the subdomain of the preview URL (e.g. `pr-123`) |
| `container-image` | yes | Application image in the same account's ECR, pinned by digest |
| `artifact-bucket` | yes | S3 bucket for the build artifact |
| `build-role-arn` | yes | IAM role the MicroVM image builder assumes |
| `api-base-url` | yes | Base URL of the `hatch` Management API |
| `ci-secret` | yes | `CI_WEBHOOK_SECRET` of the `hatch` server |
| `image-name` | | MicroVM image name (default `preview-<env-id>`) |
| `local-image` | | The same image in the local Docker daemon, if loaded |
| `aws-region` | | Defaults to the `AWS_REGION` environment variable |
| `egress-connector` | | Egress network connector ARN, for resources inside a VPC |
| `minimum-memory-mib` | | Minimum memory of the MicroVM in MiB |
| `environment` | | JSON object of environment variables baked into the image (readable by anyone who can read the image configuration; not for secrets) |
| `vars` / `secrets` | | JSON objects of readable / secret Config Vars, written on every deploy |
| `seed-vars` / `seed-secrets` | | JSON objects of readable / secret Config Vars, written only for keys the environment does not have yet, so a value changed in the Admin UI survives the next deploy |
| `metadata` | | JSON object shown in the Admin UI (`title`, `branch`, `commitSha`, `sourceUrl`, `author`) |
| `wrap-run-hook` | | `false` boots the image as it is, without the `/run` hook wrapper (default `true`) |
| `run-hook-timeout-seconds` | | Timeout of the `/run` hook (default `60`) |
| `keep-versions` | | Successful image versions to keep; `0` skips pruning (default `2`) |

Outputs: `image-arn`, `image-version`, and `env-existed` (`true` when `hatch` already had the environment).

### Image Strategy

- **Container images (ECR)**: Pushed with tag `pr-<number>-<branch>` (invalid characters replaced with `-`), overwriting the same tag on subsequent pushes. Untagged images are expired by the ECR lifecycle policy ([`examples/aws/ecr-lifecycle-policy.json`](examples/aws/ecr-lifecycle-policy.json)). Use a dedicated ECR repository for previews.
- **MicroVM images**: One image per PR (`preview-pr-<number>`), adding a new version via `update-microvm-image` on each push. This keeps image count proportional to open PRs (limit: 100/region) while keeping only the latest 2 versions (limit: 50/image; the previous version is retained briefly in case a terminating MicroVM still references it). Set `PREVIEW_REQUIRED_LABEL` (e.g. `preview`) to build previews opt-in by PR label and stay well below the 100-image regional quota; removing that label triggers `preview-cleanup.yml` automatically, and `preview-cleanup.yml` also supports `workflow_dispatch` with a `pr_number` input.
- Re-registering the same ARN in `hatch` terminates the old MicroVM so the next request boots the newest version.
- MicroVMs run on `arm64`, so container images are built for `arm64`. [`build-microvm-image.sh`](actions/deploy/build-microvm-image.sh) pins the app image by digest (`FROM`), adds metadata and the `/run` hook wrapper (`WRAP_RUN_HOOK=true` by default, preserving the base image's `ENTRYPOINT`, `CMD`, `WORKDIR`, and `USER`), and enables the `/ready` + `/run` hooks.

### Database Setup & Cleanup

- By default, `PREVIEW_DB_SETUP_COMMAND` (default: `bin/rails db:prepare`) runs against the built container image in CI (with the readable Config Vars from `GET /api/envs/:envId/config`; secrets are not returned, so the command does not get them) and must be idempotent. If you want separate first-boot creation/seeding vs. subsequent migration commands in CI, set `PREVIEW_DB_POSTDEPLOY_COMMAND` (runs when the PR database does not exist yet) and/or `PREVIEW_DB_RELEASE_COMMAND` (runs when it already exists; default `bin/rails db:migrate`). The GitHub runner must be able to reach the database (use a self-hosted runner or an ECS one-off task if the DB is in a private VPC).
- To let MicroVMs reach a VPC database, create an egress Network Connector and set `PREVIEW_EGRESS_CONNECTOR` (at image build time) and `AWS_EGRESS_NETWORK_CONNECTORS` in `hatch` (at runtime).
- `preview-sweep.yml` runs daily to clean up databases and MicroVM images that remain if `preview-cleanup.yml` fails or an environment is destroyed via `ZOMBIE_TTL_DAYS` / the Admin UI.

### Setup

1. Copy the 3 workflows into `.github/workflows/` in your application repository. `preview-deploy.yml` calls the [deploy action](#deploy-action) from this repository, so there are no scripts to copy; pin it to a commit SHA.
2. Provision the required AWS resources using the example policies in [`examples/aws/`](examples/aws/):
   - Dedicated ECR repository (`ecr-lifecycle-policy.json`)
   - S3 bucket for build artifacts (`s3-lifecycle-configuration.json`, expires artifacts after 7 days)
   - MicroVM build IAM role (`build-role-policy.json`, `build-role-trust-policy.json`)
   - GitHub OIDC provider (`token.actions.githubusercontent.com`) and CI IAM role (`ci-role-policy.json`, `ci-role-trust-policy.json` — scope `sub` to your repo for `pull_request` and `ref:refs/heads/main` for daily sweep)
3. Configure repository variables (`vars`) and secrets:

| Name | Type | Example |
| :--- | :--- | :--- |
| `AWS_REGION` | vars | `ap-northeast-1` |
| `PREVIEW_CI_ROLE_ARN` | vars | `arn:aws:iam::123456789012:role/app-preview-ci` |
| `PREVIEW_ECR_REPOSITORY` | vars | `app-preview` |
| `PREVIEW_ARTIFACT_BUCKET` | vars | `app-preview-artifacts` |
| `PREVIEW_BUILD_ROLE_ARN` | vars | `arn:aws:iam::123456789012:role/app-preview-microvm-build` |
| `HATCH_API_BASE_URL` | vars | `https://api.preview.example.com` |
| `PREVIEW_BASE_DOMAIN` | vars | `preview.example.com` |
| `PREVIEW_REQUIRED_LABEL` | vars (optional) | `preview` (opt-in preview deploys by label) |
| `PREVIEW_DB_SETUP_COMMAND` | vars (optional) | `bin/rails db:prepare` |
| `PREVIEW_DB_POSTDEPLOY_COMMAND` | vars (optional) | `bin/rails db:prepare db:seed` |
| `PREVIEW_DB_RELEASE_COMMAND` | vars (optional) | `bin/rails db:migrate` |
| `PREVIEW_EGRESS_CONNECTOR` | vars (optional) | ARN of your egress Network Connector |
| `CI_WEBHOOK_SECRET` | secrets | Same value as `CI_WEBHOOK_SECRET` in `hatch` |
| `PREVIEW_DATABASE_URL_BASE` | secrets | `postgres://user:pass@db.example.internal:5432` (without DB name) |

> [!NOTE]
> `DATABASE_URL` is seeded as a runtime Config Var on the initial `register` call (not baked into the MicroVM image), so subsequent deploys keep any overrides edited in `hatch`. Use a dedicated DB user scoped strictly to preview databases.

## Reverse Proxy & Framework Notes

When proxying requests, `hatch` sets `X-Forwarded-Host: <envId>.<PREVIEW_BASE_DOMAIN>` and `X-Forwarded-Proto: https`, while the `Host` header seen by the app is the MicroVM endpoint (`*.lambda-microvm.<region>.on.aws`).

### Rails

Configure `config/environments/production.rb` (or `staging.rb`) so Host Authorization and ActionCable accept both headers:

```ruby
# Rails wraps patterns in \A...(:port)?\z automatically; omit \A / \z here.
config.hosts << /[a-z0-9-]+\.preview\.example\.com/
config.hosts << /[a-z0-9-]+\.lambda-microvm\.[a-z0-9-]+\.on\.aws/

config.action_cable.allowed_request_origins = [%r{\Ahttps://[a-z0-9-]+\.preview\.example\.com\z}]
```

`hatch` keeps the request path, query string, headers and body, streams responses as they are produced, and returns redirects to the browser instead of following them. Two details follow from proxying with the Fetch API: dot segments in a path are resolved before forwarding (`/a/../b` reaches the app as `/b`), and a compressed response from the app is decoded by `hatch` and sent on uncompressed, leaving compression towards the browser to the proxy in front (Cloudflare).

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and PR guidelines.

## License

[MIT](LICENSE)
