# =============================================================================
# S3 Buckets
# - media:        processed photo objects and media assets
# - snapshots:    5-minute SQLite WAL snapshots (primary backup)
# - media_dr:     cross-region replication target for media (us-west-2)
# - routine_dr:   cross-region replication target for the routine/ snapshots
#                 (us-west-2), at parity with production
# - maintenance_page: static maintenance page bucket, in us-west-2
#
# PARITY DIVERGENCE, DELIBERATE. Production carries one more durable bucket, a
# snapshot DR target in the backup region with Object Lock enabled at creation,
# together with the hourly and daily replication rules that fill it. Staging
# has neither, because staging is reset-tolerant: before go-live its database
# is rebuilt from the pipeline, and after it staging holds a refreshable copy of
# production's, so there is no history here that production does not already
# keep, and a lock would only hold rehearsal data for 90 days.
# Production proves its locked copy itself: the replication check reads each
# newest hourly and daily copy's lock there, and the restore drill reads the
# copy back. The routine copy is at parity, because it is the path a regional
# loss restores from first and staging is where every change to it is
# rehearsed; media replication is at parity for the same reason. With the
# locked bucket go its replication-stopped alarm, the runtime role's read of it
# and its one write (the cutover's pre-flip artifact, proved on production by
# scripts/verify-preflip-write.sh), and the batch-replication grants that
# backfill it.
# Parity: production only: aws_s3_bucket.dr, aws_s3_bucket_object_lock_configuration.dr
# Parity: production only: aws_s3_bucket_versioning.dr, aws_s3_bucket_policy.dr
# Parity: production only: aws_s3_bucket_server_side_encryption_configuration.dr
# Parity: production only: aws_s3_bucket_public_access_block.dr
# Parity: production only: aws_s3_bucket_lifecycle_configuration.dr
# Parity: production only: rule replicate-hourly-tier-to-dr, rule replicate-daily-tier-to-dr
# Parity: production only: aws_cloudwatch_metric_alarm.snapshot_replication_stopped_us_west_2
# Parity: production only: Sid ReadDisasterRecoverySnapshots, Sid WritePreFlipRollbackSnapshot
# Parity: production only: Sid SnapshotsBatchReplicationInitiate
# Parity: production only: Sid SnapshotsBatchReplicationManifest
# Parity: production only: Sid SnapshotsBatchReplicationReport
# =============================================================================

# ── Helper: private bucket baseline ──────────────────────────────────────────
# Applied to every bucket, maintenance included. OAC reads through a bucket
# policy scoped to the distribution's ARN, which a public-access block does not
# interfere with, so serving a bucket through CloudFront is no reason to leave
# it unblocked.

resource "aws_s3_bucket" "media" {
  bucket = "${local.prefix}-media"
  lifecycle { prevent_destroy = true }
}

# Parity: differs: aws_s3_bucket.snapshots bucket: production's is named db-snapshots and staging's snapshots; renaming a bucket replaces it, so each keeps its name
resource "aws_s3_bucket" "snapshots" {
  bucket = "${local.prefix}-snapshots"
  lifecycle { prevent_destroy = true }
}

# The static maintenance page the distribution serves on an origin 5xx and
# during a planned window, as in production.
resource "aws_s3_bucket" "maintenance_page" {
  # In the recovery region, as in production, so both trees hold the same shape.
  provider = aws.us_west_2
  bucket   = "${local.prefix}-maintenance-page"
}

# One page file for both environments, kept in the production tree, so the
# page staging rehearses is byte for byte the one production serves.
# Parity: differs: aws_s3_object.maintenance_page_html content: one page file for both environments, kept in the production tree and read from there so the two cannot drift
resource "aws_s3_object" "maintenance_page_html" {
  provider      = aws.us_west_2
  bucket        = aws_s3_bucket.maintenance_page.id
  key           = "maintenance.html"
  content       = file("${path.module}/../production/maintenance-page/maintenance.html")
  content_type  = "text/html; charset=utf-8"
  cache_control = "public, max-age=60"
}

