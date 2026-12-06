# ExamTopics AWS staging runbook

For the reusable Vietnamese walkthrough with sanitized examples, troubleshooting, repeat releases and production preparation, see [Hướng dẫn triển khai ExamTopics lên AWS](huong-dan-deploy-aws.md).

## Architecture

See the [Mermaid architecture and AWS Console review guide](aws-staging-architecture.md) for traffic flows, runtime dependencies and the resource checklist.

`staging.examtopics.finbert.ngo` serves the React build from CloudFront and a private, versioned S3 REST origin. A CloudFront Function rewrites the application's browser routes to `index.html` and preserves origin errors for missing static files and exam data. The viewer uses an ACM certificate in `us-east-1` and redirects HTTP to HTTPS. Regional resources use Sydney (`ap-southeast-2`); CloudFront and IAM are global services. The Terraform provider sets the region explicitly and does not change the operator's AWS CLI profile.

`staging.api.examtopics.finbert.ngo` is an API Gateway HTTP API custom domain (REGIONAL endpoint, `TLS_1_2`) with an ACM certificate in **`ap-southeast-2`**, supplied as `api_certificate_arn` and issued outside Terraform. One `$default` route sends every request to the Express Lambda `examtopics-staging-api` through its `live` alias (payload 2.0). The default `execute-api` endpoint is disabled. The stage throttles at 2 requests/second with a burst of 5, and access logs hold request metadata only (no IP or user agent) for seven days. API Gateway has no CORS or authorizer: Express keeps CORS, the Origin gate and authentication. Bulk import uses a private, versioned bucket `examtopics-staging-bulk-<account>` (one-day lifecycle on `imports/`, CORS POST only from the frontend origin), the SQS queue `examtopics-staging-bulk` with DLQ `examtopics-staging-bulk-dlq`, and the worker Lambda `examtopics-staging-bulk-worker` on its `live` alias (batch 1, at most two concurrent invocations). Both functions run arm64 `nodejs26.x` outside any VPC; runtime availability in Sydney is not yet verified. Staging has no EC2 host, Elastic IP, VPC, ECR repository, Docker, Caddy or Session Manager access. The Secrets Manager secret `/examtopics/staging/runtime` holds the backend secrets as a JSON object; Terraform creates only its metadata and the operator supplies the value separately. Terraform creates the functions from a bootstrap ZIP and then ignores their code and alias versions; [CodeBuild](codebuild-develop.md) publishes releases. The staging database stays on Atlas M0 in Tokyo for now and may move to Sydney later; Lambda reaches it across regions (expect roughly 100 ms or more per round trip, and measure it).

Use a dedicated standalone AWS staging account and the [staging Terraform root](../../infra/terraform/staging). Use a separate Atlas staging project or cluster, a database user restricted to the staging database and synthetic fixtures. Use staging Google OAuth credentials and test users. Keep Render serving production throughout staging. Production Atlas, Render production and production DNS are unchanged by this design.

## Local validation

Use the Node version in `.nvmrc`. Run Terraform with no AWS credentials or profile. The provider download uses the public HashiCorp registry. The included test files use a mock AWS provider and run only plan-mode assertions locally.

```sh
terraform -chdir=infra/terraform/staging fmt -check -recursive
terraform -chdir=infra/terraform/staging init -backend=false -input=false -lockfile=readonly
terraform -chdir=infra/terraform/staging validate
terraform -chdir=infra/terraform/staging test
python3 -m unittest discover -s deploy/codebuild -p 'test_*.py'
```

The mock tests (`tests/staging.tftest.hcl`, `tests/serverless.tftest.hcl`) cover private S3 access, budget notifications, cross-account and wrong-region certificate rejection (frontend and API), the `finbert.ngo` hostnames, CloudFront alias and CSP, the Lambda runtime/environment (no secrets or `TRUST_PROXY`), per-function IAM, reserved concurrency and input bounds. If validation fails with a provider handshake error, inspect the provider's diagnostic output before changing versions. A sandbox error such as `listen unix ... bind: operation not permitted` means the local provider socket is blocked; rerun the reviewed offline check in an authorized environment that permits local sockets, without AWS credentials. Live planning, release publication and integration verification remain subject to separate approval.

