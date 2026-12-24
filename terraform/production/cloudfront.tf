# =============================================================================
# Cache & origin-request policies
# Managed policies (data sources) for HTML; two custom cache policies, both
# with the query string in the cache key for a URL-versioned cache-bust:
# media_assets for /media-store/* and static_assets for /css/*, /js/*, /img/*
# and /fonts/*.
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
# Origin Access Control for the maintenance bucket.
# Lets the CloudFront distribution read the maintenance.html object via SigV4
# without exposing the bucket publicly. Paired with
# aws_s3_bucket_policy.maintenance_page in s3.tf.
# =============================================================================

resource "aws_cloudfront_origin_access_control" "maintenance" {
  count                             = var.enable_cloudfront ? 1 : 0
  name                              = "${local.prefix}-maintenance-oac"
  description                       = "OAC for maintenance bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# =============================================================================
# Origin Access Control for the media bucket.
# Lets the CloudFront distribution read media objects via SigV4 without
# making the bucket public. Paired with aws_s3_bucket_policy.media in s3.tf.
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
# DD §1.5 says local-fs and S3 layouts mirror exactly, so S3 keys do NOT
# have a /media-store/ prefix. The prefix is purely a URL convention. When
# CloudFront forwards to S3, this function rewrites the URI so the origin
# sees the actual S3 key. Without it, S3 looks up
# media-store/{member-id}/detached/... and 404s.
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
  # use create-before-destroy.
  lifecycle {
    create_before_destroy = true
  }
}

# =============================================================================
# CloudFront Function: redirect the bare apex to the canonical www host
# The front door is www; the apex only redirects. Nothing implements that
# outside this function, and it cannot be implemented anywhere else: the
# default behaviour's origin request policy withholds the viewer Host header
# from the origin, and nginx pins the upstream Host to one canonical value, so
# the application cannot learn which name the visitor typed. A viewer-request
# function decides it at the edge, before the cache is consulted.
# =============================================================================

# The cutover migration notice rides this same function, behind a compile-time
# flag: it goes on in the window state, before the freeze, and visitors meet it
# once the freeze apply switches the alias records; going live is this flag
# lifting. It cannot ride enable_planned_maintenance, whose
# origin swap blanks every hostname including preview, while the window requires
# preview to serve the real site throughout — only a viewer-request function
# decides per hostname. The flag is compiled in by a literal-string substitution
# on the function source, so with it off the deployed code is byte-identical to
# the committed file; the unit suite exercises the source both ways by making
# the same substitution.
variable "enable_cutover_notice" {
  description = "Serve the migration notice on www from the edge function while preview passes through to the platform. On in the window state, in the second pass of the production-readiness sitting, after the custom domain and the preview record; www and the apex keep their legacy records until the write-freeze apply switches enable_apex_alias_records, so visitors see the notice only from then. Before that switch the legacy site must be frozen and the archive top-up complete, because nothing after it reaches the legacy site by name. Off is go-live, in the launch apply."
  type        = bool
  default     = false
}

resource "aws_cloudfront_function" "apex_redirect" {
  count   = var.enable_cloudfront ? 1 : 0
  name    = "${local.prefix}-apex-redirect"
  runtime = "cloudfront-js-2.0"
  publish = true
  comment = "Apex-to-www redirect, plus the cutover migration notice behind its compile-time flag"
  code = (
    var.enable_cutover_notice
    ? replace(
      file("${path.module}/cloudfront-functions/apex-redirect.js"),
      "var CUTOVER_NOTICE = false",
      "var CUTOVER_NOTICE = true",
    )
    : file("${path.module}/cloudfront-functions/apex-redirect.js")
  )

  lifecycle {
    # Same reason as the function above: a distribution that references it
    # blocks its deletion, so a replacement has to be created first.
    create_before_destroy = true

    # The function carries the two hostnames literally, because an edge function
    # takes no variables. This keeps that copy honest: if the domain is ever
    # changed here, the apply fails loudly instead of leaving every apex visitor
    # redirected to a host the distribution no longer serves.
    precondition {
      condition     = var.domain_name == "footbag.org"
      error_message = "cloudfront-functions/apex-redirect.js hardcodes footbag.org and www.footbag.org; update it to match domain_name before changing that variable."
    }

    # The notice flag is a literal substitution on the sentinel line, so the
    # sentinel must exist exactly once or the flip silently deploys the notice
    # dark (zero matches) or twice-defined (more than one). Checked here so the
    # failure is a loud apply-time error rather than a freeze act that raises
    # no notice.
    precondition {
      condition     = length(regexall("var CUTOVER_NOTICE = false", file("${path.module}/cloudfront-functions/apex-redirect.js"))) == 1
      error_message = "cloudfront-functions/apex-redirect.js must carry the sentinel 'var CUTOVER_NOTICE = false' exactly once; enable_cutover_notice flips it by literal substitution."
    }
  }
}

