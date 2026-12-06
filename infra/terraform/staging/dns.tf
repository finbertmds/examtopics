# Certificates and Cloudflare records for the two staging hosts:
#   frontend  staging_domain            (e.g. staging.examtopics.finbert.ngo) → CloudFront
#   API       staging.api.<domain>      (e.g. staging.api.examtopics.finbert.ngo) → API Gateway
# Only these hosts and their ACM validation records are managed here. The
# production host (e.g. examtopics.finbert.ngo) and every other record in the
# zone stay outside this stack; var.staging_domain must start with "staging.".
# All records are DNS only: a Cloudflare proxy would break the AWS-issued TLS.

resource "aws_acm_certificate" "frontend" {
  provider          = aws.us_east_1
  domain_name       = local.frontend_host
  validation_method = "DNS"

  # Exportable public certificates are billed; keep the free, non-exportable kind.
  options {
    export = "DISABLED"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate" "api" {
  domain_name       = local.api_host
  validation_method = "DNS"

  # Exportable public certificates are billed; keep the free, non-exportable kind.
  options {
    export = "DISABLED"
  }

  lifecycle {
    create_before_destroy = true
  }
}

locals {
  certificate_hosts = {
    frontend = local.frontend_host
    api      = local.api_host
  }
  certificate_validation = {
    frontend = one(aws_acm_certificate.frontend.domain_validation_options)
    api      = one(aws_acm_certificate.api.domain_validation_options)
  }
}

# Keep these records: ACM renews the certificates through them.
resource "cloudflare_dns_record" "certificate_validation" {
  for_each = local.certificate_validation

  zone_id = var.cloudflare_zone_id
  name    = trimsuffix(each.value.resource_record_name, ".")
  content = trimsuffix(each.value.resource_record_value, ".")
  type    = "CNAME"
  ttl     = 1
  proxied = false
  comment = "ExamTopics staging ACM validation (${each.key}); keep for renewal."

  lifecycle {
    # The name is unknown in a saved plan, so check it before Cloudflare is written.
    precondition {
      condition     = endswith(trimsuffix(each.value.resource_record_name, "."), ".${local.certificate_hosts[each.key]}")
      error_message = "An ACM validation record must be a name under its own staging host."
    }
  }
}

resource "aws_acm_certificate_validation" "frontend" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.frontend.arn
  validation_record_fqdns = [cloudflare_dns_record.certificate_validation["frontend"].name]
}

resource "aws_acm_certificate_validation" "api" {
  certificate_arn         = aws_acm_certificate.api.arn
  validation_record_fqdns = [cloudflare_dns_record.certificate_validation["api"].name]
}

resource "cloudflare_dns_record" "frontend" {
  zone_id = var.cloudflare_zone_id
  name    = local.frontend_host
  content = aws_cloudfront_distribution.frontend.domain_name
  type    = "CNAME"
  ttl     = 1
  proxied = false
  comment = "ExamTopics staging frontend (CloudFront); managed by Terraform."
}

resource "cloudflare_dns_record" "api" {
  zone_id = var.cloudflare_zone_id
  name    = local.api_host
  content = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].target_domain_name
  type    = "CNAME"
  ttl     = 1
  proxied = false
  comment = "ExamTopics staging API (API Gateway custom domain); managed by Terraform."

  # Point the host at the API only once the alias can receive traffic.
  depends_on = [aws_apigatewayv2_api_mapping.api]
}