Before preparing a live plan, review the [cost guardrails](../policies/aws-cost-guardrails.md), [deployment approval policy](../policies/aws-deployment-approval.md), [cost estimate](aws-staging-costs.md), [security audit](../audit/security-report.md), and QA verdict. Failed relevant tests and unresolved Critical or High findings block deployment. The local SEC-03 and SEC-04 patches still require approved staging verification. Rehearse the [question ownership cutover](../audit/sec-04-question-ownership.md) with verified fixtures before deploying against any database with legacy questions.

1. With authorized reads, verify the distinct staging account, active Free plan, expiration, actual USD credit balance of at least $20 and current reported monthly spend. Confirm exact service features, Free-plan eligibility and how credits apply. Record read timestamps and credit treatment. Preserve the Free plan and stop on a failed check.
2. Use the frontend hostname `staging.examtopics.finbert.ngo` in the existing Cloudflare DNS zone. Request an issued, non-exportable public ACM certificate for it in **`us-east-1`**, and a second one for `staging.api.examtopics.finbert.ngo` in **`ap-southeast-2`**, both using DNS validation. Obtain separate approvals for each ACM issuance, Cloudflare DNS validation, Atlas change or Google change. Retain DNS certificate validation records for renewal. No Route 53 hosted zone or nameserver change is needed.
3. An authorized operator prepares a private input file with `staging_domain = "staging.examtopics.finbert.ngo"`, the verified `staging_account_id`, Virginia `frontend_certificate_arn`, Sydney `api_certificate_arn`, and `lambda_package_path`/`lambda_package_sha256` for the bootstrap ZIP. Agents must not read or print `*.tfvars`. Fill `budget_alert_email` only when including the $20 AWS Budget and its notifications in the exact approval.
4. Keep Terraform's local state, saved plans and backups on restricted encrypted storage with a designated operator. Back up state securely before and after each approved apply. Any move to a remote backend requires its own approval for the backend and state operation.
5. Separate billing, planning, provisioning, secret-writing and release permissions. Each Lambda role is least-privilege per function, its S3 statements require `s3:ResourceAccount`, and its trust policy allows only Lambda in the account. Bind provisioning to the approved staging resources, including `iam:PassRole` restricted to the two function roles with `iam:PassedToService=lambda.amazonaws.com`. The CodeBuild deploy role can only publish versions of the two functions and move their `live` aliases (see [CodeBuild setup](codebuild-develop.md)).

## Domain targets

| Environment | Web | API |
| --- | --- | --- |
| Staging | `https://staging.examtopics.finbert.ngo` | `https://staging.api.examtopics.finbert.ngo` |
| Production | `https://examtopics.finbert.ngo` | `https://api.examtopics.finbert.ngo` |

The staging input means the full frontend hostname: `staging_domain = "staging.examtopics.finbert.ngo"`. The API inserts `api.` after `staging.`. The API hostname is the same as in the earlier EC2 design, so the session cookie stays same-site, the Google redirect URI (`https://staging.api.examtopics.finbert.ngo/auth/google/callback`) and `REACT_APP_BACKEND_URL` are unchanged. Operators must update existing private input files separately; agents have not read or changed those files. Production domains require a separately approved production configuration and traffic cutover.

## Historical preflight (EC2 design)

On November 21, 2026 an authorized read-only preflight verified the planning role identity, a Sydney AL2023 AMI for the EC2 API host and the `us-east-1` certificate for the old frontend hostname `app.staging.finbert.ngo`. That record is historical: the EC2 host, AMI input `api_ami_id` and old domains are no longer used, and the old certificate does not cover the current frontend hostname. The approval for that preflight cannot be reused. Free-plan/credit refresh, current monthly spend, effective IAM policy review and live Terraform planning remain outstanding before deployment approval. Do not use a broad administrator session for agent Terraform planning or fall back to it on access denial; keep billing/credit monitoring access separate from planning and deployment.

## Cloudflare DNS and application origins

Create records only after approval for the exact DNS operation. In the existing `finbert.ngo` zone use **DNS only** (no Cloudflare proxy), with TTL Auto:

