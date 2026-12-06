# Offline only: mock provider, plan command. No AWS credentials or calls.
mock_provider "aws" {}

variables {
  staging_account_id       = "123456789012"
  staging_domain           = "staging.example.com"
  frontend_certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-3333-4444-555555555555"
  api_certificate_arn      = "arn:aws:acm:ap-southeast-2:123456789012:certificate/66666666-7777-8888-9999-000000000000"
  lambda_package_path      = "build/fixture.zip"
  lambda_package_sha256    = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
}

run "serverless_defaults" {
  command = plan

  # Computed ARNs are unknown in a mocked plan; fixed mock values let the
  # invoke permission and the alias wiring be asserted at plan time.
  override_resource {
    target          = aws_apigatewayv2_api.api
    override_during = plan
    values = {
      execution_arn = "arn:aws:execute-api:ap-southeast-2:123456789012:mockapi"
    }
  }

  override_resource {
    target          = aws_lambda_alias.api
    override_during = plan
    values = {
      arn        = "arn:aws:lambda:ap-southeast-2:123456789012:function:examtopics-staging-api:live"
      invoke_arn = "arn:aws:apigateway:ap-southeast-2:lambda:path/2015-03-31/functions/arn:aws:lambda:ap-southeast-2:123456789012:function:examtopics-staging-api:live/invocations"
    }
  }

  override_resource {
    target          = aws_lambda_alias.worker
    override_during = plan
    values = {
      arn = "arn:aws:lambda:ap-southeast-2:123456789012:function:examtopics-staging-bulk-worker:live"
    }
  }

  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.bulk.block_public_acls,
      aws_s3_bucket_public_access_block.bulk.block_public_policy,
      aws_s3_bucket_public_access_block.bulk.ignore_public_acls,
      aws_s3_bucket_public_access_block.bulk.restrict_public_buckets,
      aws_s3_bucket_ownership_controls.bulk.rule[0].object_ownership == "BucketOwnerEnforced",
      aws_s3_bucket_versioning.bulk.versioning_configuration[0].status == "Enabled",
    ])
    error_message = "The bulk bucket must be private, owner-enforced and versioned."
  }

  assert {
    condition = (
      length(aws_s3_bucket_cors_configuration.bulk.cors_rule) == 1 &&
      one(aws_s3_bucket_cors_configuration.bulk.cors_rule).allowed_methods == toset(["POST"]) &&
      one(aws_s3_bucket_cors_configuration.bulk.cors_rule).allowed_origins == toset(["https://staging.example.com"])
    )
    error_message = "Only the staging frontend origin may POST uploads."
  }

  assert {
    condition = alltrue([
      for rule in aws_s3_bucket_lifecycle_configuration.bulk.rule :
      rule.status == "Enabled" &&
      rule.filter[0].prefix == "imports/" &&
      rule.expiration[0].days == 1 &&
      rule.noncurrent_version_expiration[0].noncurrent_days == 1 &&
      rule.abort_incomplete_multipart_upload[0].days_after_initiation == 1
      if rule.id == "expire-imports"
    ]) && length([for rule in aws_s3_bucket_lifecycle_configuration.bulk.rule : rule.id if rule.id == "expire-imports"]) == 1
    error_message = "Uploads, including noncurrent versions, must expire after one day."
  }

  assert {
    condition = (
      aws_sqs_queue.bulk.visibility_timeout_seconds >= 360 &&
      aws_sqs_queue.bulk.visibility_timeout_seconds > aws_lambda_function.worker.timeout &&
      jsondecode(aws_sqs_queue.bulk.redrive_policy).maxReceiveCount >= 5 &&
      aws_sqs_queue.bulk.sqs_managed_sse_enabled &&
      aws_sqs_queue.bulk_dlq.sqs_managed_sse_enabled
    )
    error_message = "The queue must outlast the worker lease and timeout, retry at most four times and use encryption."
  }

  assert {
    condition = (
      aws_lambda_event_source_mapping.worker.batch_size == 1 &&
      aws_lambda_event_source_mapping.worker.function_response_types == toset(["ReportBatchItemFailures"]) &&
      aws_lambda_event_source_mapping.worker.scaling_config[0].maximum_concurrency == 2 &&
      aws_lambda_event_source_mapping.worker.function_name == "arn:aws:lambda:ap-southeast-2:123456789012:function:examtopics-staging-bulk-worker:live"
    )
    error_message = "The worker must take one job at a time through the live alias, report partial failures and keep low concurrency."
  }

  assert {
    condition = alltrue([
      for fn in [aws_lambda_function.api, aws_lambda_function.worker] :
      length(fn.vpc_config) == 0 &&
      fn.runtime == "nodejs26.x" &&
      fn.source_code_hash == "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=" &&
      fn.environment[0].variables["NODE_ENV"] == "production" &&
      fn.environment[0].variables["FRONTEND_URL"] == "https://staging.example.com" &&
      !contains(keys(fn.environment[0].variables), "TRUST_PROXY") &&
      length(setintersection(keys(fn.environment[0].variables), [
        "MONGO_URI", "JWT_SECRET", "SESSION_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET",
      ])) == 0
    ])
    error_message = "Functions run Node 26 outside a VPC, in production mode, with no secret or TRUST_PROXY in their environment."
  }

  assert {
    condition = (
      aws_lambda_function.api.handler == "lambda.handler" &&
      aws_lambda_function.api.timeout <= 29 &&
      aws_lambda_function.api.reserved_concurrent_executions == -1 &&
      aws_lambda_function.worker.handler == "bulkWorker.handler"
    )
    error_message = "Handlers, API timeout and the default unreserved concurrency must match the backend."
  }

  assert {
    condition = (
      aws_apigatewayv2_api.api.protocol_type == "HTTP" &&
      aws_apigatewayv2_api.api.disable_execute_api_endpoint &&
      aws_apigatewayv2_integration.api.integration_uri == "arn:aws:apigateway:ap-southeast-2:lambda:path/2015-03-31/functions/arn:aws:lambda:ap-southeast-2:123456789012:function:examtopics-staging-api:live/invocations" &&
      length(aws_apigatewayv2_api.api.cors_configuration) == 0 &&
      aws_apigatewayv2_integration.api.payload_format_version == "2.0" &&
      aws_apigatewayv2_route.default.route_key == "$default" &&
      aws_apigatewayv2_route.default.authorization_type == "NONE" &&
      aws_apigatewayv2_stage.default.default_route_settings[0].throttling_rate_limit == 2 &&
      aws_apigatewayv2_stage.default.default_route_settings[0].throttling_burst_limit == 5
    )
    error_message = "The HTTP API must forward everything to the live API alias with payload 2.0, no gateway CORS, no execute-api endpoint and stage throttling."
  }

  assert {
    condition = alltrue([
      for key in ["sourceIp", "userAgent", "path", "authorizer"] :
      !strcontains(aws_apigatewayv2_stage.default.access_log_settings[0].format, key)
    ])
    error_message = "Access logs must not record client IPs, user agents, paths or identity."
  }

  assert {
    condition = alltrue(flatten([
      for policy in [aws_iam_role_policy.api.policy, aws_iam_role_policy.worker.policy] : [
        for statement in jsondecode(policy).Statement : [
          for action in flatten([statement.Action]) :
          statement.Effect == "Allow" && !strcontains(action, "*") && !strcontains(jsonencode(statement.Resource), "arn:aws:s3:::*")
        ]
      ]
    ]))
    error_message = "Runtime policies must grant named actions on named resources only."
  }

  assert {
    condition = (
      toset(flatten([for s in jsondecode(aws_iam_role_policy.api.policy).Statement : s.Action])) ==
      toset(["logs:CreateLogStream", "logs:PutLogEvents", "secretsmanager:GetSecretValue", "s3:PutObject", "s3:GetObject", "s3:ListBucket", "sqs:SendMessage"]) &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.worker.policy).Statement : s.Action])) ==
      toset(["logs:CreateLogStream", "logs:PutLogEvents", "secretsmanager:GetSecretValue", "s3:GetObject", "s3:GetObjectVersion", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"])
    )
    error_message = "The API may only sign uploads and enqueue; only the worker reads pinned versions and consumes the queue."
  }

  assert {
    condition = alltrue(flatten([
      for policy in [aws_iam_role_policy.api.policy, aws_iam_role_policy.worker.policy] : [
        for statement in jsondecode(policy).Statement :
        statement.Condition.StringEquals["s3:ResourceAccount"] == "123456789012"
        if anytrue([for action in flatten([statement.Action]) : startswith(action, "s3:")])
      ]
    ]))
    error_message = "Every S3 permission must be limited to buckets owned by the staging account."
  }

  assert {
    condition = alltrue([
      for role in [aws_iam_role.api, aws_iam_role.worker] :
      jsondecode(role.assume_role_policy).Statement[0].Principal.Service == "lambda.amazonaws.com" &&
      jsondecode(role.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "123456789012"
    ])
    error_message = "Runtime roles must trust only Lambda in the staging account."
  }

  assert {
    condition = (
      aws_lambda_permission.api_gateway.principal == "apigateway.amazonaws.com" &&
      aws_lambda_permission.api_gateway.source_arn == "arn:aws:execute-api:ap-southeast-2:123456789012:mockapi/*/$default" &&
      aws_lambda_permission.api_gateway.qualifier == "live" &&
      aws_lambda_function.api.environment[0].variables["GOOGLE_CALLBACK_URL"] == "https://staging.api.example.com/auth/google/callback"
    )
    error_message = "Only the HTTP API's $default route may invoke the live API alias."
  }

  assert {
    condition = alltrue([
      for group in concat(values(aws_cloudwatch_log_group.function), [aws_cloudwatch_log_group.api_access]) :
      group.retention_in_days == 7
    ])
    error_message = "Logs must use short retention."
  }

  assert {
    condition = (
      aws_apigatewayv2_domain_name.api.domain_name == "staging.api.example.com" &&
      aws_apigatewayv2_domain_name.api.domain_name_configuration[0].endpoint_type == "REGIONAL" &&
      aws_apigatewayv2_domain_name.api.domain_name_configuration[0].security_policy == "TLS_1_2" &&
      aws_apigatewayv2_domain_name.api.domain_name_configuration[0].certificate_arn == "arn:aws:acm:ap-southeast-2:123456789012:certificate/66666666-7777-8888-9999-000000000000" &&
      output.api_url == "https://staging.api.example.com" &&
      output.google_callback_url == "https://staging.api.example.com/auth/google/callback"
    )
    error_message = "The API must keep the staging.api host through a regional TLS 1.2 custom domain."
  }

  assert {
    condition = alltrue([
      for fn in [aws_lambda_function.api, aws_lambda_function.worker] : fn.publish
      ]) && alltrue([
      for alias in [aws_lambda_alias.api, aws_lambda_alias.worker] : alias.name == "live"
    ]) && output.lambda_release_alias == "live"
    error_message = "Releases must publish versions and serve them through the live alias."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.bulk_dlq.namespace == "AWS/SQS" &&
      aws_cloudwatch_metric_alarm.api_errors.dimensions["Resource"] == "examtopics-staging-api:live" &&
      length(coalesce(aws_cloudwatch_metric_alarm.api_errors.alarm_actions, [])) == 0
    )
    error_message = "Staging must watch the DLQ and live API errors without paid alarm actions."
  }
}

