output "api_url" {
  description = "Staging API HTTPS origin (REACT_APP_BACKEND_URL), served through the Terraform-managed Cloudflare CNAME to api_domain_target."
  value       = "https://${local.api_host}"
}

output "api_domain_target" {
  description = "Regional API Gateway target of the Terraform-managed, DNS-only Cloudflare CNAME for the staging API host."
  value       = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].target_domain_name
}

output "google_callback_url" {
  description = "Redirect URI registered on the staging Google OAuth client."
  value       = "https://${local.api_host}/auth/google/callback"
}

output "runtime_secret_arn" {
  description = "Secret whose JSON value an authorized operator sets outside Terraform; this output contains only the identifier."
  value       = aws_secretsmanager_secret.runtime.arn
}

output "lambda_function_names" {
  description = "Functions CodeBuild releases to (API_FUNCTION_NAME, WORKER_FUNCTION_NAME)."
  value = {
    api    = aws_lambda_function.api.function_name
    worker = aws_lambda_function.worker.function_name
  }
}

output "lambda_release_alias" {
  description = "Alias that serves traffic; CodeBuild moves it to each published version."
  value       = local.release_alias
}

output "bulk_bucket" {
  description = "Private bucket for presigned bulk import uploads."
  value       = aws_s3_bucket.bulk.bucket
}

output "bulk_queue_url" {
  value = aws_sqs_queue.bulk.url
}

output "bulk_dlq_url" {
  value = aws_sqs_queue.bulk_dlq.url
}

output "frontend_bucket" {
  description = "Private S3 bucket for published staging frontend assets."
  value       = aws_s3_bucket.frontend.id
}

output "frontend_distribution_domain" {
  description = "CloudFront DNS target for the staging frontend CNAME."
  value       = aws_cloudfront_distribution.frontend.domain_name
}

output "frontend_distribution_id" {
  description = "CloudFront distribution that serves the staging frontend."
  value       = aws_cloudfront_distribution.frontend.id
}

output "frontend_url" {
  description = "Staging frontend HTTPS origin after DNS and asset publication."
  value       = "https://${local.frontend_host}"
}
