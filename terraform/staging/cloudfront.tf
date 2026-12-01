# =============================================================================
# Cache & origin-request policies
# Managed policies (data sources) for HTML and static assets; one custom cache
# policy for /media-store/* (query string in cache key, URL-versioned cache-bust).
# =============================================================================

data "aws_cloudfront_cache_policy" "caching_disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_cache_policy" "caching_optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host_header" {
  name = "Managed-AllViewerExceptHostHeader"
}

data "aws_cloudfront_origin_request_policy" "cors_s3_origin" {
  name = "Managed-CORS-S3Origin"
}

resource "aws_cloudfront_cache_policy" "media_assets" {
  name        = "${local.prefix}-media-assets"
  comment     = "Edge cache for /media-store/* with query string in cache key (URL-versioned cache-bust)"
  min_ttl     = 0
  default_ttl = 604800   # 7 days; matches express.static maxAge
  max_ttl     = 31536000 # 1 year ceiling

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = true
    enable_accept_encoding_brotli = true

    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "all"
    }
  }
}

# Edge cache for /css/* and /js/*. Mirrors media_assets: the query string is in the
# cache key, so the `?v=<content-hash>` token the app emits makes each content
# version a distinct, immutable edge entry and a deploy self-cache-busts with no
# manual invalidation.
resource "aws_cloudfront_cache_policy" "static_assets" {
  name        = "${local.prefix}-static-assets"
  comment     = "Edge cache for /css/* and /js/* with query string in cache key (?v=<content-hash> cache-bust)"
  min_ttl     = 0
  default_ttl = 604800   # 7 days
  max_ttl     = 31536000 # 1 year ceiling

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = true
    enable_accept_encoding_brotli = true

    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "none"
    }
    query_strings_config {
      query_string_behavior = "all"
    }
  }
}

# =============================================================================
# Origin Access Control for the media bucket
# Lets the CloudFront distribution read S3 objects via SigV4 without making the
# bucket public. Paired with aws_s3_bucket_policy.media in s3.tf.
# =============================================================================

