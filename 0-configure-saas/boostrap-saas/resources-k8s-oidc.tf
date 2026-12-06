# Keep OIDC content writes out of the hosted Terraform role and Cloudflare.
locals {
  k8s_oidc_host  = "k8s-oidc-backbone.${var.cloudflare_main_domain}"
  k8s_oidc_files = "${path.module}/../../1-provision/env/backbone/files"
  k8s_oidc_objects = {
    ".well-known/openid-configuration" = {
      content_type = "application/json"
      body         = file("${local.k8s_oidc_files}/k8s-oidc-backbone-discovery.json")
    }
    "openid/v1/jwks" = {
      content_type = "application/jwk-set+json"
      body         = file("${local.k8s_oidc_files}/k8s-oidc-backbone-jwks.json")
    }
  }
}

resource "aws_s3_bucket" "k8s_oidc" {
  bucket = "${replace(local.k8s_oidc_host, ".", "-")}-${var.aws_admin_account_id}"
}

resource "aws_s3_bucket_public_access_block" "k8s_oidc" {
  bucket                  = aws_s3_bucket.k8s_oidc.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_object" "k8s_oidc" {
  for_each = local.k8s_oidc_objects

  bucket       = aws_s3_bucket.k8s_oidc.id
  key          = each.key
  content      = each.value.body
  source_hash  = sha256(each.value.body)
  content_type = each.value.content_type
}

resource "aws_acm_certificate" "k8s_oidc" {
  # CloudFront only accepts ACM certificates issued in us-east-1.
  region            = "us-east-1"
  domain_name       = local.k8s_oidc_host
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "cloudflare_dns_record" "k8s_oidc_certificate" {
  zone_id = data.cloudflare_zone.main.id
  name    = trimsuffix(one(aws_acm_certificate.k8s_oidc.domain_validation_options).resource_record_name, ".")
  content = trimsuffix(one(aws_acm_certificate.k8s_oidc.domain_validation_options).resource_record_value, ".")
  type    = "CNAME"
  proxied = false
  ttl     = 300
}

resource "aws_acm_certificate_validation" "k8s_oidc" {
  region                  = "us-east-1"
  certificate_arn         = aws_acm_certificate.k8s_oidc.arn
  validation_record_fqdns = [cloudflare_dns_record.k8s_oidc_certificate.name]
}

resource "aws_cloudfront_origin_access_control" "k8s_oidc" {
  name                              = local.k8s_oidc_host
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_distribution" "k8s_oidc" {
  enabled         = true
  is_ipv6_enabled = true
  aliases         = [local.k8s_oidc_host]

  origin {
    domain_name              = aws_s3_bucket.k8s_oidc.bucket_regional_domain_name
    origin_id                = "oidc-documents"
    origin_access_control_id = aws_cloudfront_origin_access_control.k8s_oidc.id
  }

  default_cache_behavior {
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    target_origin_id       = "oidc-documents"
    viewer_protocol_policy = "https-only"
    # Do not hold a stale JWKS during ServiceAccount key rotation.
    cache_policy_id = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # Managed-CachingDisabled
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.k8s_oidc.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

data "aws_iam_policy_document" "k8s_oidc_bucket" {
  statement {
    actions   = ["s3:GetObject"]
    resources = [for key in keys(local.k8s_oidc_objects) : "${aws_s3_bucket.k8s_oidc.arn}/${key}"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.k8s_oidc.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "k8s_oidc" {
  bucket = aws_s3_bucket.k8s_oidc.id
  policy = data.aws_iam_policy_document.k8s_oidc_bucket.json

  depends_on = [aws_s3_bucket_public_access_block.k8s_oidc]
}

resource "cloudflare_dns_record" "k8s_oidc" {
  zone_id = data.cloudflare_zone.main.id
  name    = local.k8s_oidc_host
  content = aws_cloudfront_distribution.k8s_oidc.domain_name
  type    = "CNAME"
  proxied = false
  ttl     = 300

  depends_on = [aws_s3_bucket_policy.k8s_oidc, aws_s3_object.k8s_oidc]
}
