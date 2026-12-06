mock_provider "aws" {}

mock_provider "aws" {
  alias = "us_east_1"
}

mock_provider "cloudflare" {}

variables {
  staging_account_id    = "123456789012"
  staging_domain        = "staging.example.com"
  cloudflare_zone_id    = "0123456789abcdef0123456789abcdef"
  lambda_package_path   = "build/fixture.zip"
  lambda_package_sha256 = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
}

run "staging_defaults" {
  command = plan

  # The policy id is computed, so it is unknown in a mocked plan. A fixed mock
  # id lets the cache behaviours' linkage be asserted at plan time.
  override_resource {
    target          = aws_cloudfront_response_headers_policy.frontend
    override_during = plan
    values = {
      id = "mock-frontend-headers-policy"
    }
  }

  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.frontend.block_public_acls,
      aws_s3_bucket_public_access_block.frontend.block_public_policy,
      aws_s3_bucket_public_access_block.frontend.ignore_public_acls,
      aws_s3_bucket_public_access_block.frontend.restrict_public_buckets,
      aws_cloudfront_origin_access_control.frontend.signing_behavior == "always"
    ])
    error_message = "The frontend must use a private S3 origin with signed CloudFront requests."
  }

  assert {
    condition = (
      output.frontend_url == "https://staging.example.com" &&
      output.api_url == "https://staging.api.example.com" &&
      length(aws_budgets_budget.staging) == 0
    )
    error_message = "Staging must use the configured staging hosts and leave budget creation opt-in."
  }

  assert {
    condition = (
      length([
        for item in aws_cloudfront_response_headers_policy.frontend.custom_headers_config[0].items : item
        if item.header == "Content-Security-Policy-Report-Only" &&
        item.override &&
        strcontains(item.value, "default-src 'self'") &&
        strcontains(item.value, "connect-src 'self' https://staging.api.example.com https://examtopics-staging-bulk-123456789012.s3.ap-southeast-2.amazonaws.com")
      ]) == 1 &&
      aws_cloudfront_response_headers_policy.frontend.security_headers_config[0].frame_options[0].frame_option == "DENY" &&
      !aws_cloudfront_response_headers_policy.frontend.security_headers_config[0].strict_transport_security[0].include_subdomains
    )
    error_message = "The frontend headers policy must send a Report-Only CSP that allows the staging API and bulk uploads, deny framing and keep HSTS off subdomains."
  }

  assert {
    condition = alltrue([
      for policy_id in [
        aws_cloudfront_distribution.frontend.default_cache_behavior[0].response_headers_policy_id,
        aws_cloudfront_distribution.frontend.ordered_cache_behavior[0].response_headers_policy_id,
      ] : policy_id == aws_cloudfront_response_headers_policy.frontend.id && policy_id != "67f7725c-6f97-4210-82d7-5512b31e9d03"
    ])
    error_message = "Both frontend cache behaviours must use the custom response headers policy, not the managed one."
  }
}

run "budget_with_alerts" {
  command = plan

  variables {
    budget_alert_email = "staging-alerts@example.com"
  }

  assert {
    condition = (
      aws_budgets_budget.staging[0].limit_amount == "20" &&
      !aws_budgets_budget.staging[0].cost_types[0].include_credit &&
      length(aws_budgets_budget.staging[0].notification) == 5
    )
    error_message = "The $20 monthly budget must exclude credits and configure five alerts."
  }
}

run "finbert_staging_hosts" {
  command = plan

  variables {
    staging_domain = "staging.examtopics.finbert.ngo"
  }

  assert {
    condition = (
      output.frontend_url == "https://staging.examtopics.finbert.ngo" &&
      output.api_url == "https://staging.api.examtopics.finbert.ngo" &&
      toset(aws_cloudfront_distribution.frontend.aliases) == toset(["staging.examtopics.finbert.ngo"]) &&
      alltrue([
        for item in aws_cloudfront_response_headers_policy.frontend.custom_headers_config[0].items :
        strcontains(item.value, "connect-src 'self' https://staging.api.examtopics.finbert.ngo")
        if item.header == "Content-Security-Policy-Report-Only"
      ])
    )
    error_message = "The finbert.ngo staging hosts, CloudFront alias and CSP must use the same staging domain."
  }
}

run "reject_production_hostname" {
  command = plan

  variables {
    staging_domain = "examtopics.finbert.ngo"
  }

  expect_failures = [var.staging_domain]
}