# =============================================================================
# Planned maintenance
# Two independent ways the maintenance page reaches a visitor. The automatic one
# is the 5xx fallback below: the origin breaks, CloudFront substitutes the page.
# This flag is the deliberate one, for a planned window where the origin is up
# and must not be shown.
#
# It is NOT the cutover lever. The origin swap below replaces the DEFAULT
# behaviour's origin, and that behaviour serves every hostname on the
# distribution — preview included — while the cutover window requires preview to
# serve the real site throughout. The cutover migration notice therefore lives in
# the viewer-request function on the default behaviour, behind its own
# compile-time flag, served per-hostname with the payment-webhook path exempt;
# this flag keeps the 5xx fallback and genuine post-launch windows, where
# blanking every hostname is the intent. The ruling is the decision titled "How
# the footbag.org Namespace Is Served" in the design record, which states why the
# two mechanisms are not interchangeable.
#
# On, every page path serves the page: the default behaviour swaps to the S3
# origin, and 403/404 route back to the page because an OAC-read bucket with no
# ListBucket answers 403 for every key that is not the page itself. The ordered
# behaviours are not conditioned on the flag: static assets, media, and the
# health path keep their normal routing (monitoring stays live through the
# window), and the page object itself answers 200 at its own URL. Off, the
# blocks below are absent entirely, so the app's own 403s and 404s reach the
# viewer untouched. Note the seam this leaves: the default behaviour still
# allows POST while swapped to S3, which answers 405 to a POST, outside every
# custom-error mapping — a webhook delivery during a window gets raw S3 XML.
# The cutover notice does not have that seam: its viewer-request function exempts
# the webhook path explicitly, which is one more reason the two are not
# interchangeable.
#
# The page is returned as 503, which is what a planned window means and what
# keeps search engines coming back instead of deindexing the site.
# =============================================================================

variable "enable_planned_maintenance" {
  description = "Serve the maintenance page for every request on every hostname, regardless of origin health. Default off; turned on for a genuine post-launch maintenance window and off again afterwards. NOT the cutover lever: it blanks every hostname including preview, which the cutover window needs serving the real site. The cutover notice is enable_cutover_notice, which decides per hostname."
  type        = bool
  default     = false
}

# =============================================================================
# CloudFront Distribution
# Origin: Lightsail static IP (nginx on port 80, or on 443 once
# enable_origin_https is on)
# TLS termination at edge using ACM certificate (us-east-1)
# Maintenance page fallback on 5xx from origin, or for every request while
# planned maintenance is on
# =============================================================================

# Set by scripts/set-terraform-gate.sh, which refuses it until the delegation
# is on Route 53 and the host reports an origin certificate with at least 14
# days left, and after the apply waits for the distribution to deploy, reads
# the live origin protocol back and asks the health path through CloudFront.
# Turning it off returns the hop to plaintext through lightsail_origin_dns,
# and is refused at plan while close_origin_port_80 is on.
variable "enable_origin_https" {
  description = "Switch CloudFront to reach the origin at origin.<domain> over https-only. Set to true only once enable_origin_record is on, scripts/provision-origin-tls.sh has issued the origin certificate and proved nginx serves it on 443, and origin_cert_days_to_expiry reports it."
  type        = bool
  default     = false
}

