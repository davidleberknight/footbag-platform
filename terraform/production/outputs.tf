# =============================================================================
# Outputs — production
# =============================================================================

output "lightsail_static_ip" {
  description = "Static IP address of the Lightsail web instance"
  value       = aws_lightsail_static_ip.web.ip_address
}

output "origin_hostname" {
  description = "The origin's own name, which holds the CloudFront-to-origin certificate; empty until enable_origin_record creates it. scripts/provision-origin-tls.sh reads it."
  value       = var.enable_origin_record ? aws_route53_record.origin_a[0].fqdn : ""
}

output "origin_tls_role_arn" {
  description = "The role certbot assumes to write the origin's DNS-01 challenge record; empty until enable_origin_record creates it. scripts/provision-origin-tls.sh reads it."
  value       = var.enable_origin_record ? aws_iam_role.origin_tls[0].arn : ""
}

output "cloudfront_domain" {
  description = "CloudFront distribution domain name"
  value       = var.enable_cloudfront ? aws_cloudfront_distribution.main[0].domain_name : null
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID (used for cache invalidations)"
  value       = var.enable_cloudfront ? aws_cloudfront_distribution.main[0].id : null
}

output "acm_certificate_arn" {
  description = "ARN of the ACM certificate attached to CloudFront; null until the custom domain is enabled, since a distribution on its own cloudfront.net name uses CloudFront's certificate and issues none."
  value       = var.enable_platform_custom_domain ? aws_acm_certificate_validation.main[0].certificate_arn : null
}

output "snapshots_bucket_name" {
  description = "S3 bucket for SQLite DB snapshots"
  value       = aws_s3_bucket.snapshots.bucket
}

output "cloudtrail_bucket_name" {
  description = "S3 bucket the account-wide CloudTrail trail writes its log files to, versioned so a deleted log file is restored from its earlier version; null while the trail is off."
  value       = var.enable_cloudtrail ? aws_s3_bucket.cloudtrail[0].bucket : null
}

output "dr_bucket_name" {
  description = "Cross-region DR bucket for SQLite DB snapshots"
  value       = aws_s3_bucket.dr.bucket
}

output "routine_dr_bucket_name" {
  description = "Cross-region DR bucket holding the five-minute routine/ SQLite DB snapshots for two days. Read by scripts/verify-replication.sh."
  value       = aws_s3_bucket.routine_dr.bucket
}

output "snapshots_batch_replication_report" {
  description = "Where a Batch Replication job over the snapshot bucket writes its generated manifest and completion report: the snapshot bucket itself and the one key prefix the replication role may write there, outside every replicated and expiring generation. Read by scripts/backfill-replication.sh."
  value = {
    bucket = aws_s3_bucket.snapshots.bucket
    prefix = local.snapshots_batch_replication_prefix
  }
}

output "replication_alarm_enabled" {
  description = "Whether this environment arms the cross-region replication alarms. Read by scripts/apply-snapshot-retention.sh --verify to tell an alarm that is deliberately absent from an apply that did not land. Declared intent rather than what CloudWatch currently holds, so an environment that lost its alarm fails the verification instead of being read as deliberately unwatched."
  value       = var.enable_replication_alarm
}

output "maintenance_bucket_name" {
  description = "S3 bucket hosting the static maintenance page"
  value       = aws_s3_bucket.maintenance_page.bucket
}

output "media_bucket_name" {
  description = "S3 bucket for processed photo objects (CloudFront /media-store/* origin via OAC)"
  value       = aws_s3_bucket.media.bucket
}

output "media_dr_bucket_name" {
  description = "us-west-2 cross-region replication target for the media bucket"
  value       = aws_s3_bucket.media_dr.bucket
}

output "archive_bucket_name" {
  description = "S3 bucket holding the legacy archive mirror. The content publisher syncs into it."
  value       = var.enable_archive ? aws_s3_bucket.archive[0].bucket : null
}

output "archive_dr_bucket_name" {
  description = "us-west-2 cross-region replication target for the archive bucket. Null while the archive stack is off."
  value       = var.enable_archive ? aws_s3_bucket.archive_dr[0].bucket : null
}

output "archive_batch_replication_report" {
  description = "Where a Batch Replication job over the archive writes its generated manifest and completion report: the archive log bucket and the one key prefix the replication role may write there. Read by scripts/backfill-replication.sh. Null while the archive stack is off."
  value = var.enable_archive ? {
    bucket = aws_s3_bucket.archive_logs[0].bucket
    prefix = local.archive_batch_replication_prefix
  } : null
}

output "archive_distribution_id" {
  description = "CloudFront distribution ID for archive.footbag.org. Every publish ends with an invalidation against it, because the edge TTL is a year."
  value       = var.enable_archive ? aws_cloudfront_distribution.archive[0].id : null
}

output "archive_domain" {
  description = "Hostname the archive is served at: the custom domain once its flag is on, otherwise the distribution's own cloudfront.net name, which is the host the pre-DNS edge proof runs against."
  value       = var.enable_archive ? (var.enable_archive_custom_domain ? local.archive_domain : aws_cloudfront_distribution.archive[0].domain_name) : null
}