run "certificates_and_dns_for_staging_hosts_only" {
  command = plan

  variables {
    staging_domain = "staging.examtopics.finbert.ngo"
  }

  assert {
    condition = (
      aws_acm_certificate.frontend.domain_name == "staging.examtopics.finbert.ngo" &&
      aws_acm_certificate.api.domain_name == "staging.api.examtopics.finbert.ngo" &&
      aws_acm_certificate.frontend.validation_method == "DNS" &&
      aws_acm_certificate.api.validation_method == "DNS"
    )
    error_message = "Terraform must issue DNS-validated certificates for exactly the two staging hosts."
  }

  assert {
    condition = (
      cloudflare_dns_record.frontend.name == "staging.examtopics.finbert.ngo" &&
      cloudflare_dns_record.api.name == "staging.api.examtopics.finbert.ngo" &&
      alltrue([
        for record in concat([cloudflare_dns_record.frontend, cloudflare_dns_record.api],
        values(cloudflare_dns_record.certificate_validation)) :
        record.type == "CNAME" && !record.proxied && record.zone_id == "0123456789abcdef0123456789abcdef"
      ]) &&
      toset(keys(cloudflare_dns_record.certificate_validation)) == toset(["frontend", "api"])
    )
    error_message = "Cloudflare must hold DNS-only CNAMEs for the staging hosts and their two validation records, never the production host."
  }

  assert {
    condition = alltrue([
      for record in concat([cloudflare_dns_record.frontend, cloudflare_dns_record.api],
      values(cloudflare_dns_record.certificate_validation)) : length(record.comment) <= 100
    ])
    error_message = "Cloudflare Free zones accept record comments of at most 100 characters."
  }

  assert {
    condition = alltrue([
      for cert in [aws_acm_certificate.frontend, aws_acm_certificate.api] : cert.options[0].export == "DISABLED"
    ])
    error_message = "Staging certificates must stay non-exportable (exportable public certificates are billed)."
  }
}

run "services_use_the_validated_certificates" {
  command = plan

  variables {
    staging_domain = "staging.examtopics.finbert.ngo"
  }

  override_resource {
    target          = aws_acm_certificate.frontend
    override_during = plan
    values = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/mock-frontend"
      domain_validation_options = [{
        domain_name           = "staging.examtopics.finbert.ngo"
        resource_record_name  = "_f1.staging.examtopics.finbert.ngo."
        resource_record_type  = "CNAME"
        resource_record_value = "_f2.acm-validations.aws."
      }]
    }
  }

  override_resource {
    target          = aws_acm_certificate.api
    override_during = plan
    values = {
      arn = "arn:aws:acm:ap-southeast-2:123456789012:certificate/mock-api"
      domain_validation_options = [{
        domain_name           = "staging.api.examtopics.finbert.ngo"
        resource_record_name  = "_a1.staging.api.examtopics.finbert.ngo."
        resource_record_type  = "CNAME"
        resource_record_value = "_a2.acm-validations.aws."
      }]
    }
  }

  assert {
    condition = (
      aws_acm_certificate_validation.frontend.certificate_arn == "arn:aws:acm:us-east-1:123456789012:certificate/mock-frontend" &&
      aws_cloudfront_distribution.frontend.viewer_certificate[0].acm_certificate_arn == aws_acm_certificate_validation.frontend.certificate_arn &&
      aws_acm_certificate_validation.api.certificate_arn == "arn:aws:acm:ap-southeast-2:123456789012:certificate/mock-api" &&
      aws_apigatewayv2_domain_name.api.domain_name_configuration[0].certificate_arn == aws_acm_certificate_validation.api.certificate_arn
    )
    error_message = "CloudFront and the API custom domain must use their own validated staging certificates."
  }

  assert {
    condition = (
      cloudflare_dns_record.certificate_validation["frontend"].name == "_f1.staging.examtopics.finbert.ngo" &&
      cloudflare_dns_record.certificate_validation["frontend"].content == "_f2.acm-validations.aws" &&
      cloudflare_dns_record.certificate_validation["api"].name == "_a1.staging.api.examtopics.finbert.ngo" &&
      cloudflare_dns_record.certificate_validation["api"].content == "_a2.acm-validations.aws" &&
      aws_acm_certificate_validation.frontend.validation_record_fqdns == toset(["_f1.staging.examtopics.finbert.ngo"]) &&
      aws_acm_certificate_validation.api.validation_record_fqdns == toset(["_a1.staging.api.examtopics.finbert.ngo"])
    )
    error_message = "Each certificate must be validated by its own ACM record, written without the trailing dot."
  }
}

run "reject_validation_record_outside_staging" {
  command = plan

  override_resource {
    target          = aws_acm_certificate.api
    override_during = plan
    values = {
      domain_validation_options = [{
        domain_name           = "staging.api.example.com"
        resource_record_name  = "_a1.api.example.com."
        resource_record_type  = "CNAME"
        resource_record_value = "_a2.acm-validations.aws."
      }]
    }
  }

  expect_failures = [cloudflare_dns_record.certificate_validation]
}

run "reject_invalid_cloudflare_zone_id" {
  command = plan

  variables {
    cloudflare_zone_id = "finbert.ngo"
  }

  expect_failures = [var.cloudflare_zone_id]
}