resource "aws_cloudfront_origin_access_control" "media" {
  count                             = var.enable_cloudfront ? 1 : 0
  name                              = "${local.prefix}-media-oac"
  description                       = "OAC for media bucket (URL-versioned cache-bust + immutable PUTs)"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# =============================================================================
# CloudFront Function: strip /media-store/ prefix from viewer-request URI
# DD §1.5 says local-fs and S3 layouts mirror exactly, so S3 keys do NOT have
# a /media-store/ prefix. The prefix is purely a URL convention. When CloudFront
# forwards to S3, this function rewrites the URI so the origin sees the actual
# S3 key. Without it, S3 looks up media-store/avatars/... and 404s.
# =============================================================================

resource "aws_cloudfront_function" "strip_media_store_prefix" {
  count   = var.enable_cloudfront ? 1 : 0
  name    = "${local.prefix}-strip-media-store-prefix"
  runtime = "cloudfront-js-2.0"
  publish = true
  comment = "Strips /media-store/ from viewer-request URI before forwarding to S3 origin (DD §1.5)"
  code    = file("${path.module}/cloudfront-functions/strip-media-store-prefix.js")

  # CloudFront Functions cannot be deleted while a distribution still
  # references them, so renames or code changes that force replacement must
  # use create-before-destroy: Terraform creates the new function (different
  # AWS-side `name` is required, which is true when the rename is the cause
  # of replacement), updates the distribution to reference the new ARN, then
  # destroys the old function once nothing uses it.
  lifecycle {
    create_before_destroy = true
  }
}

# =============================================================================
# CloudFront Distribution
# Origin: Lightsail public DNS hostname (nginx on port 80)
# TLS termination at edge using ACM certificate (us-east-1)
# =============================================================================

# Parity: differs: aws_cloudfront_distribution.main aliases: staging serves on its cloudfront.net name with no custom domain or certificate; production's is proved on production before any DNS change
# Parity: differs: aws_cloudfront_distribution.main viewer_certificate: staging serves on its cloudfront.net name with no custom domain or certificate; production's is proved on production before any DNS change
# Parity: differs: aws_cloudfront_distribution.main dynamic.viewer_certificate: staging serves on its cloudfront.net name with no custom domain or certificate; production's is proved on production before any DNS change
# Parity: differs: aws_cloudfront_distribution.main custom_error_response: production alone serves the maintenance page from the edge, proved on production by the planned-maintenance rehearsal
# Parity: differs: aws_cloudfront_distribution.main dynamic.custom_error_response: production alone serves the maintenance page from the edge, proved on production by the planned-maintenance rehearsal
# Parity: differs: aws_cloudfront_distribution.main ordered_cache_behavior: production alone serves the maintenance page from the edge, proved on production by the planned-maintenance rehearsal
# Parity: differs: aws_cloudfront_distribution.main default_cache_behavior: production alone serves the maintenance page from the edge, proved on production by the planned-maintenance rehearsal
# Parity: differs: aws_cloudfront_distribution.main origin: origin TLS needs origin.<domain> in a zone staging does not have; proved on production by scripts/provision-origin-tls.sh
# Parity: differs: aws_cloudfront_distribution.main lifecycle: origin TLS needs origin.<domain> in a zone staging does not have; proved on production by scripts/provision-origin-tls.sh
resource "aws_cloudfront_distribution" "main" {
  count = var.enable_cloudfront ? 1 : 0

  enabled             = true
  is_ipv6_enabled     = true
  comment             = "${local.prefix} distribution"
  default_root_object = ""
  price_class         = "PriceClass_100" # US + Europe — adjust for global reach

  # DEFERRED: custom domain aliases commented out for initial test deployment.
  # Uncomment and set domain_name + route53_zone_id in terraform.tfvars when
  # ready to attach a real domain. Also re-enable acm.tf and route53.tf.
  # aliases = [var.domain_name, "www.${var.domain_name}"]

  # ── Origin: Lightsail nginx ───────────────────────────────────────────────
  # CloudFront requires a resolvable DNS hostname — raw IPs are not supported.
  # Lightsail does not provide public DNS hostnames (unlike EC2).
  # publicDnsName in the Lightsail API always returns None.
  # For staging: set lightsail_origin_dns = "<static_ip>.nip.io"
  # For production: use a real DNS A record pointing to the static IP.
  # Set lightsail_origin_dns in terraform.tfvars before the second apply pass.
  origin {
    origin_id   = "lightsail-origin"
    domain_name = var.lightsail_origin_dns

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "http-only" # nginx on Lightsail listens on 80
      origin_ssl_protocols   = ["TLSv1.2"]
    }

    custom_header {
      name  = "X-Origin-Verify"
      value = data.aws_ssm_parameter.origin_verify_secret.value
    }
  }

  # ── Origin: media bucket via OAC ──────────────────────────────────────────
  # CloudFront reads processed photo objects directly from S3. App writes are
  # handled by the app_runtime IAM policy (Put/Delete/Head only); reads flow
  # exclusively through this origin via OAC, never via direct S3 GetObject.
  origin {
    origin_id                = "media-s3-origin"
    domain_name              = aws_s3_bucket.media.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.media[0].id
  }

  # Maintenance-page S3 origin deliberately absent here, not deferred. Staging has
  # no audience to shield from a broken origin, and the production toggle is
  # rehearsed on production itself before it is relied on: apply it, fetch the
  # page, turn it off, all while there is no time pressure. That exercises the
  # real distribution, bucket and certificate, which a staging copy cannot.
  # The maintenance bucket still exists here so both trees hold the same buckets.

  # ── Default cache behaviour ───────────────────────────────────────────────
  # All HTML uses CachingDisabled; origin (Express middleware) sets
  # Cache-Control on every authenticated response.
  # Origin request policy is AllViewerExceptHostHeader: forwards everything
  # EXCEPT Host. The canonical OAC-S3 pattern (DD §6.2) requires no Host
  # forwarding to an S3 origin; the AWS-recommended policy for any custom
  # HTTP origin (Lightsail nginx here) is the same. Avoiding AllViewer
  # uniformly prevents the bug class that bit /media/* before the fix.
  default_cache_behavior {
    target_origin_id       = "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id          = data.aws_cloudfront_cache_policy.caching_disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host_header.id
  }

  # ── Static assets — longer cache ─────────────────────────────────────────
  # WART: cors_s3_origin is the AWS-managed policy for S3 CORS preflight; it
  # forwards three CORS request headers to the origin. The four behaviors
  # below (/css/*, /js/*, /img/*, /fonts/*) target Lightsail nginx, not S3,
  # so the CORS forwarding is semantically misplaced but functionally
  # harmless (nginx ignores those headers for static assets). Future work:
  # switch to all_viewer_except_host_header or omit the origin request
  # policy entirely.
  ordered_cache_behavior {
    path_pattern           = "/css/*"
    target_origin_id       = "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id          = aws_cloudfront_cache_policy.static_assets.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.cors_s3_origin.id
  }

  # ── JavaScript — longer cache ──────────────────────────────────────────
  ordered_cache_behavior {
    path_pattern           = "/js/*"
    target_origin_id       = "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id          = aws_cloudfront_cache_policy.static_assets.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.cors_s3_origin.id
  }

  # ── Images — longer cache ────────────────────────────────────────────
  ordered_cache_behavior {
    path_pattern           = "/img/*"
    target_origin_id       = "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id          = aws_cloudfront_cache_policy.static_assets.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.cors_s3_origin.id
  }

  # ── Web fonts — longer cache ─────────────────────────────────────────────
  ordered_cache_behavior {
    path_pattern           = "/fonts/*"
    target_origin_id       = "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id          = aws_cloudfront_cache_policy.static_assets.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.cors_s3_origin.id
  }

  # ── Member photos and system-account media (S3 origin) — query-string in cache key (URL-versioned cache-bust) ─
  # Binary media is served under the dedicated `/media-store/*` URL prefix,
  # disjoint from the `/media` user-facing app section (routes `/media`,
  # `/media/:galleryId`, `/media/browse`). The app section flows through the
  # default cache behavior to lightsail-origin; only `/media-store/*` is
  # diverted to S3.
  #
  # No origin_request_policy: OAC handles SigV4 signing, and forwarding the
  # viewer Host header to an S3 origin breaks virtual-host bucket routing.
  # AllViewer forwarded Host=<cloudfront-domain> to S3, so S3 could not map
  # the Host to any bucket and returned generic NotFound before the bucket
  # policy was even evaluated. With no origin request policy plus a cache
  # policy that forwards no headers/cookies, CloudFront sets Host to the S3
  # origin domain and the OAC signature matches.
  ordered_cache_behavior {
    path_pattern           = "/media-store/*"
    target_origin_id       = "media-s3-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id = aws_cloudfront_cache_policy.media_assets.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.strip_media_store_prefix[0].arn
    }
  }

  # ── Health probes — pass through uncached ────────────────────────────────
  # Origin request policy: AllViewerExceptHostHeader (see default_cache_behavior).
  ordered_cache_behavior {
    path_pattern           = "/health/*"
    target_origin_id       = "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]

    cache_policy_id          = data.aws_cloudfront_cache_policy.caching_disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host_header.id
  }

  # No custom_error_response blocks: they would point at a maintenance page this
  # tree deliberately does not serve (see the origin section above). A staging 5xx
  # reaches the viewer as a 5xx, which is what a test environment should do.
  # Parity: production only: aws_cloudfront_origin_access_control.maintenance
  # Parity: production only: aws_s3_object.maintenance_page_html

  # ── TLS ──────────────────────────────────────────────────────────────────
  # The default CloudFront certificate is the permanent staging stance:
  # staging serves on its unpublished *.cloudfront.net URL and never attaches
  # a custom domain (acm.tf and route53.tf stay commented reference shapes).
  viewer_certificate {
    cloudfront_default_certificate = true
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }
}

