# One ZIP, two functions: the Express API (lambda.handler) and the SQS bulk
# worker (bulkWorker.handler). No VPC: Atlas M0 is reached over TLS with
# database authentication, so no NAT Gateway, EC2 or Elastic IP is needed.
#
# Terraform creates the functions from a bootstrap package. Releases belong to
# CodeBuild (deploy/codebuild): it updates the code, publishes a version and
# moves the "live" alias, so later applies ignore the code and alias version.
# Versions snapshot configuration: a later apply that changes environment,
# memory, timeout or runtime publishes a version from $LATEST but leaves "live"
# where it is. Such changes go live with the next approved CodeBuild release.
# Do not apply while a release is running (ResourceConflictException).

# Value supplied outside Terraform by an authorized operator (a JSON object with
# MONGO_URI, JWT_SECRET, SESSION_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET), so secret
# material never enters the plan or state.
resource "aws_secretsmanager_secret" "runtime" {
  name                    = local.secret_name
  description             = "Staging runtime secrets (JSON). Value set outside Terraform."
  recovery_window_in_days = 7
}

resource "aws_cloudwatch_log_group" "function" {
  for_each = {
    api    = local.api_function_name
    worker = local.worker_function_name
  }

  name              = "/aws/lambda/${each.value}"
  retention_in_days = var.log_retention_days
}

locals {
  # Only Lambda in this account may assume the runtime roles.
  lambda_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = "sts:AssumeRole"
        Condition = { StringEquals = { "aws:SourceAccount" = local.account } }
      }
    ]
  })
}

resource "aws_iam_role" "api" {
  name               = local.api_function_name
  assume_role_policy = local.lambda_trust
}

resource "aws_iam_role" "worker" {
  name               = local.worker_function_name
  assume_role_policy = local.lambda_trust
}

locals {
  # Every S3 statement requires the bucket to belong to the staging account, so
  # a same-named bucket created elsewhere can never receive or supply imports.
  api_policy = {
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${local.log_group_arn.api}:*"
      },
      {
        Sid      = "RuntimeSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = local.secret_arn_pattern
      },
      {
        # PutObject signs the presigned POST; GetObject backs HeadObject at finalize.
        Sid       = "ImportObjects"
        Effect    = "Allow"
        Action    = ["s3:PutObject", "s3:GetObject"]
        Resource  = "${local.bulk_bucket_arn}/imports/*"
        Condition = { StringEquals = { "s3:ResourceAccount" = local.account } }
      },
      {
        # Without ListBucket a missing upload returns 403 instead of 404. The
        # bucket holds only imports, so nothing else becomes listable.
        Sid       = "ImportMissingObjects"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = local.bulk_bucket_arn
        Condition = { StringEquals = { "s3:ResourceAccount" = local.account } }
      },
      {
        Sid      = "EnqueueImports"
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = local.bulk_queue_arn
      }
    ]
  }

  worker_policy = {
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${local.log_group_arn.worker}:*"
      },
      {
        Sid      = "RuntimeSecret"
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = local.secret_arn_pattern
      },
      {
        Sid       = "ReadPinnedImports"
        Effect    = "Allow"
        Action    = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource  = "${local.bulk_bucket_arn}/imports/*"
        Condition = { StringEquals = { "s3:ResourceAccount" = local.account } }
      },
      {
        Sid      = "ConsumeImports"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
        Resource = local.bulk_queue_arn
      }
    ]
  }
}

resource "aws_iam_role_policy" "api" {
  name   = "runtime"
  role   = aws_iam_role.api.id
  policy = jsonencode(local.api_policy)
}

resource "aws_iam_role_policy" "worker" {
  name   = "runtime"
  role   = aws_iam_role.worker.id
  policy = jsonencode(local.worker_policy)
}

locals {
  # Non-secret settings only. Secrets come from RUNTIME_SECRET_ID at cold start.
  # TRUST_PROXY stays unset: the client IP comes from the API Gateway context.
  common_environment = {
    NODE_ENV          = "production"
    FRONTEND_URL      = local.frontend_origin
    RUNTIME_SECRET_ID = aws_secretsmanager_secret.runtime.arn
    BULK_BUCKET       = aws_s3_bucket.bulk.bucket
    BULK_QUEUE_URL    = aws_sqs_queue.bulk.url
  }
}

resource "aws_lambda_function" "api" {
  function_name    = local.api_function_name
  role             = aws_iam_role.api.arn
  runtime          = var.lambda_runtime
  architectures    = ["arm64"]
  handler          = "lambda.handler"
  filename         = var.lambda_package_path
  source_code_hash = var.lambda_package_sha256
  memory_size      = 512
  # Below the HTTP API integration limit (30 s).
  timeout                        = 29
  reserved_concurrent_executions = var.api_reserved_concurrency == null ? -1 : var.api_reserved_concurrency

  environment {
    variables = merge(local.common_environment, {
      GOOGLE_CALLBACK_URL = "https://${local.api_host}/auth/google/callback"
      MONGO_MAX_POOL_SIZE = "2"
    })
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["api"].name
  }

  publish = true

  lifecycle {
    ignore_changes = [filename, source_code_hash]
  }

  depends_on = [aws_iam_role_policy.api]
}

resource "aws_lambda_alias" "api" {
  name             = local.release_alias
  function_name    = aws_lambda_function.api.function_name
  function_version = aws_lambda_function.api.version

  lifecycle {
    ignore_changes = [function_version]
  }
}

resource "aws_lambda_function" "worker" {
  function_name    = local.worker_function_name
  role             = aws_iam_role.worker.arn
  runtime          = var.lambda_runtime
  architectures    = ["arm64"]
  handler          = "bulkWorker.handler"
  filename         = var.lambda_package_path
  source_code_hash = var.lambda_package_sha256
  # Room to parse and validate a 25 MB import.
  memory_size = 1024
  timeout     = local.worker_timeout_seconds

  environment {
    variables = local.common_environment
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.function["worker"].name
  }

  publish = true

  lifecycle {
    ignore_changes = [filename, source_code_hash]
  }

  depends_on = [aws_iam_role_policy.worker]
}

resource "aws_lambda_alias" "worker" {
  name             = local.release_alias
  function_name    = aws_lambda_function.worker.function_name
  function_version = aws_lambda_function.worker.version

  lifecycle {
    ignore_changes = [function_version]
  }
}

resource "aws_lambda_event_source_mapping" "worker" {
  event_source_arn        = aws_sqs_queue.bulk.arn
  function_name           = aws_lambda_alias.worker.arn
  batch_size              = 1
  function_response_types = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = var.worker_max_concurrency
  }
}