run "rejects_cross_account_api_certificate" {
  command = plan

  variables {
    api_certificate_arn = "arn:aws:acm:ap-southeast-2:999999999999:certificate/66666666-7777-8888-9999-000000000000"
  }

  expect_failures = [var.api_certificate_arn]
}

run "reserved_concurrency_when_set" {
  command = plan

  variables {
    api_reserved_concurrency = 5
  }

  assert {
    condition     = aws_lambda_function.api.reserved_concurrent_executions == 5
    error_message = "A configured reservation must cap the API function."
  }
}

run "rejects_insecure_or_unbounded_inputs" {
  command = plan

  variables {
    api_certificate_arn      = "arn:aws:acm:us-east-1:123456789012:certificate/66666666-7777-8888-9999-000000000000"
    lambda_package_sha256    = "not-a-digest"
    api_reserved_concurrency = 100
    worker_max_concurrency   = 10
    log_retention_days       = 365
    api_throttle_rate_limit  = 10
    api_throttle_burst_limit = 20
  }

  expect_failures = [
    var.api_certificate_arn,
    var.lambda_package_sha256,
    var.api_reserved_concurrency,
    var.worker_max_concurrency,
    var.log_retention_days,
    var.api_throttle_rate_limit,
    var.api_throttle_burst_limit,
  ]
}