resource "aws_cloudfront_distribution" "main" {
  count               = var.enable_cloudfront ? 1 : 0
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "${local.prefix} distribution"
  default_root_object = ""
  price_class         = "PriceClass_100" # US + Europe — adjust for global reach

  # Aliases arrive only with the custom domain. Until then the distribution
  # answers on its own cloudfront.net name under the default certificate, which
  # is what lets production exist and be exercised before the zone move: an
  # alias needs a matching certificate, and that certificate cannot validate
  # until Route 53 serves the zone.
  #
  # preview.<domain> is the temporary pre-cutover platform hostname: it lets the
  # operator exercise the real distribution before the apex flip. The alias and
  # its certificate SAN exist from the certificate's first issuance, because ACM
  # replaces the whole certificate when a SAN is added later; the DNS record
  # itself is gated separately and is removed in the launch apply. Until then it
  # is the route to the platform while the public names serve the notice. The
  # name stays on the certificate, where it serves nothing once its record is
  # gone, because removing it would force a certificate replacement.
  aliases = var.enable_platform_custom_domain ? [
    var.domain_name, "www.${var.domain_name}", "preview.${var.domain_name}"
  ] : []

  # ── Origin: Lightsail nginx ───────────────────────────────────────────────
  # CloudFront requires a resolvable DNS hostname; raw IPs are not supported.
  # Until enable_origin_https is on, the origin is var.lightsail_origin_dns over
  # port 80; once it is on, the origin is origin.<domain>, the name the host's
  # certificate is issued for, over 443 with TLS 1.2. One gate selects both, so
  # CloudFront can never ask for TLS from a name no certificate covers, which
  # it answers with 502. The origin id is what scripts/lib/origin-tls.sh reads.
  origin {
    origin_id   = "lightsail-origin"
    domain_name = var.enable_origin_https ? "origin.${var.domain_name}" : var.lightsail_origin_dns

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = var.enable_origin_https ? "https-only" : "http-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }

    custom_header {
      name  = "X-Origin-Verify"
      value = data.aws_ssm_parameter.origin_verify_secret.value
    }
  }

  # ── Origin: S3 maintenance page (OAC-protected) ──────────────────────────
  origin {
    origin_id                = "s3-maintenance"
    domain_name              = aws_s3_bucket.maintenance_page.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.maintenance[0].id
  }

  # ── Origin: media bucket via OAC ─────────────────────────────────────────
  # CloudFront reads processed photo objects directly from S3. App writes
  # are handled by the app_runtime IAM policy (Put/Delete/Head only); reads
  # flow exclusively through this origin via OAC, never via direct S3 GetObject.
  origin {
    origin_id                = "media-s3-origin"
    domain_name              = aws_s3_bucket.media.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.media[0].id
  }

  # ── Default cache behaviour ───────────────────────────────────────────────
  # All HTML uses CachingDisabled; origin (Express middleware) sets
  # Cache-Control on every authenticated response.
  # While planned maintenance is on this points at the S3 page instead, and drops
  # the origin request policy: OAC signs the request itself, and forwarding
  # viewer headers to an S3 origin is what breaks virtual-host bucket routing.
  default_cache_behavior {
    target_origin_id       = var.enable_planned_maintenance ? "s3-maintenance" : "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id          = var.enable_planned_maintenance ? data.aws_cloudfront_cache_policy.caching_optimized.id : data.aws_cloudfront_cache_policy.caching_disabled.id
    origin_request_policy_id = var.enable_planned_maintenance ? null : data.aws_cloudfront_origin_request_policy.all_viewer_except_host_header.id

    # The apex redirect is associated here and nowhere else, deliberately. Only
    # pages are indexed and every page routes through this behaviour, so the
    # ordered behaviours below need no copy: an asset or media URL under the apex
    # is reached from a page that was itself redirected. /media-store/* could not
    # take it in any case, because CloudFront allows one function per event type
    # per behaviour and the prefix stripper already holds that slot there.
    #
    # It fires with planned maintenance both on and off. That toggle swaps this
    # behaviour's target origin, not the behaviour itself, and a viewer-request
    # function runs before CloudFront selects an origin, so the apex keeps
    # redirecting through the migration window, which is the correct behaviour.
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.apex_redirect[0].arn
    }
  }

  # ── Static assets — longer cache ─────────────────────────────────────────
  # WART: cors_s3_origin is the AWS-managed policy for S3 CORS preflight; it
  # forwards three CORS request headers to the origin. The four behaviors
  # below (/css/*, /js/*, /img/*, /fonts/*) target Lightsail nginx, not S3,
  # so the CORS forwarding is semantically misplaced but functionally
  # harmless (nginx ignores those headers for static assets). Future work:
  # switch to all_viewer_except_host_header or omit the origin request
  # policy entirely. Annotated in both trees: staging carried this note and
  # production carried the same misplacement unannotated, which reads as a
  # divergence to the parity audit when it is the same wart twice.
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
  ordered_cache_behavior {
    path_pattern           = "/health/*"
    target_origin_id       = "lightsail-origin"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]

    cache_policy_id          = data.aws_cloudfront_cache_policy.caching_disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host_header.id
  }

  # ── Maintenance page (S3 origin via OAC) ─────────────────────────────────
  # CloudFront serves /maintenance.html from the maintenance S3 bucket via
  # OAC. No origin_request_policy: OAC handles SigV4 signing, and forwarding
  # the viewer Host header to an S3 origin breaks virtual-host bucket routing.
  # Referenced by the custom_error_response blocks below to serve a static
  # maintenance page during origin 5xx outages.
  ordered_cache_behavior {
    path_pattern           = "/maintenance.html"
    target_origin_id       = "s3-maintenance"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id = data.aws_cloudfront_cache_policy.caching_optimized.id
  }

  # ── Custom error: serve maintenance page on 5xx ──────────────────────────
  # All four origin-failure statuses are covered, so a visitor never meets a
  # raw CloudFront error page: 500 when the origin returns an unhandled server
  # error, 502 and 503 when it is unreachable or refusing, and 504 when it stops
  # answering in time. Leaving any of them out means that failure mode alone
  # shows unbranded text naming the CDN, which reads as the whole site being
  # broken rather than briefly unavailable.
  custom_error_response {
    error_code            = 500
    response_code         = 503
    response_page_path    = "/maintenance.html"
    error_caching_min_ttl = 10
  }

  custom_error_response {
    error_code            = 502
    response_code         = 503
    response_page_path    = "/maintenance.html"
    error_caching_min_ttl = 10
  }

  custom_error_response {
    error_code            = 503
    response_code         = 503
    response_page_path    = "/maintenance.html"
    error_caching_min_ttl = 10
  }

  custom_error_response {
    error_code            = 504
    response_code         = 503
    response_page_path    = "/maintenance.html"
    error_caching_min_ttl = 10
  }

  # ── Planned maintenance: route every other status to the page too ─────────
  # Only present while the flag is on. The S3 origin answers 403 for every key
  # that is not the page (no ListBucket), so without these a visitor asking for
  # anything but /maintenance.html would get a bare S3 error document.
  dynamic "custom_error_response" {
    for_each = var.enable_planned_maintenance ? [403, 404] : []

    content {
      error_code            = custom_error_response.value
      response_code         = 503
      response_page_path    = "/maintenance.html"
      error_caching_min_ttl = 10
    }
  }

  # ── TLS ──────────────────────────────────────────────────────────────────
  # Two shapes, one block: the issued certificate once the custom domain is on,
  # CloudFront's own certificate before that. The default certificate serves
  # only the distribution's cloudfront.net name, which is exactly the reach a
  # pre-cutover production is meant to have.
  dynamic "viewer_certificate" {
    for_each = var.enable_platform_custom_domain ? [1] : []
    content {
      acm_certificate_arn      = aws_acm_certificate_validation.main[0].certificate_arn
      ssl_support_method       = "sni-only"
      minimum_protocol_version = "TLSv1.2_2021"
    }
  }

  dynamic "viewer_certificate" {
    for_each = var.enable_platform_custom_domain ? [] : [1]
    content {
      cloudfront_default_certificate = true
    }
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  # The https switch names origin.<domain>, which exists only while
  # enable_origin_record holds it, so either flag the wrong way round would
  # point CloudFront at a name nothing answers for.
  lifecycle {
    precondition {
      condition     = !var.enable_origin_https || var.enable_origin_record
      error_message = "enable_origin_https needs enable_origin_record: CloudFront would reach origin.${var.domain_name}, which exists only while enable_origin_record is on, and answer every visitor with 502."
    }
  }
}

