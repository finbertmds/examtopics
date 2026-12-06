variable "api_certificate_arn" {
  description = "ARN of the issued ap-southeast-2 ACM public certificate covering the staging API host (staging.api.<domain>) in the staging account."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:acm:ap-southeast-2:${var.staging_account_id}:certificate/[0-9a-f-]+$", var.api_certificate_arn))
    error_message = "Use a regional ACM certificate in ap-southeast-2 owned by the approved staging account."
  }
}

variable "budget_alert_email" {
  description = "AWS Budgets notification address. Null leaves budget creation outside this plan."
  type        = string
  default     = null

  validation {
    condition     = var.budget_alert_email == null || can(regex("^[^@ ]+@[^@ ]+[.][^@ ]+$", var.budget_alert_email))
    error_message = "Supply a notification email address or leave it null."
  }
}

variable "frontend_certificate_arn" {
  description = "ARN of the issued us-east-1 ACM public certificate covering the staging_domain frontend hostname in the staging account."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:acm:us-east-1:${var.staging_account_id}:certificate/[0-9a-f-]+$", var.frontend_certificate_arn))
    error_message = "Use an ACM certificate in us-east-1 owned by the approved staging account."
  }
}

variable "staging_account_id" {
  description = "The separately verified 12-digit AWS account ID dedicated to staging."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.staging_account_id))
    error_message = "Supply the 12-digit staging AWS account ID."
  }
}

variable "staging_domain" {
  description = "Full staging frontend hostname, such as staging.examtopics.finbert.ngo, controlled outside this root. The API inserts the api label after the staging label."
  type        = string

  validation {
    condition     = can(regex("^staging([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?){2,}$", var.staging_domain))
    error_message = "Use a lowercase frontend hostname starting with staging., such as staging.examtopics.finbert.ngo."
  }
}

variable "lambda_package_path" {
  description = "Local path to the reviewed bootstrap backend ZIP from deploy/codebuild/package_backend.py (one package, two handlers). Used only when the functions are created; CodeBuild owns later releases."
  type        = string

  validation {
    condition     = can(regex("[.]zip$", var.lambda_package_path))
    error_message = "Supply the path to a .zip package."
  }
}

variable "lambda_package_sha256" {
  description = "Base64-encoded SHA-256 of the ZIP (openssl dgst -sha256 -binary pkg.zip | base64). Pins the reviewed artifact in the plan."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9+/]{43}=$", var.lambda_package_sha256))
    error_message = "Supply the base64-encoded SHA-256 digest (44 characters) of the ZIP."
  }
}

variable "lambda_runtime" {
  description = "Managed Node.js runtime. package.json requires Node 26; confirm the runtime is offered in ap-southeast-2 before planning."
  type        = string
  default     = "nodejs26.x"

  validation {
    condition     = var.lambda_runtime == "nodejs26.x"
    error_message = "The backend engines field requires Node 26 (nodejs26.x)."
  }
}

variable "api_reserved_concurrency" {
  description = "Reserved concurrency for the API function, capping MongoDB connections (about 2 per environment). Null leaves it unreserved: AWS refuses reservations that leave fewer than 100 unreserved executions, which a new account with a limit of 10 cannot meet."
  type        = number
  default     = null

  validation {
    condition     = var.api_reserved_concurrency == null ? true : (var.api_reserved_concurrency >= 1 && var.api_reserved_concurrency <= 20)
    error_message = "Use null or 1-20; more would exceed the M0 connection budget planned for staging."
  }
}

variable "api_throttle_rate_limit" {
  description = "HTTP API steady-state request limit per second for the stage. HTTP APIs cannot use WAF, so this is the only hard cap on request-driven cost: a sustained flood at N rps is about N x 2.68 million billed requests a month. Also protects Atlas M0 (100 operations per second)."
  type        = number
  default     = 2

  validation {
    condition     = var.api_throttle_rate_limit >= 1 && var.api_throttle_rate_limit <= 5
    error_message = "Use 1-5 requests per second; more needs an updated worst-case cost estimate."
  }
}

variable "api_throttle_burst_limit" {
  description = "HTTP API burst limit for the stage. Keep it plus worker_max_concurrency within the account's Lambda concurrency (10 on new accounts), or Lambda throttles surface as gateway 5xx without CORS headers."
  type        = number
  default     = 5

  validation {
    condition     = var.api_throttle_burst_limit >= 1 && var.api_throttle_burst_limit <= 8
    error_message = "Use 1-8 requests, leaving account concurrency for the bulk worker."
  }
}

variable "worker_max_concurrency" {
  description = "Maximum concurrent bulk worker invocations from SQS (AWS minimum is 2)."
  type        = number
  default     = 2

  validation {
    condition     = var.worker_max_concurrency >= 2 && var.worker_max_concurrency <= 5
    error_message = "Use 2-5; each import holds a MongoDB transaction."
  }
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention for function and access logs."
  type        = number
  default     = 7

  validation {
    condition     = contains([1, 3, 5, 7, 14], var.log_retention_days)
    error_message = "Use a short retention: 1, 3, 5, 7 or 14 days."
  }
}