| When | Type | Name in Cloudflare | Target |
| --- | --- | --- | --- |
| Before the Terraform plan, for each ACM validation (`us-east-1` frontend, `ap-southeast-2` API) | CNAME | Exact validation name supplied by ACM | Exact validation value supplied by ACM |
| After the approved apply | CNAME | `staging.examtopics` | Terraform output `frontend_distribution_domain` |
| After the approved apply | CNAME | `staging.api.examtopics` | Terraform output `api_domain_target` |

Do not invent the validation records or deployment targets. Wait for each certificate to be `Issued` before using its ARN in a live plan, and keep its validation CNAME for renewal. If an older **A record** for `staging.api.examtopics` points at the EC2 Elastic IP, **delete it before the apply that releases that IP** (deployment step 5), then create the CNAME after the apply. A record left on a released Elastic IP would send browsers, session cookies and OAuth callbacks for the staging API host to whoever is given that IP next. Cloudflare does not allow an A record and a CNAME on the same name. Remove any stale API AAAA record. Keep apex, `www`, email and existing production records unchanged. If CAA records restrict certificate issuance, review their effect on ACM before proposing a separately approved DNS change.

| Setting | Staging value |
| --- | --- |
| Release `api_url` / frontend `REACT_APP_BACKEND_URL` | `https://staging.api.examtopics.finbert.ngo` (Terraform output `api_url`) |
| Release `frontend_url` / frontend `REACT_APP_FRONTEND_URL` | `https://staging.examtopics.finbert.ngo` |
| Lambda `FRONTEND_URL` | `https://staging.examtopics.finbert.ngo` (set by Terraform) |
| Lambda `GOOGLE_CALLBACK_URL` | `https://staging.api.examtopics.finbert.ngo/auth/google/callback` (output `google_callback_url`) |

Register that exact callback URL in the staging Google OAuth client. The function environment holds only `NODE_ENV=production`, `FRONTEND_URL`, `RUNTIME_SECRET_ID`, `BULK_BUCKET`, `BULK_QUEUE_URL`, `GOOGLE_CALLBACK_URL` and `MONGO_MAX_POOL_SIZE=2`; `TRUST_PROXY` is unset. Backend secrets stay in the runtime secret, separate from public frontend build settings.

This procedure is for the first serverless deployment. If resources or state already exist, stop and inventory them with separately authorized access. Changing a provider region does not migrate resources, and global IAM/CloudFront names and S3 bucket names can conflict. Do not discard state to work around a conflict.

## Deployment steps

Each numbered step is a separate operation that needs its own explicit human approval under the [deployment approval policy](../policies/aws-deployment-approval.md). Approval of one step does not authorize the next, a retry, or a rollback. Use Bash for the shell examples.

1. **Account check.** With authorized read-only access, verify the Free plan, credits of at least $20 and current spend, as above. Stop on any failed check.
2. **API certificate.** Request a public ACM certificate in `ap-southeast-2` for `staging.api.examtopics.finbert.ngo` and add its validation CNAME in Cloudflare (DNS only). Wait for `Issued` and record the ARN for `api_certificate_arn`.
3. **Bootstrap ZIP (local).** From a reviewed commit, build the Lambda package locally and record its SHA-256 (base64) in the private input file, never committed. The script copies an allowlist of backend files, runs `npm ci --omit=dev --ignore-scripts`, refuses `.env*`, `*.pem` and `client_secret_*` in app code, and writes a reproducible ZIP.

   ```sh
   python3 deploy/codebuild/package_backend.py build/examtopics-backend-lambda.zip
   ```