# ── Access logs ──────────────────────────────────────────────────────────────
# The distribution kept no request record at all. Alarms fire on thresholds and
# say nothing about what traffic arrived, so the post-launch watch window had
# nothing to watch and any incident would be investigated with no way to tell a
# scraper from a spike, or to answer "what was accessed" about member data.
#
# Ninety days, matching the archive stack's log bucket and the CloudTrail floor:
# long enough to investigate an incident and short enough that the log set does
# not become its own liability.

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

# This bucket had no Terraform policy and a live one the log-delivery service
# wrote for itself when the delivery was created. Bringing it under management
# is not additive: an aws_s3_bucket_policy replaces whatever is there, so the
# delivery statements have to be reproduced here or log delivery stops silently
# and nobody notices until the logs are wanted. They are copied from the archive
# log bucket, which has always been Terraform-managed, and the shape is AWS's
# published one: writes under AWSLogs/<account>/ carrying the bucket-owner
# canned ACL, from a delivery source in this account.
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

# Standard logging through the log-delivery service rather than the older
# in-distribution `logging_config` block, which would require re-enabling S3
# ACLs on the log bucket; every bucket in this tree keeps ACLs disabled. This
# mirrors the archive stack exactly. CloudFront is a global service whose log
# delivery is configured out of us-east-1.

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

  # CloudFront's default fields in their standard order, without the query
  # string and the referring address: either can hold the name a member searched
  # for or the one-time code of an emailed link, neither of which is ever logged.
  record_fields = [
    "date",
    "time",
    "x-edge-location",
    "sc-bytes",
    "c-ip",
    "cs-method",
    "cs(Host)",
    "cs-uri-stem",
    "sc-status",
    "cs(User-Agent)",
    "cs(Cookie)",
    "x-edge-result-type",
    "x-edge-request-id",
    "x-host-header",
    "cs-protocol",
    "cs-bytes",
    "time-taken",
    "x-forwarded-for",
    "ssl-protocol",
    "ssl-cipher",
    "x-edge-response-result-type",
    "cs-protocol-version",
    "fle-status",
    "fle-encrypted-fields",
    "c-port",
    "time-to-first-byte",
    "x-edge-detailed-result-type",
    "sc-content-type",
    "sc-content-len",
    "sc-range-start",
    "sc-range-end",
  ]
}
