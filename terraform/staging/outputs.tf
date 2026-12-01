# =============================================================================
# Outputs — staging
# =============================================================================

output "lightsail_static_ip" {
  description = "Static IP address of the Lightsail web instance"
  value       = aws_lightsail_static_ip.web.ip_address
}

output "cloudfront_domain" {
  description = "CloudFront distribution domain name"
  value       = var.enable_cloudfront ? aws_cloudfront_distribution.main[0].domain_name : null
}

# Deliberately simpler than production's, which chooses between the apex and the
# distribution name on the custom-domain flag. Staging serves on its default
# CloudFront name and attaches no custom domain by design, so there is no second
# state for this value to take here.
# Parity: differs: output.platform_url description: each tree's prose describes its own environment
output "platform_url" {
  description = "Canonical origin the site is served at, which the host holds as PUBLIC_BASE_URL. Declared here rather than derived by an operator, so the host is never left building absolute links, redirects and mail links against a hostname the site does not answer on."
  value       = local.platform_url
}

# Parity: differs: output.public_base_url description: each tree's prose describes its own environment
output "public_base_url" {
  description = "The base address the host must hold as PUBLIC_BASE_URL, and the value the deploy syncs from app/public_base_url. Staging has one state, its distribution's own name. Read by verify-host-env.sh."
  value       = local.platform_url
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID (used for cache invalidations)"
  value       = var.enable_cloudfront ? aws_cloudfront_distribution.main[0].id : null
}

# Staging never attaches a custom domain (default cloudfront.net URL by
# design), so no certificate output exists; the commented shape is reference.
# output "acm_certificate_arn" {
#   description = "ARN of the ACM certificate attached to CloudFront"
#   value       = aws_acm_certificate_validation.main.certificate_arn
# }

output "snapshots_bucket_name" {
  description = "S3 bucket for SQLite DB snapshots"
  value       = aws_s3_bucket.snapshots.bucket
}

output "routine_dr_bucket_name" {
  description = "Cross-region DR bucket holding the five-minute routine/ SQLite DB snapshots for two days. Read by scripts/verify-replication.sh."
  value       = aws_s3_bucket.routine_dr.bucket
}

output "media_bucket_name" {
  description = "S3 bucket for processed photo objects (CloudFront /media-store/* origin via OAC)"
  value       = aws_s3_bucket.media.bucket
}

output "media_dr_bucket_name" {
  description = "us-west-2 cross-region replication target for the media bucket"
  value       = aws_s3_bucket.media_dr.bucket
}

# Parity: differs: output.replication_alarm_enabled description: each tree's prose describes its own environment
output "replication_alarm_enabled" {
  description = "Whether this environment arms the cross-region replication alarms. Published in both trees so the verification reads the same name wherever it runs; here the flag governs the media and routine snapshot replication, because staging's snapshot bucket replicates its routine/ stream only and has no locked hourly and daily copy to watch."
  value       = var.enable_replication_alarm
}

output "maintenance_bucket_name" {
  description = "S3 bucket hosting the static maintenance page"
  value       = aws_s3_bucket.maintenance_page.bucket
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

# Parity: differs: output.archive_distribution_id description: each tree's prose describes its own environment
output "archive_distribution_id" {
  description = "CloudFront distribution ID for the legacy archive. Every publish ends with an invalidation against it, because the edge TTL is a year."
  value       = var.enable_archive ? aws_cloudfront_distribution.archive[0].id : null
}

# Parity: differs: output.archive_domain description: each tree's prose describes its own environment
output "archive_domain" {
  description = "Hostname the archive is served at: the custom domain once its flag is on, otherwise the distribution's own cloudfront.net name, which is the host the hand-signed-cookie edge proof runs against."
  value       = var.enable_archive ? (var.enable_archive_custom_domain ? local.archive_domain : aws_cloudfront_distribution.archive[0].domain_name) : null
}

# Parity: differs: output.archive_key_pair_id description: each tree's prose describes its own environment
output "archive_key_pair_id" {
  description = "CloudFront public key ID named as CloudFront-Key-Pair-Id when signing archive cookies. Only Terraform knows this value."
  value       = var.enable_archive ? aws_cloudfront_public_key.archive[0].id : null
}

output "archive_requires_signed_cookies" {
  description = "Whether archive content is gated on a signed cookie here. The edge proof reads this to know which answer a cookie-less request should draw: a refusal where the gate is on, the content itself where it is off. Declared intent rather than the distribution's live state, so an environment that loses its gate fails the proof instead of being marked open and passing."
  value       = var.enable_archive ? var.archive_require_signed_cookies : null
}

output "kms_key_arn" {
  description = "ARN of the KMS key used for SSM parameter encryption"
  value       = aws_kms_key.main.arn
}

output "alarm_topic_arn" {
  description = "ARN of the SNS alarm notification topic"
  value       = aws_sns_topic.alarms.arn
}

output "ses_feedback_topic_arn" {
  description = "ARN of the SNS topic carrying SES bounce and complaint notifications. The app checks an inbound notification's publishing topic against this value, so it is set on the host by scripts/set-host-env.sh."
  value       = aws_sns_topic.ses_feedback.arn
}

output "lightsail_instance_name" {
  description = "Name of the Lightsail web instance. Used by operator scripts to look up the instance."
  value       = aws_lightsail_instance.web.name
}

output "jwt_signing_key_arn" {
  description = "ARN of the KMS asymmetric signing key used for session JWT signing. Read by scripts/test-smoke.sh."
  value       = aws_kms_key.jwt_signing.arn
}

output "ses_sender_identity" {
  description = "SES verified sender identity used as the From: header for outbound mail. Read by scripts/test-smoke.sh."
  value       = var.ses_sender_identity
}

output "ses_configuration_set_bulk" {
  description = "SES configuration set carrying the bulk sending reputation. Read by scripts/test-smoke.sh so the raw-MIME probe names a set that exists in the environment under test."
  value       = aws_ses_configuration_set.bulk.name
}

output "ses_feedback_queue_url" {
  description = "URL of the SQS queue carrying SES bounce and complaint notifications. The worker polls it; it is set on the host by scripts/set-host-env.sh, and is empty until the feed queues are enabled."
  value       = var.enable_feed_queues ? aws_sqs_queue.ses_feedback_feed[0].url : ""
}

output "alarm_queue_url" {
  description = "URL of the SQS queue carrying platform alarm notifications. The worker polls it; it is set on the host by scripts/set-host-env.sh, and is empty until the feed queues are enabled."
  value       = var.enable_feed_queues ? aws_sqs_queue.alarm_feed[0].url : ""
}
