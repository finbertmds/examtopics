# Bulk import: private uploads (presigned POST) and the job queue.

resource "aws_s3_bucket" "bulk" {
  bucket = local.bulk_bucket_name
}

resource "aws_s3_bucket_public_access_block" "bulk" {
  bucket                  = aws_s3_bucket.bulk.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "bulk" {
  bucket = aws_s3_bucket.bulk.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# Finalize pins the uploaded VersionId, so a re-upload cannot change a queued job.
resource "aws_s3_bucket_versioning" "bulk" {
  bucket = aws_s3_bucket.bulk.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "bulk" {
  bucket = aws_s3_bucket.bulk.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Uploads are temporary: current and noncurrent versions expire after a day.
resource "aws_s3_bucket_lifecycle_configuration" "bulk" {
  bucket = aws_s3_bucket.bulk.id

  rule {
    id     = "expire-imports"
    status = "Enabled"

    filter {
      prefix = "imports/"
    }

    expiration {
      days = 1
    }

    noncurrent_version_expiration {
      noncurrent_days = 1
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  rule {
    id     = "remove-expired-delete-markers"
    status = "Enabled"

    filter {}

    expiration {
      expired_object_delete_marker = true
    }
  }

  depends_on = [aws_s3_bucket_versioning.bulk]
}

# The browser posts the file directly; only the staging frontend may do so.
# Multipart form posts are CORS-simple, so no request headers are allowed.
resource "aws_s3_bucket_cors_configuration" "bulk" {
  bucket = aws_s3_bucket.bulk.id

  cors_rule {
    allowed_methods = ["POST"]
    allowed_origins = [local.frontend_origin]
    allowed_headers = []
    max_age_seconds = 300
  }
}

resource "aws_s3_bucket_policy" "bulk" {
  bucket = aws_s3_bucket.bulk.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [local.bulk_bucket_arn, "${local.bulk_bucket_arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.bulk]
}

resource "aws_sqs_queue" "bulk_dlq" {
  name                      = local.bulk_dlq_name
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "bulk" {
  name                       = local.bulk_queue_name
  visibility_timeout_seconds = local.queue_visibility
  # Uploads expire after a day, so older messages cannot succeed.
  message_retention_seconds = 86400
  receive_wait_time_seconds = 20
  sqs_managed_sse_enabled   = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = local.bulk_dlq_arn
    # Three claimed attempts plus receives spent on cold-start failures,
    # throttling or a duplicate delivery meeting a live lease.
    maxReceiveCount = 5
  })

  depends_on = [aws_sqs_queue.bulk_dlq]
}

resource "aws_sqs_queue_redrive_allow_policy" "bulk_dlq" {
  queue_url = aws_sqs_queue.bulk_dlq.id

  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [local.bulk_queue_arn]
  })
}