run "rejects_other_runtimes" {
  command = plan

  variables {
    lambda_runtime = "nodejs22.x"
  }

  expect_failures = [var.lambda_runtime]
}

run "custom_domain_and_alarm_wiring" {
  command = plan

  override_resource {
    target          = aws_apigatewayv2_domain_name.api
    override_during = plan
    values = {
      id = "staging.api.example.com"
    }
  }

  override_resource {
    target          = aws_apigatewayv2_stage.default
    override_during = plan
    values = {
      id = "$default"
    }
  }

  assert {
    condition = (
      aws_apigatewayv2_api_mapping.api.domain_name == "staging.api.example.com" &&
      aws_apigatewayv2_api_mapping.api.stage == "$default" &&
      aws_apigatewayv2_api_mapping.api.api_mapping_key == null &&
      aws_apigatewayv2_integration.api.timeout_milliseconds <= 30000 &&
      aws_lambda_function.api.timeout * 1000 < aws_apigatewayv2_integration.api.timeout_milliseconds
    )
    error_message = "The staging API host must map the whole $default stage, and the function must time out before the integration."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.api_errors.dimensions["FunctionName"] == "examtopics-staging-api" &&
      aws_cloudwatch_metric_alarm.bulk_dlq.dimensions["QueueName"] == "examtopics-staging-bulk-dlq" &&
      length(coalesce(aws_cloudwatch_metric_alarm.bulk_dlq.alarm_actions, [])) == 0
    )
    error_message = "Alarms must watch the live API function and the bulk DLQ without paid actions."
  }
}