# ── Versioning ────────────────────────────────────────────────────────────────

resource "aws_s3_bucket_versioning" "media" {
  bucket = aws_s3_bucket.media.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_versioning" "snapshots" {
  bucket = aws_s3_bucket.snapshots.id
  versioning_configuration { status = "Enabled" }
}

# ── Encryption ────────────────────────────────────────────────────────────────

resource "aws_s3_bucket_server_side_encryption_configuration" "media" {
  bucket = aws_s3_bucket.media.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "snapshots" {
  bucket = aws_s3_bucket.snapshots.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# ── Block public access on all private buckets ────────────────────────────────

resource "aws_s3_bucket_public_access_block" "media" {
  bucket                  = aws_s3_bucket.media.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "snapshots" {
  bucket                  = aws_s3_bucket.snapshots.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "maintenance_page" {
  provider                = aws.us_west_2
  bucket                  = aws_s3_bucket.maintenance_page.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Declared rather than inherited from the S3 account default, matching
# production and the other buckets in this tree. The account default is not
# visible here and can be changed elsewhere.
resource "aws_s3_bucket_server_side_encryption_configuration" "maintenance_page" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.maintenance_page.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# ── Snapshot lifecycle — expire old versions after one day ──────────────────

# Parity: differs: aws_s3_bucket_lifecycle_configuration.snapshots rule: production keeps each tier for recovery and stages its copy to staging under staging-copy/; staging keeps days of rehearsal snapshots under the same rules, proved by scripts/apply-snapshot-retention.sh --verify
resource "aws_s3_bucket_lifecycle_configuration" "snapshots" {
  bucket = aws_s3_bucket.snapshots.id

  # The bucket is versioned, so each expiry rule below only writes a delete
  # marker and leaves the expired snapshot behind as a noncurrent version. Each
  # tier's noncurrent window is therefore how long an expired snapshot is really
  # kept, on top of the tier's own window. One day, because staging is rebuilt
  # from a seed and needs no recovery headroom beyond the tier windows. The
  # windows sit on the tier rules rather than one bucket-wide rule, as in
  # production, because S3 honours the shorter of two overlapping expirations.
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    # A snapshot is above the CLI's multipart threshold, and parts left by a
    # killed upload are not objects, so no expiration rule here reaches them.
    abort_incomplete_multipart_upload { days_after_initiation = 7 }
  }

  # The routine backup producer runs on this host too and writes a fresh
  # timestamped key each time. Every object is therefore a current version,
  # which a noncurrent window alone can never reach, so without these expiries
  # the stream accumulates forever.
  #
  # The producer promotes the first run of each hour and each day into hourly/
  # and daily/, so all three prefixes need a window here even though staging is
  # reset-tolerant: an unswept prefix grows without bound whatever the data is
  # worth. The windows are the smallest that staging's own scenarios need, far
  # shorter than production's. Staging's database can be rebuilt from a seed at
  # any time, so the history production keeps for a late-discovered corruption
  # buys nothing here. What staging uses: a restore drill restores the newest
  # snapshot, and the retention script's gate needs hourly/ and daily/ each to
  # hold more than one recent object. Three days of daily/ keeps at least two
  # after lifecycle rounds each age to the next midnight.
  rule {
    id     = "expire-routine-stream"
    status = "Enabled"
    filter { prefix = "routine/" }
    expiration { days = 1 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }

  rule {
    id     = "expire-hourly-tier"
    status = "Enabled"
    filter { prefix = "hourly/" }
    expiration { days = 2 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }

  rule {
    id     = "expire-daily-tier"
    status = "Enabled"
    filter { prefix = "daily/" }
    expiration { days = 3 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }

  # What a live restore discards: the database file it found too damaged to
  # back up, uploaded as it stood with its write-ahead log
  # (scripts/restore-db.sh --live-db-damaged), or the final backup of a
  # database replaced under a declared loss (--accept-loss-since). Each is the
  # last copy of the writes the restore set aside, so it is kept thirty days,
  # and no replication rule names the prefix: the restore search never reads it.
  rule {
    id     = "expire-quarantine"
    status = "Enabled"
    filter { prefix = "quarantine/" }
    expiration { days = 30 }
    noncurrent_version_expiration { noncurrent_days = 7 }
  }

  # The snapshot a migration takes of the database just before it runs,
  # copied here out of routine/, which keeps two days. It is the way back from
  # a migration whose damage is found late, so it is kept thirty days, and no
  # replication rule names the prefix. A restore from it re-applies the
  # erasures it records, as from any backup.
  rule {
    id     = "expire-pre-migration"
    status = "Enabled"
    filter { prefix = "pre-migration/" }
    expiration { days = 30 }
    noncurrent_version_expiration { noncurrent_days = 7 }
  }

  # A full copy of the database taken to rehearse the launch, put here because
  # staging has no locked bucket. It proves the restore and is then worth
  # nothing, so it is kept thirty days; production keeps the real one a year.
  rule {
    id     = "expire-launch-copy-rehearsal"
    status = "Enabled"
    filter { prefix = "pre-flip/" }
    expiration { days = 30 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }
}

# ── Routine DR bucket (cross-region copy of the five-minute stream) ──────────
# The same shape as production's: every routine/ snapshot is copied to the
# recovery region under Replication Time Control, into an unlocked bucket that
# keeps two days, so a regional loss costs no more than the backup window.
# Versioning is on because replication requires it on both ends.
# Parity: differs: aws_s3_bucket.routine_dr bucket: follows the snapshot bucket's name, db-snapshots in production; renaming a bucket replaces it
resource "aws_s3_bucket" "routine_dr" {
  provider = aws.us_west_2
  bucket   = "${local.prefix}-snapshots-routine-dr"
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_versioning" "routine_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.routine_dr.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "routine_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.routine_dr.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "routine_dr" {
  provider                = aws.us_west_2
  bucket                  = aws_s3_bucket.routine_dr.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Two days for a copy and two for a superseded version, as in production. The
# bucket is versioned, so the expiry only writes a delete marker and the
# noncurrent rule is what removes the bytes.
resource "aws_s3_bucket_lifecycle_configuration" "routine_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.routine_dr.id
  rule {
    id     = "expire-routine-dr-stream"
    status = "Enabled"
    filter { prefix = "routine/" }
    expiration { days = 2 }
    noncurrent_version_expiration { noncurrent_days = 2 }
  }
}

# ── Cross-region replication: snapshots → routine_dr ─────────────────────────
# The routine/ stream only; staging has no locked bucket for hourly/ and daily/,
# for the reason at the top of this file. Under Replication Time Control, which
# S3 states replicates 99.9 percent of objects within 15 minutes, and which S3
# refuses on a rule whose metrics are off, so the metrics here are always on and
# only the alarms wait for the alarm flag. STANDARD on the destination: the
# copies live two days and every infrequent-access class bills a 30-day minimum.
# Parity: differs: aws_s3_bucket_replication_configuration.snapshots depends_on: production alone keeps the locked hourly and daily history; proved on production by scripts/verify-replication.sh
resource "aws_s3_bucket_replication_configuration" "snapshots" {
  depends_on = [
    aws_s3_bucket_versioning.snapshots,
    aws_s3_bucket_versioning.routine_dr,
  ]

  role   = aws_iam_role.s3_replication.arn
  bucket = aws_s3_bucket.snapshots.id

  rule {
    id       = "replicate-routine-stream-to-routine-dr"
    status   = "Enabled"
    priority = 30
    filter { prefix = "routine/" }
    delete_marker_replication { status = "Enabled" }

    destination {
      bucket        = aws_s3_bucket.routine_dr.arn
      storage_class = "STANDARD"

      replication_time {
        status = "Enabled"
        time { minutes = 15 }
      }

      metrics {
        status = "Enabled"
        event_threshold { minutes = 15 }
      }
    }
  }
}

# =============================================================================
# Media DR bucket (us-west-2) — cross-region replication target for the
# primary media bucket. Object Lock intentionally not applied: photo deletion
# must propagate to the DR side to honor member-account-erasure (DD §1.5
# "When member deletes account: member's photos automatically hard-deleted").
# Operator-recovery headroom comes from versioning + 30-day noncurrent
# expiration on both source and destination.
# =============================================================================

resource "aws_s3_bucket" "media_dr" {
  provider = aws.us_west_2
  bucket   = "${local.prefix}-media-dr"
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_versioning" "media_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.media_dr.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "media_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.media_dr.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "media_dr" {
  provider                = aws.us_west_2
  bucket                  = aws_s3_bucket.media_dr.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ── Media lifecycle ──────────────────────────────────────────────────────────
# Two rules:
#   - expire-old-media-versions: noncurrent versions cleaned after 30 days.
#     Versioning keeps a deleted media object recoverable by an operator;
#     the 30-day expiry bounds that recovery headroom, so deleted bytes
#     (a replaced avatar, a removed upload, an erasure) do not accumulate
#     forever.
#   - expire-pending-uploads: objects under the configured pending/ prefix are
#     hidden after a day and their bytes removed a day later, about two days
#     after upload. An upload is never worth undoing, so it does not wait out
#     the 30 days above; S3 honours the shorter of the two windows. Defense in
#     depth for the async curator video upload flow (DD §6.8): the worker
#     deletes pending sources on finalize-success, but if the browser PUT lands
#     and the admin never POSTs /finalize, lifecycle still reclaims the bytes.

resource "aws_s3_bucket_lifecycle_configuration" "media" {
  bucket = aws_s3_bucket.media.id

  rule {
    id     = "expire-old-media-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }

  rule {
    id     = "expire-pending-uploads"
    status = "Enabled"
    filter {
      prefix = "pending/"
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
}

# ── CORS for direct browser PUT (DD §6.8 async curator video upload) ─────────
# The admin browser, loaded from the CloudFront URL, PUTs source video and
# poster bytes directly to this bucket via presigned URLs (bypasses nginx and
# CloudFront for the bytes). Without CORS the browser blocks the cross-origin
# PUT preflight. AllowedHeaders=* covers Content-Type (signed) plus the
# AWS-SDK-emitted x-amz-* headers. Empty when CloudFront is not yet enabled
# since there is no public origin to cross from.
#
# One origin, and it diverges from production deliberately: staging serves on its
# default CloudFront name permanently and attaches no custom domain, so that name
# is the only address an admin page is ever loaded from here. Production's list
# gains the canonical host and the preview subdomain as their flags turn on.

# Parity: differs: aws_s3_bucket_cors_configuration.media cors_rule: staging serves on its cloudfront.net name with no custom domain or certificate; production's is proved on production through preview.<domain> by scripts/verify-preview.sh before the apex and www records switch
resource "aws_s3_bucket_cors_configuration" "media" {
  count  = var.enable_cloudfront ? 1 : 0
  bucket = aws_s3_bucket.media.id

  cors_rule {
    allowed_methods = ["PUT"]
    allowed_origins = ["https://${aws_cloudfront_distribution.main[0].domain_name}"]
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
    max_age_seconds = 3000
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "media_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.media_dr.id

  rule {
    id     = "expire-old-media-dr-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }

  # The served bucket's expire-pending-uploads rule removes abandoned uploads
  # with lifecycle delete markers, which S3 does not replicate, so this copy
  # expires pending/ on the same schedule or it would keep them forever.
  rule {
    id     = "expire-pending-uploads-dr"
    status = "Enabled"
    filter {
      prefix = "pending/"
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
}

# ── Cross-region replication: media → media_dr ───────────────────────────────
# Continuous, typically within minutes; Replication Time Control is off, so no
# replication time is promised. ONEZONE_IA destination storage class for cost
# savings on DR. Delete markers are replicated so account-erasure deletions
# propagate.

resource "aws_s3_bucket_replication_configuration" "media" {
  # Replication requires versioning enabled on BOTH source and destination.
  # Without listing the destination, terraform schedules them in parallel and
  # S3 rejects the PutBucketReplication call before destination versioning
  # state propagates.
  depends_on = [
    aws_s3_bucket_versioning.media,
    aws_s3_bucket_versioning.media_dr,
  ]

  role   = aws_iam_role.s3_replication.arn
  bucket = aws_s3_bucket.media.id

  rule {
    id     = "replicate-all-to-media-dr"
    status = "Enabled"
    filter {}
    delete_marker_replication { status = "Enabled" }

    destination {
      bucket        = aws_s3_bucket.media_dr.arn
      storage_class = "ONEZONE_IA"

      # S3 publishes the replication metrics the alarms read only when the rule
      # asks for them, so the metrics and the alarms share one flag: arming the
      # alarms without the metrics would watch a stream that does not exist.
      dynamic "metrics" {
        for_each = var.enable_replication_alarm ? [1] : []
        content {
          status = "Enabled"
        }
      }
    }
  }
}

# ── CloudFront OAC read access on media bucket ───────────────────────────────
# Grants the CloudFront distribution s3:GetObject. Restricted to this distribution
# via aws:SourceArn so the bucket cannot be read through any other CloudFront
# distribution. Web role (app_runtime) has Put/Delete/Head only -- CloudFront-OAC
# is the sole read path.

# Ungated document, gated statement, matching production: the deny must not
# disappear on a tree with the distribution turned off.
data "aws_iam_policy_document" "media_cloudfront_oac" {
  statement {
    sid    = "DenyPlaintextAccess"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.media.arn,
      "${aws_s3_bucket.media.arn}/*",
    ]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  dynamic "statement" {
    for_each = var.enable_cloudfront ? [1] : []
    content {
      sid       = "AllowCloudFrontServicePrincipalRead"
      effect    = "Allow"
      actions   = ["s3:GetObject"]
      resources = ["${aws_s3_bucket.media.arn}/*"]

      principals {
        type        = "Service"
        identifiers = ["cloudfront.amazonaws.com"]
      }

      condition {
        test     = "StringEquals"
        variable = "AWS:SourceArn"
        values   = [aws_cloudfront_distribution.main[0].arn]
      }
    }
  }

  # A stored media version leaves only by lifecycle expiry. The application
  # deletes objects, never versions, so an erasure leaves a delete marker that
  # replicates and the old version expires on its own. Nobody deletes a version
  # through the data path but the operator user; the runtime role, the
  # replication role and every other principal are refused, so no credential on
  # the host can erase the media history.
  statement {
    sid    = "DenyMediaVersionDeletion"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions   = ["s3:DeleteObjectVersion"]
    resources = ["${aws_s3_bucket.media.arn}/*"]
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = ["arn:aws:iam::${var.aws_account_id}:user/footbag-operator"]
    }
  }
}

resource "aws_s3_bucket_policy" "media" {
  bucket = aws_s3_bucket.media.id
  policy = data.aws_iam_policy_document.media_cloudfront_oac.json
}

# Deny-only policies for the four staging buckets that grant nothing. Parity
# with production, and the same reasoning: adding a deny where no allow exists
# cannot subtract anything, and the estate should not have a bucket that accepts
# plaintext just because nothing else needed a policy on it.
data "aws_iam_policy_document" "snapshots" {
  statement {
    sid    = "DenyPlaintextAccess"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.snapshots.arn,
      "${aws_s3_bucket.snapshots.arn}/*",
    ]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # A stored backup version leaves only by lifecycle expiry. Nobody deletes one
  # through the data path but the operator user, whose own use is
  # restore-bucket.sh removing a mistaken delete marker, which S3 counts as a
  # version delete; the runtime role, the replication role and every other
  # principal are refused, so no credential on the host can erase the history.
  statement {
    sid    = "DenyBackupVersionDeletion"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions   = ["s3:DeleteObjectVersion"]
    resources = ["${aws_s3_bucket.snapshots.arn}/*"]
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = ["arn:aws:iam::${var.aws_account_id}:user/footbag-operator"]
    }
  }
}

resource "aws_s3_bucket_policy" "snapshots" {
  bucket = aws_s3_bucket.snapshots.id
  policy = data.aws_iam_policy_document.snapshots.json
}

# CloudFront OAC read access on the maintenance bucket. Grants this
# environment's distribution s3:GetObject scoped via aws:SourceArn so the bucket
# cannot be read through any other CloudFront distribution.

# Ungated document, gated statement: the deny must not disappear when the
# distribution is off.
data "aws_iam_policy_document" "maintenance_page_cloudfront_oac" {
  statement {
    sid    = "DenyPlaintextAccess"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.maintenance_page.arn,
      "${aws_s3_bucket.maintenance_page.arn}/*",
    ]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  dynamic "statement" {
    for_each = var.enable_cloudfront ? [1] : []
    content {
      sid       = "AllowCloudFrontServicePrincipalRead"
      effect    = "Allow"
      actions   = ["s3:GetObject"]
      resources = ["${aws_s3_bucket.maintenance_page.arn}/*"]

      principals {
        type        = "Service"
        identifiers = ["cloudfront.amazonaws.com"]
      }

      condition {
        test     = "StringEquals"
        variable = "AWS:SourceArn"
        values   = [aws_cloudfront_distribution.main[0].arn]
      }
    }
  }
}

resource "aws_s3_bucket_policy" "maintenance_page" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.maintenance_page.id
  policy   = data.aws_iam_policy_document.maintenance_page_cloudfront_oac.json
}

data "aws_iam_policy_document" "media_dr" {
  statement {
    sid    = "DenyPlaintextAccess"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.media_dr.arn,
      "${aws_s3_bucket.media_dr.arn}/*",
    ]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # A superseded photo version is the recovery headroom, and it leaves only by
  # lifecycle expiry. Erasure still reaches this copy, because a member's delete
  # replicates here as a delete marker and the version beneath it expires with
  # the noncurrent window. Only the operator user deletes a version by hand, as
  # restore-bucket.sh does when it clears its own drill object.
  statement {
    sid    = "DenyBackupVersionDeletion"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions   = ["s3:DeleteObjectVersion"]
    resources = ["${aws_s3_bucket.media_dr.arn}/*"]
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = ["arn:aws:iam::${var.aws_account_id}:user/footbag-operator"]
    }
  }
}

resource "aws_s3_bucket_policy" "media_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.media_dr.id
  policy   = data.aws_iam_policy_document.media_dr.json
}

data "aws_iam_policy_document" "routine_dr" {
  statement {
    sid    = "DenyPlaintextAccess"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.routine_dr.arn,
      "${aws_s3_bucket.routine_dr.arn}/*",
    ]
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # As on the primary: only lifecycle expiry removes a stored version, and
  # only the operator user removes a delete marker by hand.
  statement {
    sid    = "DenyBackupVersionDeletion"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions   = ["s3:DeleteObjectVersion"]
    resources = ["${aws_s3_bucket.routine_dr.arn}/*"]
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = ["arn:aws:iam::${var.aws_account_id}:user/footbag-operator"]
    }
  }
}

resource "aws_s3_bucket_policy" "routine_dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.routine_dr.id
  policy   = data.aws_iam_policy_document.routine_dr.json
}
