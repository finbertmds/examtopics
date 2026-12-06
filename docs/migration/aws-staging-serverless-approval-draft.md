# Approval-report draft: staging API from EC2 to serverless

> **Superseded (2026-12-06):** the EC2 staging was destroyed and the next deployment starts from an empty state, with ACM certificates and Cloudflare records managed by Terraform. Prepare a new report from the [runbook deployment steps](aws-staging-runbook.md#deployment-steps); the destroy list below no longer applies.

Draft prepared offline on December 6, 2026 for the change that moves the Sydney staging API (`infra/terraform/staging`) from EC2 to API Gateway HTTP API and Lambda. Nothing here is approved or verified against the account. Every field marked "requires authorized read" must be filled in from authorized reads, and the reviewed **saved plan wins** over this list. Follow the [deployment approval policy](../policies/aws-deployment-approval.md) and the [runbook](aws-staging-runbook.md) steps.

## Gates before planning

- **Account:** the Free plan is active and remaining credits are at least $20 (`freetier get-account-plan-state`). Current spend is checked.
- **Runtime:** `nodejs26.x` is offered in `ap-southeast-2`. The provider accepts it offline, so if it is unavailable the plan still succeeds and only the apply fails.
- **ECR:** the repository has no images, or keeping/deleting them has been decided and the deletion separately approved. `aws_ecr_repository.api` has no `force_delete`.
- **Certificate:** the ACM certificate for `staging.api.<domain>` in `ap-southeast-2` is `Issued`.
- **Provisioning identity:** it can create the resources below, pass the two Lambda roles, create the HTTP API access-log delivery, and create the API Gateway service-linked role if needed.
- **Before the apply, each with its own approval:**
  - CodeBuild webhook disabled, or pushes to `develop` held.
  - Cloudflare A record for `staging.api` deleted.
  - Elastic IP `/32` removed from the staging Atlas allowlist.
- **Stale plan:** any old local `release.tfplan` is archived or deleted.

## Report

```text
Operation and plan/proposal ID: Terraform apply of saved plan <PLAN_SHA256> (infra/terraform/staging, EC2 → serverless)
AWS account ID: <staging account> - requires authorized read (sts get-caller-identity)
Region: ap-southeast-2 (frontend CloudFront certificate stays in us-east-1, unchanged)
Environment: staging
AWS account plan, status, and expiration: requires authorized read
Current remaining credit (USD and checked at): requires authorized read
Current monthly spending (USD and reported at): requires authorized read
Estimated additional monthly cost: about -13.50 base (15.45 → 1.95); about 4.75 combined with the CodeBuild ceiling;
  cutover month pro-rated (EC2/EIP/EBS/ECR about $0.48/day until the apply); worst-case flood about 18.48,
  plus gateway/log charges above the throttle if throttled requests are billed (verify)
Terraform resources to add / change / delete (expected, assuming state matches the previous configuration):
  about 32 add / 2 change / 19 destroy
  DESTROY: aws_instance.api, aws_eip.api, aws_eip_association.api, aws_iam_instance_profile.api,
    aws_iam_role_policy.api_runtime, aws_vpc.staging, aws_internet_gateway.staging, aws_subnet.api,
    aws_route_table.api, aws_route_table_association.api, aws_security_group.api,
    aws_vpc_security_group_ingress_rule.api_web["80"], aws_vpc_security_group_ingress_rule.api_web["443"],
    aws_vpc_security_group_egress_rule.api_https, aws_vpc_security_group_egress_rule.api_atlas,
    aws_ecr_repository.api (fails while images remain), aws_ecr_lifecycle_policy.api,
    aws_secretsmanager_secret.api_environment (7-day scheduled deletion), aws_cloudwatch_metric_alarm.api_status
  UPDATE IN PLACE: aws_iam_role.api (trust ec2 → lambda + aws:SourceAccount; stop if it shows replacement),
    aws_cloudfront_response_headers_policy.frontend (CSP connect-src adds the bulk bucket origin)
  CREATE: aws_apigatewayv2_api.api, aws_apigatewayv2_integration.api, aws_apigatewayv2_route.default,
    aws_apigatewayv2_stage.default, aws_apigatewayv2_domain_name.api, aws_apigatewayv2_api_mapping.api,
    aws_lambda_permission.api_gateway, aws_cloudwatch_log_group.api_access, aws_secretsmanager_secret.runtime,
    aws_cloudwatch_log_group.function["api"], aws_cloudwatch_log_group.function["worker"], aws_iam_role.worker,
    aws_iam_role_policy.api, aws_iam_role_policy.worker, aws_lambda_function.api, aws_lambda_alias.api,
    aws_lambda_function.worker, aws_lambda_alias.worker, aws_lambda_event_source_mapping.worker,
    aws_s3_bucket.bulk, aws_s3_bucket_public_access_block.bulk, aws_s3_bucket_ownership_controls.bulk,
    aws_s3_bucket_versioning.bulk, aws_s3_bucket_server_side_encryption_configuration.bulk,
    aws_s3_bucket_lifecycle_configuration.bulk, aws_s3_bucket_cors_configuration.bulk, aws_s3_bucket_policy.bulk,
    aws_sqs_queue.bulk_dlq, aws_sqs_queue.bulk, aws_sqs_queue_redrive_allow_policy.bulk_dlq,
    aws_cloudwatch_metric_alarm.bulk_dlq, aws_cloudwatch_metric_alarm.api_errors
  (aws_budgets_budget.staging unchanged: its count depends on budget_alert_email)
Security implications: per-function Lambda roles (trust limited to Lambda in this account, S3 statements require
  s3:ResourceAccount); no VPC, security group or public IP; execute-api endpoint disabled, so the API is reachable
  only at staging.api.<domain>; private TLS-only bulk bucket; staging Atlas allowlist widens to 0.0.0.0/0
  (separate Atlas approval, staging project only); no secret values in plan or state
Production implications: none; Render production, production Atlas and production DNS untouched
Rollback strategy: no in-place rollback to EC2 (resources are destroyed). Restoring needs a new reviewed plan
  from the prior commit, a fresh AMI input and fresh approval. A partial failure (ECR not empty, runtime
  unavailable, certificate not issued, missing logs-delivery or service-linked-role permission) needs a new
  plan and approval. Release rollback after go-live moves the live aliases back (separate approval).
Explicit approval request: APPROVE AWS STAGING APPLY <PLAN_ID> <ACCOUNT_ID>
```

## After the apply (each approved separately)

1. Write the runtime secret: the 5 keys for the staging Atlas project and the staging OAuth client.
2. Set the staging Atlas allowlist to `0.0.0.0/0`.
3. Create the Cloudflare `staging.api` CNAME (DNS only) pointing at `api_domain_target`.
4. Update the CodeBuild environment variables and the deploy-role policy from `deploy/codebuild/iam/deploy-permissions.json`, turn off privileged mode, then re-enable the webhook.
5. Run the first manual release and the runbook acceptance checks.