# ── Access logs ──────────────────────────────────────────────────────────────
# Mirrors production so the two environments do not diverge, and so a delivery
# failure is seen here first. Ninety days, matching the archive log bucket in
# this tree and the CloudTrail floor.

resource "aws_s3_bucket" "platform_logs" {
  count  = var.enable_cloudfront ? 1 : 0
  bucket = "${local.prefix}-platform-logs"
}

resource "aws_s3_bucket_public_access_block" "platform_logs" {
  count                   = var.enable_cloudfront ? 1 : 0
  bucket                  = aws_s3_bucket.platform_logs[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "platform_logs" {
  count  = var.enable_cloudfront ? 1 : 0
  bucket = aws_s3_bucket.platform_logs[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "platform_logs" {
  count  = var.enable_cloudfront ? 1 : 0
  bucket = aws_s3_bucket.platform_logs[0].id

  rule {
    id     = "expire-platform-access-logs"
    status = "Enabled"
    filter {}
    expiration {
      days = 90
    }
  }
}

# Mirrors production. This bucket had no Terraform policy and a live one the
# log-delivery service wrote for itself; an aws_s3_bucket_policy replaces that
# wholesale, so the delivery statements are reproduced here or delivery stops
# silently. Copied from the archive log bucket, which has always been managed.
data "aws_iam_policy_document" "platform_logs" {
  count = var.enable_cloudfront ? 1 : 0

  statement {
    sid    = "DenyPlaintextAccess"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.platform_logs[0].arn,
      "${aws_s3_bucket.platform_logs[0].arn}/*",
    ]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  statement {
    sid       = "AWSLogDeliveryWrite"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.platform_logs[0].arn}/AWSLogs/${var.aws_account_id}/*"]

    principals {
      type        = "Service"
      identifiers = ["delivery.logs.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-acl"
      values   = ["bucket-owner-full-control"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.aws_account_id]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:logs:us-east-1:${var.aws_account_id}:delivery-source:*"]
    }
  }

  statement {
    sid       = "AWSLogDeliveryAclCheck"
    effect    = "Allow"
    actions   = ["s3:GetBucketAcl", "s3:ListBucket"]
    resources = [aws_s3_bucket.platform_logs[0].arn]

    principals {
      type        = "Service"
      identifiers = ["delivery.logs.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.aws_account_id]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:logs:us-east-1:${var.aws_account_id}:delivery-source:*"]
    }
  }
}

resource "aws_s3_bucket_policy" "platform_logs" {
  count  = var.enable_cloudfront ? 1 : 0
  bucket = aws_s3_bucket.platform_logs[0].id
  policy = data.aws_iam_policy_document.platform_logs[0].json
}

# The log-delivery service rather than the in-distribution `logging_config`
# block, which would require re-enabling S3 ACLs on the log bucket; every bucket
# in this tree keeps ACLs disabled. CloudFront log delivery is configured out of
# us-east-1.

resource "aws_cloudwatch_log_delivery_source" "platform_access_logs" {
  count        = var.enable_cloudfront ? 1 : 0
  provider     = aws.us_east_1
  name         = "${local.prefix}-platform-access-logs"
  log_type     = "ACCESS_LOGS"
  resource_arn = aws_cloudfront_distribution.main[0].arn
}

resource "aws_cloudwatch_log_delivery_destination" "platform_access_logs" {
  count         = var.enable_cloudfront ? 1 : 0
  provider      = aws.us_east_1
  name          = "${local.prefix}-platform-access-logs"
  output_format = "w3c"

  delivery_destination_configuration {
    destination_resource_arn = aws_s3_bucket.platform_logs[0].arn
  }
}

resource "aws_cloudwatch_log_delivery" "platform_access_logs" {
  count                    = var.enable_cloudfront ? 1 : 0
  provider                 = aws.us_east_1
  delivery_source_name     = aws_cloudwatch_log_delivery_source.platform_access_logs[0].name
  delivery_destination_arn = aws_cloudwatch_log_delivery_destination.platform_access_logs[0].arn
}
