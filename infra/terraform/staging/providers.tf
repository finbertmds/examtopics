provider "aws" {
  region              = local.region
  allowed_account_ids = [var.staging_account_id]

  default_tags {
    tags = {
      Environment = "staging"
      ManagedBy   = "Terraform"
      Project     = "ExamTopics"
    }
  }
}

# CloudFront only accepts ACM certificates from us-east-1.
provider "aws" {
  alias               = "us_east_1"
  region              = "us-east-1"
  allowed_account_ids = [var.staging_account_id]

  default_tags {
    tags = {
      Environment = "staging"
      ManagedBy   = "Terraform"
      Project     = "ExamTopics"
    }
  }
}

# The token comes only from CLOUDFLARE_API_TOKEN (Zone → DNS → Edit on the
# zone that holds staging_domain); never put it in Terraform files.
provider "cloudflare" {}

locals {
  region          = "ap-southeast-2"
  name            = "examtopics-staging"
  account         = var.staging_account_id
  frontend_host   = var.staging_domain
  frontend_origin = "https://${var.staging_domain}"
  api_host        = "staging.api.${trimprefix(var.staging_domain, "staging.")}"

  # ARNs built from known names, so IAM policies are fully known at plan time
  # and can be reviewed (and tested) before anything exists.
  bulk_bucket_name   = "${local.name}-bulk-${local.account}"
  bulk_bucket_arn    = "arn:aws:s3:::${local.bulk_bucket_name}"
  bulk_upload_origin = "https://${local.bulk_bucket_name}.s3.${local.region}.amazonaws.com"
  bulk_queue_name    = "${local.name}-bulk"
  bulk_queue_arn     = "arn:aws:sqs:${local.region}:${local.account}:${local.bulk_queue_name}"
  bulk_dlq_name      = "${local.name}-bulk-dlq"
  bulk_dlq_arn       = "arn:aws:sqs:${local.region}:${local.account}:${local.bulk_dlq_name}"
  secret_name        = "/examtopics/staging/runtime"
  # Secrets Manager appends a random six-character suffix to secret ARNs.
  secret_arn_pattern = "arn:aws:secretsmanager:${local.region}:${local.account}:secret:${local.secret_name}-??????"

  api_function_name    = "${local.name}-api"
  worker_function_name = "${local.name}-bulk-worker"
  # CodeBuild publishes each release as a version and moves this alias to it.
  release_alias = "live"
  log_group_arn = {
    api    = "arn:aws:logs:${local.region}:${local.account}:log-group:/aws/lambda/${local.api_function_name}"
    worker = "arn:aws:logs:${local.region}:${local.account}:log-group:/aws/lambda/${local.worker_function_name}"
  }

  # A redelivery must arrive after the worker's lease (5 min) has expired, so it
  # can take over a claim left by a timed-out invocation.
  worker_timeout_seconds = 120
  queue_visibility       = 360
}
