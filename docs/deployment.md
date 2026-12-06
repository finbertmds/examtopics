# Deployment

> Any deployment, workflow dispatch, push or merge to `master`, Render change, MongoDB Atlas change or AWS mutation needs explicit human approval. See `AGENTS.md`, `docs/policies/aws-cost-guardrails.md` and `docs/policies/aws-deployment-approval.md`.

## Production: Render (current)

| Workflow | Trigger | What it does |
|---|---|---|
| `.github/workflows/deploy.yml` | push to `master` touching `examtopics-practice/**`, or manual dispatch | Calls the Render deploy API for the frontend static site |
| `.github/workflows/deploy-backend.yml` | push to `master` touching `examtopics-backend/**`, or manual dispatch | Builds `examtopics-backend/` (context limited by `.dockerignore`), pushes `ngovanhuy0241/examtopics-backend:latest` to Docker Hub, then calls the Render deploy API |
| `.github/workflows/deploy-staging.yml` | push to `develop` touching app/deploy paths, or manual dispatch on `develop` | **AWS staging, not production**: CI, key-free build job, then Lambda alias release and S3 frontend upload with access keys from the `staging` environment ([guide](migration/github-actions-staging.md)) |
| `.github/workflows/docker.yml` | manual dispatch on `master` only | `go build` + `go test -short`, then pushes `ghcr.io/<owner>/examtopics:latest` (multi-arch) through the `package-release` environment |

Facts and gaps (verified from YAML):
- **No tests run before the Render deploys.** No PR or push test workflow exists. Merging to `master` *is* a production deploy.
- The backend image is tagged only `:latest`. Rollback relies on Render's deploy history.
- Workflows set `permissions: {}` at workflow level and `persist-credentials: false`. Secrets are passed through environment variables with `:?` guards.
- Actions use mutable major tags, and Render deploys have no environment approval gate. The owner accepted these risks (SEC-10).
- Render service settings, environment variables, custom headers and branch protection are NOT VERIFIED from the repository.

Secrets (names): `RENDER_API_KEY`, `RENDER_SERVICE_ID`, `RENDER_BACKEND_SERVICE_ID`, `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN`, `GITHUB_TOKEN`.

### Backend container

`examtopics-backend/Dockerfile`:
- Base image `node:26.12.1-alpine`.
- Runs `npm ci --omit=dev` and as non-root user `nodejs` (1001).
- Exposes 3001, with a `HEALTHCHECK` on `/health`.
- `.dockerignore` allowlists only manifests and runtime JS directories, so `.env`, the encrypted archive and the ownership manifest stay out of the image.

### Pre-deploy prerequisites

- MongoDB must support transactions (Atlas replica set) for exam mutations (`docs/audit/sec-07-exam-mutations.md`).
- SEC-04 ownership backfill must be completed and verified before or with the ownership code (`docs/audit/sec-04-question-ownership.md`). **Production status: NOT VERIFIED.** The code is already on `master`.
- Production must set distinct private `JWT_SECRET` and `SESSION_SECRET`. Startup fails otherwise (`utils/authSecrets.js`).
- Production must also set `FRONTEND_URL`, `GOOGLE_CALLBACK_URL` and the OAuth client variables (names in `env.example`). Question reports are stored in MongoDB; the Google Sheets variables are no longer used.

Use the `release-readiness` skill (`.claude/skills/release-readiness/`) before any merge to `master`.

## Staging: AWS (GitHub Actions)

- Source deployment: push `develop` (or *Run workflow* on `develop`) → [`.github/workflows/deploy-staging.yml`](../.github/workflows/deploy-staging.yml) → reusable CI → selective Lambda ZIP / frontend build in a job with no secrets (artifacts with SHA-256) → deploy job with no npm/node: hash check, stale-commit check → account, region, Free plan, credits and spend check → `update-function-code --publish` → `live` alias → public `/health/readiness` (aliases move back on failure) → S3 frontend publication. One run at a time (`concurrency: deploy-staging`).
- Credentials: access keys of a dedicated IAM user ([`deploy/github/iam/deploy-user-policy.json`](../deploy/github/iam/deploy-user-policy.json)) stored only in the GitHub Environment `staging`, limited to `develop`. Setup, rollback and key rotation: [GitHub Actions staging guide](migration/github-actions-staging.md). The IAM user, keys and Environment are not created by these files; first deployment remains NOT VERIFIED.
- `deploy/codebuild/` is kept for reference only; the workflow reuses its `package_backend.py` and `deploy_support.py`. The CodeBuild project is not run.

- Terraform in `infra/terraform/staging/`, region `ap-southeast-2` (Sydney), `allowed_account_ids` pinned by variable. CloudFront's ACM certificate remains in `us-east-1`. Terraform also issues both ACM certificates and manages the DNS-only Cloudflare records (two validation CNAMEs, `staging.examtopics` → CloudFront, `staging.api.examtopics` → API Gateway) in the `finbert.ngo` zone with a token from `CLOUDFLARE_API_TOKEN`; production records are never managed there:
  - API Gateway HTTP API (`$default` route, 2 rps / burst 5 throttle, `execute-api` endpoint disabled) on the custom domain `staging.api.<domain>` (REGIONAL, ACM certificate in `ap-southeast-2`)
  - Two arm64 Lambda functions from one ZIP (`examtopics-staging-api`, `examtopics-staging-bulk-worker`), each with a `live` alias that CodeBuild moves; no VPC, EC2, Elastic IP, ECR or Docker
  - Bulk import: private versioned S3 bucket (one-day lifecycle) and SQS queue with DLQ
  - Secrets Manager runtime secret `/examtopics/staging/runtime` (five JSON keys, value written outside Terraform)
  - Private S3 + CloudFront with OAC and a routing function
  - CloudWatch alarms on DLQ messages and API `Errors` (no actions)
  - Database: staging Atlas M0 project in Tokyo for now, allowlist `0.0.0.0/0` (Lambda has no fixed egress IP); production Atlas unchanged
  - AWS Budget (only when `budget_alert_email` is supplied)
- State is **local** (no backend block). `.gitignore` excludes state, plans and tfvars.
- Offline tests: `terraform test` with `mock_provider` (`tests/staging.tftest.hcl`, `tests/serverless.tftest.hcl`).
- Estimated Sydney serverless base cost: about $1.95/month before credits/tax (serverless rates not yet re-checked against the Sydney catalog). The provisional CodeBuild-inclusive model is $4.75 with a planning allowance of about $6 against the $20 budget; a request flood at the 2 rps throttle could add about $13.73; selected regional CodeBuild pricing and actual duration must be verified before enabling automation ([cost assumptions](migration/aws-staging-costs.md#codebuild-webhook-addition)).
- Architecture and Console review: [AWS staging Mermaid diagrams](migration/aws-staging-architecture.md).
- Procedure: `docs/migration/aws-staging-runbook.md`. Approval: the report template in `docs/policies/aws-deployment-approval.md`.

## Rollback

- Render: redeploy the previous successful deploy from Render. There is no versioned backend image tag.
- SEC-04 data cutover: follow "Recover from a failed cutover" in `docs/audit/sec-04-question-ownership.md`.
- AWS staging: follow "Rollback and production migration" in `docs/migration/aws-staging-runbook.md`.