4. **Plan.** Before planning, confirm that `nodejs26.x` is offered in `ap-southeast-2` (the provider accepts it offline, so an unsupported runtime fails only at apply), and with authorized read-only access check whether the ECR repository still holds images: `aws_ecr_repository.api` has no `force_delete`, so a non-empty repository fails its destroy and leaves a partial apply. Decide to keep or delete the images; deleting them is a separately approved operation before the plan. Confirm the provisioning identity can pass the two Lambda roles, create the HTTP API access-log delivery (`logs:CreateLogDelivery`, `PutResourcePolicy`, `DescribeResourcePolicies`, `GetLogDelivery`, `UpdateLogDelivery`, `DeleteLogDelivery`, `ListLogDeliveries`) and, if it does not exist yet, the API Gateway service-linked role. Then, with authorized read-only planning access, save a plan for the exact staging account, `ap-southeast-2`, root and state. Review `terraform show` locally: on an existing EC2 staging it destroys the EC2 instance, Elastic IP, VPC and network, instance profile, the old `staging-runtime` inline policy, ECR repository and lifecycle policy, the `/examtopics/staging/api-environment` secret and the EC2 status alarm; it updates in place `aws_iam_role.api` (same name `examtopics-staging-api`, trust changes from EC2 to Lambda in this account; stop if it shows replacement) and the frontend response headers policy (CSP `connect-src`); and it creates the HTTP API and custom domain, the two functions and aliases, the bulk bucket/queue/DLQ, the runtime secret, the worker role, both inline policies, log groups and the two alarms. A draft resource list is in [the approval-report draft](aws-staging-serverless-approval-draft.md); the saved plan wins over it. Compute the saved plan's SHA-256. Include the exact actions, digest, security impact, current spend, projected gross cost and rollback in the [approval report](../policies/aws-deployment-approval.md). Stop on an account mismatch, foreign state or projected monthly total over $20. Archive or delete any older local `release.tfplan` first so it cannot be confused with the new digest.
5. **Remove the old API A record, then apply.** Disable the CodeBuild webhook (or hold pushes to `develop`) until step 9 is complete, so no build runs with the old project settings. If `staging.api.examtopics` is still an A record to the Elastic IP, first delete it in Cloudflare and remove the Elastic IP `/32` entry from the staging Atlas allowlist (separately approved DNS and Atlas changes; the staging API is offline until step 8) and confirm the record no longer resolves. Never apply a plan that releases the Elastic IP while a DNS record or allowlist entry still points at it. To avoid the outage instead, use the two-phase migration in [huong-dan-deploy-aws.md §4.4](huong-dan-deploy-aws.md#44-khi-chuyển-từ-staging-ec2-cũ-hai-giai-đoạn): a targeted plan that only creates the serverless resources, the DNS switch to the CNAME, then the full plan that destroys EC2. Each phase has its own saved plan and approval. The ECR repository has no `force_delete`, so a destroy fails while it still holds images; decide on image cleanup as a separately approved step. Then obtain `APPROVE AWS STAGING APPLY <PLAN_ID> <ACCOUNT_ID>` for the exact report. Recheck identity, root/state, plan digest, costs, current credits and Free-plan status, then apply only that saved plan with short-lived credentials. Do not use `-auto-approve` as a substitute for approval. Record completion and outputs securely. A changed plan or partial-failure retry requires fresh approval. This approval does not cover DNS, secrets, Atlas or releases.
6. **Runtime secret.** Write the value of `runtime_secret_arn` as a JSON object with exactly these five keys for the staging Atlas project and staging OAuth client: `MONGO_URI`, `JWT_SECRET`, `SESSION_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. There are no Google Sheets or service-account keys. Write it from a `0600` temporary file outside the checkout with `--secret-string file://`, never inline on the command line, and delete the file afterwards. Keep secret payloads out of Terraform, shell history, stdout, logs and session transcripts.

   ```sh
   (
     set -eu
     umask 077
     secret_file=$(mktemp)
     trap 'rm -f "$secret_file"' EXIT
     # Fill "$secret_file" with an editor; do not echo values.
     aws secretsmanager put-secret-value --region ap-southeast-2 \
       --secret-id "$runtime_secret_arn" --secret-string "file://$secret_file" \
       --query VersionId --output text
   )
   ```

   | Key | Staging value |
   | --- | --- |
   | `MONGO_URI` | TLS SRV URI for the staging-only database |
   | `JWT_SECRET`, `SESSION_SECRET` | Independent, strong random staging values |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Staging OAuth client credentials |

   Lambda loads the secret at cold start and never reads dotenv. A missing key returns 503, and after a failure it waits 30 seconds before retrying.
7. **Atlas allowlist.** Lambda has no fixed egress IP. Set the **staging** Atlas project allowlist to `0.0.0.0/0` (protection rests on TLS and database authentication); the old Elastic IP `/32` entry was already removed in step 5. This is a separate Atlas approval and must not touch the production Atlas project. Verify the isolated project, TLS and database user privileges.
8. **API DNS.** Create the Cloudflare `staging.api.examtopics` record as a DNS-only CNAME pointing at `api_domain_target` (the old A record was already deleted in step 5), and create the frontend CNAME if it does not exist yet.
9. **CodeBuild project.** Update the environment variables, deploy-role policy and privileged mode (off) as described in [CodeBuild setup](codebuild-develop.md), then re-enable the webhook. Terraform configuration changes (environment, memory, timeout, runtime) reach the `live` alias only with the next release, so release after such an apply and never apply while a build is running.
10. **First release.** Start a manual build from `develop`. It publishes Lambda versions, moves both `live` aliases, checks `/health/readiness` and then publishes the frontend (assets first, `index.html` last with `no-cache`, no deletes). Continue with acceptance below.

## Acceptance and monitoring

- Confirm DNS and HTTPS at both hosts, CloudFront deep links and missing static-file behavior. Verify the S3 origins deny anonymous requests and the default `execute-api` hostname is disabled. Check browser traffic targets staging only.
- Check `https://staging.api.examtopics.finbert.ngo/health/readiness` returns 200. Readiness pings MongoDB only, and caches and coalesces the probe. Use `/health` for liveness without dependency requests. Record the cold-start and cross-region (Sydney to Tokyo) latency.
- Confirm the staging MongoDB deployment supports transactions before exercising question writes. Verify the OAuth login code and browser session TTL indexes and release frontend and backend together. [Exam mutation rollout](../audit/sec-07-exam-mutations.md).
- Exercise Google OAuth login, the exact HTTPS callback, session reload and logout on **Chrome, Safari and Firefox**, plus rejected origins. Verify exam reads, signed-in progress and per-user isolation and admin-route denials for ordinary accounts. Verify staging secrets and data are separate. Record each remaining integration gap.
- Run one bulk import larger than 4 MB through the presigned S3 upload. Confirm the job completes, the frontend CSP (Report-Only) reports no `connect-src` violation for the bulk bucket, and nothing remains in the DLQ.
- Review the two CloudWatch alarms (DLQ messages visible > 0, API `Errors` on the `live` alias). They have no notification actions, so check them in the console after each release. AWS Budgets can email actual and forecast spend separately. Check throttling and Lambda concurrency against the stage limits.

## Rollback and production migration

For permanent staging retirement, use [the manual Console and saved Terraform destroy procedures](huong-dan-deploy-aws.md#17-xóa-toàn-bộ-tài-nguyên-staging), including resources outside Terraform and final cost checks. This is separate from a domain change or rollback and requires operation-specific approval.

For release rollback, identify the previous `api_version`/`worker_version` and frontend index version from `state.json` and the release records. Review compatibility with staging data. Obtain operation-specific approval, then move each `live` alias back (`aws lambda update-alias --function-name <function> --name live --function-version <previous>`) and restore frontend objects, verifying old assets exist before restoring the previous index last. Recheck HTTPS, OAuth, MongoDB and bulk import with staging fixtures. A failed CodeBuild release already moves aliases back on its own and keeps the release lock for operator recovery.

For Terraform rollback, start from prior reviewed staging code and current state, save and review a new plan and digest, and obtain fresh approval. To retire staging, propose removing only staging DNS records and the staging Atlas allowlist entry. Teardown notes: the versioned bulk bucket has no `force_destroy`, so let its lifecycle empty it or run an approved version cleanup before destroy; the frontend bucket also needs approved cleanup of object versions and delete markers; deleted secrets keep their names for seven days; log groups are managed by Terraform. Preserve state backups and recheck cost and credits with authorized reads. ACM certificates and their validation records have their own lifecycle.

A future production change requires a dedicated proposal with production targets and DNS TTLs, the previous Render targets, accepted staging test results, service health and latency thresholds, and an approved data compatibility and rollback plan. Keep Render available through migration acceptance and preserve backward compatibility with its database schema. If agreed availability, OAuth, latency or data integrity thresholds fail, stop writes as appropriate and use a separately approved rollback to the recorded Render DNS targets. Reconcile writes before retiring either path. Approve Render retirement, production DNS, Atlas changes and data migration independently.