output "platform_url" {
  description = "Canonical origin the site is served at, which the host holds as PUBLIC_BASE_URL: the www host once the custom-domain flag is on (www, never the bare apex — the apex only 301s to www, so browsers send the www Origin on every mutation and the CSRF origin pin compares against this value; the apex form also fails the www-prefix indexability rule, deindexing the site, and mis-pins nginx's upstream Host), otherwise the distribution's own cloudfront.net name. Declared here rather than derived by an operator because the value changes at the DNS cutover, and the flag that moves it lives beside this output; a host left on the old value builds every absolute link, redirect and mail link against a hostname the site no longer answers on. During the notice window the host holds preview_url instead; public_base_url, which verify-host-env.sh reads, names the value the host must hold."
  value       = local.platform_url
}

output "preview_url" {
  description = "The temporary preview hostname, while its record exists: the base address the host holds through the cutover window, when www serves the migration notice and preview is the only public name reaching the platform. Null outside the window's preconditions, so a script that consumes it fails loudly rather than writing an address nothing serves."
  value       = local.preview_url
}

output "public_base_url" {
  description = "The base address the host must hold right now as PUBLIC_BASE_URL, and the value the deploy syncs from app/public_base_url: www once it serves the platform, preview while its record exists before that, otherwise the distribution's own name. Read by verify-host-env.sh."
  value       = var.enable_cloudfront ? local.public_base_url : null
}

output "cutover_notice_enabled" {
  description = "Whether the migration notice is compiled into the edge function right now. While it is up, www does not serve the platform, so public_base_url is not www; verify-host-env.sh checks public_base_url, not this output."
  value       = var.enable_cutover_notice
}

output "archive_key_pair_id" {
  description = "CloudFront public key ID the application names as CloudFront-Key-Pair-Id when it signs archive cookies. Only Terraform knows this value."
  value       = var.enable_archive ? aws_cloudfront_public_key.archive[local.archive_signing_key].id : null
}

output "archive_requires_signed_cookies" {
  description = "Whether archive content is gated on a signed cookie here. The edge proof reads this to know which answer a cookie-less request should draw: a refusal where the gate is on, the content itself where it is off. Declared intent rather than the distribution's live state, so an environment that loses its gate fails the proof instead of being marked open and passing."
  value       = var.enable_archive ? var.archive_require_signed_cookies : null
}

output "kms_key_arn" {
  description = "ARN of the KMS key used for SSM parameter encryption"
  value       = aws_kms_key.main.arn
}

output "jwt_signing_key_arn" {
  description = "ARN of the KMS asymmetric signing key used for session JWT signing. Read by scripts/test-smoke.sh."
  value       = aws_kms_key.jwt_signing.arn
}

output "ses_sender_identity" {
  description = "SES verified sender identity used as the From: header for outbound mail. Read by scripts/verify-host-env.sh and the other operator scripts that send or check mail."
  value       = var.ses_sender_identity
}

# Null rather than empty while the domain identity is off, so a plan that
# changes nothing reports no change to the outputs either.
output "ses_domain_verification_token" {
  description = "TXT value SES expects at _amazonses.<domain> to verify the domain identity. Null until ses_enable_domain_identity is on."
  value       = one(aws_ses_domain_identity.main[*].verification_token)
}

output "ses_domain_dkim_records" {
  description = "The three DKIM CNAMEs the domain identity needs, as name/value pairs. Null until ses_enable_domain_identity is on."
  value = var.ses_enable_domain_identity ? [
    for token in aws_ses_domain_dkim.main[0].dkim_tokens : {
      name  = "${token}._domainkey.${var.domain_name}"
      value = "${token}.dkim.amazonses.com"
    }
  ] : null
}

output "ses_configuration_set_bulk" {
  description = "SES configuration set carrying the bulk sending reputation. Read by scripts/rehearse-bulk-send.sh so the rehearsal names a set that exists in the environment under test."
  value       = aws_ses_configuration_set.bulk.name
}

output "lightsail_instance_name" {
  description = "Name of the Lightsail web instance. Used by operator scripts to look up the instance."
  value       = aws_lightsail_instance.web.name
}

output "alarm_topic_arn" {
  description = "ARN of the SNS alarm notification topic"
  value       = aws_sns_topic.alarms.arn
}

output "alarms_keyless_topic_arn" {
  description = "ARN of the alarm topic holding no customer key, which the key-disabled and alerting-disabled alarms also publish to"
  value       = aws_sns_topic.alarms_keyless.arn
}

output "ses_feedback_topic_arn" {
  description = "ARN of the SNS topic carrying SES bounce and complaint notifications. The app checks an inbound notification's publishing topic against this value, so every deploy copies it onto the host from app/ses_feedback_topic_arn."
  value       = aws_sns_topic.ses_feedback.arn
}

output "ses_feedback_queue_url" {
  description = "URL of the SQS queue carrying SES bounce and complaint notifications. The worker polls it; every deploy copies it onto the host from app/ses_feedback_queue_url, and it is empty until the feed queues are enabled."
  value       = var.enable_feed_queues ? aws_sqs_queue.ses_feedback_feed[0].url : ""
}

output "alarm_queue_url" {
  description = "URL of the SQS queue carrying platform alarm notifications. The worker polls it; every deploy copies it onto the host from app/alarm_queue_url, and it is empty until the feed queues are enabled."
  value       = var.enable_feed_queues ? aws_sqs_queue.alarm_feed[0].url : ""
}
