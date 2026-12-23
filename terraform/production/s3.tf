# =============================================================================
# S3 Buckets
#   - media:       user-facing media (future use)
#   - snapshots:   SQLite DB snapshots (primary)
#   - dr:          cross-region DR copy of the hourly and daily snapshots
#   - routine_dr:  cross-region DR copy of the five-minute routine snapshots
#   - maintenance_page: static maintenance page served by CloudFront on 5xx, in us-west-2
# =============================================================================

# ── Media ─────────────────────────────────────────────────────────────────────
# Production media bucket. Mirrors the staging shape: versioning enabled,
# AES256 SSE, OAC-only read via aws_s3_bucket_policy.media, noncurrent-
# version + pending-upload lifecycle rules, CORS for browser-direct PUT,
# and cross-region replication to media_dr in us-west-2.

resource "aws_s3_bucket" "media" {
  bucket = "${local.prefix}-media"
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_versioning" "media" {
  bucket = aws_s3_bucket.media.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "media" {
  bucket = aws_s3_bucket.media.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "media" {
  bucket                  = aws_s3_bucket.media.id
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
#   - expire-pending-uploads: objects under the pending/ prefix are hidden
#     after a day and their bytes removed a day later, about two days after
#     upload. An upload is never worth undoing, so it does not wait out the 30
#     days above; S3 honours the shorter of the two windows. Defense in depth
#     for the async curator video upload flow (DD §6.8): the worker deletes
#     pending sources on finalize-success, but if the browser PUT lands and the
#     admin never POSTs /finalize, lifecycle still reclaims the bytes.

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

# ── CloudFront OAC read access on the media bucket ───────────────────────────
# Grants the production CloudFront distribution s3:GetObject scoped via
# aws:SourceArn so the bucket cannot be read through any other CloudFront
# distribution. The web role (app_runtime, declared in iam.tf) holds
# Put/Delete/Head only; CloudFront-OAC is the sole read path for clients.

# The document and its policy are ungated even though the OAC statement inside
# is not. Gating them on CloudFront would make the deny-plaintext statement
# below vanish on any tree with the distribution turned off — the first-apply bootstrap state, exactly when a
# bucket is newest and least watched. The gate belongs on the one statement that
# needs it.
data "aws_iam_policy_document" "media_cloudfront_oac" {
  # Refusing plaintext costs nothing here: CloudFront reaches an OAC origin over
  # HTTPS whenever signing_behavior is "always", which every origin access
  # control in this tree sets, and the runtime role uses the SDK. That makes the
  # signing behaviour load-bearing rather than merely conventional: downgrading
  # any OAC to "never" would move the edge onto the viewer protocol and start
  # taking 403s from here.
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

# ── Media DR (cross-region replication target, us-west-2) ────────────────────
# Object Lock intentionally NOT applied: photo deletion must propagate to the
# DR side to honor member-account-erasure (DD §1.5 "When member deletes
# account: member's photos automatically hard-deleted"). Operator-recovery
# headroom comes from versioning + 30-day noncurrent expiration on both
# source and destination. Backup region: us-west-2.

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

# Deny-only policy. Nothing else grants on this bucket: replication writes
# through the replication role's own IAM, which is an S3-internal TLS path, and
# no client reads it directly. Adding a deny where no allow exists cannot
# subtract anything.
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

# Cross-region replication: media → media_dr. Continuous, typically within
# minutes; Replication Time Control is off, so no replication time is promised.
# Delete markers replicated so account-erasure deletions propagate.
# The s3_replication role's policy (iam.tf) covers BOTH snapshots and media
# replication; see the role declaration for the combined resource list.

resource "aws_s3_bucket_replication_configuration" "media" {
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

      # Same flag as the snapshot rule: the metrics the alarms read exist only
      # while the rule publishes them.
      dynamic "metrics" {
        for_each = var.enable_replication_alarm ? [1] : []
        content {
          status = "Enabled"
        }
      }
    }
  }
}

# ── CORS for direct browser PUT (DD §6.8) ────────────────────────────────────
# Admin browser loaded from the CloudFront URL PUTs source video and poster
# bytes directly to this bucket via presigned URLs. AllowedHeaders=* covers
# Content-Type (signed) plus AWS-SDK-emitted x-amz-* headers. Gated on
# enable_cloudfront exactly like staging: before the distribution exists
# there is no public origin to cross from.
#
# The list is every address the admin page is actually served from, because a
# browser sends the origin it loaded the page from and S3 compares it literally.
# The distribution's own generated name is first and is always allowed: it is how
# the platform is reached until the custom domain is enabled, and it stays
# reachable afterwards. The preview subdomain follows it while that name exists.
# The canonical host joins them once the custom domain is on -- www, not the bare
# apex, because the apex only redirects and no page is ever served under it, so
# no browser ever presents it as an origin.

resource "aws_s3_bucket_cors_configuration" "media" {
  count  = var.enable_cloudfront ? 1 : 0
  bucket = aws_s3_bucket.media.id

  cors_rule {
    allowed_methods = ["PUT"]
    allowed_origins = concat(
      ["https://${aws_cloudfront_distribution.main[0].domain_name}"],
      var.enable_platform_custom_domain ? ["https://www.${var.domain_name}"] : [],
      var.enable_platform_custom_domain && var.enable_preview_record ? ["https://preview.${var.domain_name}"] : [],
    )
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
    max_age_seconds = 3000
  }
}

# ── Snapshots (primary) ───────────────────────────────────────────────────────

locals {
  # Key prefix in the snapshot bucket where a Batch Replication job over the
  # snapshots writes its generated manifest and completion report. No rule
  # replicates or expires it, so reports stay until someone removes them and
  # never age into the delete markers the replication check judges; one job
  # follows a failed replication, which is rare, and a report is a few rows.
  snapshots_batch_replication_prefix = "batch-replication"
}

resource "aws_s3_bucket" "snapshots" {
  bucket = "${local.prefix}-db-snapshots"
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_versioning" "snapshots" {
  bucket = aws_s3_bucket.snapshots.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "snapshots" {
  bucket = aws_s3_bucket.snapshots.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "snapshots" {
  bucket                  = aws_s3_bucket.snapshots.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Deny-only policy on the bucket holding the member database. The host writes
# and reads it through the runtime role over the SDK, and replication reads it
# through the replication role; both are TLS. This refuses anything that is not.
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

resource "aws_s3_bucket_lifecycle_configuration" "snapshots" {
  bucket = aws_s3_bucket.snapshots.id
  # The bucket is versioned, as replication requires, so each expiry rule below
  # only writes a delete marker and leaves the expired snapshot behind as a
  # noncurrent version, and a delete by hand or by a mistaken script does the
  # same. Each tier's noncurrent window is therefore both how long an expired
  # snapshot is really kept and how long a deleted one can still be undone.
  #
  # The windows differ by tier on purpose. routine/ and hourly/ keep a week:
  # their points are also held for 90 days under Object Lock in the
  # recovery-region bucket (hourly/) or are superseded within minutes (routine/),
  # so a week is enough to notice a mistake. daily/ keeps 90 days: past the
  # recovery bucket's 90-day lock, the primary's daily/ is the only copy of
  # that history, so this window is its only undo, and 90 days matches the lock
  # without keeping personal data past the retention the deletion policy relies
  # on. The windows sit on the tier rules rather than one bucket-wide rule,
  # because S3 honours the shorter of two overlapping expirations and a
  # bucket-wide week would silently override daily/'s 90 days. The staging
  # copy, quarantine and pre-migration prefixes have their own short rules
  # below; a key outside these six prefixes has no noncurrent rule and is kept
  # until someone decides.
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    # A snapshot is above the CLI's multipart threshold, so an upload killed
    # partway leaves billable parts that no expiration rule above reaches: parts
    # are not objects. The media and trail buckets already abort theirs; this one
    # was the omission.
    abort_incomplete_multipart_upload { days_after_initiation = 7 }
  }
  # Three retention generations, written by the backup producer. Every run lands in
  # routine/; the first run of each hour is also copied to hourly/ and the first
  # of each day to daily/, so the history thins as it ages instead of holding
  # every full copy at full grain and then stopping dead.
  #
  # Measured inputs: a snapshot is ~13.7 MB and the timer yields ~288 a day, so
  # an undifferentiated 30-day routine window is ~8,640 objects and ~118 GB, and
  # nothing at all survives day 31. These windows hold ~1,700 objects and ~23 GB
  # while adding a year of daily restore points that did not exist before. The
  # figure holds only because each tier's noncurrent window removes its expired
  # snapshots soon after the tier lets them go: a week for routine/ and hourly/,
  # 90 days for daily/'s one point a day (about 1 GB). A long window on routine/
  # would keep every one of its five-minute points for that whole window.
  #
  # What this costs in recovery terms: a corruption found within two days still
  # restores to within five minutes of it, one found inside a month to within an
  # hour, and one found inside a year to within a day. Only the fine grain ages
  # out, never the most recent snapshot, so the recovery point objective for an
  # ordinary failure is unchanged.
  #
  # The pre-cutover snapshot lands in the DR bucket under pre-flip/, never under
  # any of these prefixes, so none of these rules can age it out.
  rule {
    id     = "expire-routine-stream"
    status = "Enabled"
    filter { prefix = "routine/" }
    expiration { days = 2 }
    noncurrent_version_expiration { noncurrent_days = 7 }
  }

  rule {
    id     = "expire-hourly-tier"
    status = "Enabled"
    filter { prefix = "hourly/" }
    expiration { days = 30 }
    noncurrent_version_expiration { noncurrent_days = 7 }
  }

  # Just over a year, so a restore point exists for the same month last year
  # when an annual reconciliation turns something up.
  rule {
    id     = "expire-daily-tier"
    status = "Enabled"
    filter { prefix = "daily/" }
    expiration { days = 400 }
    noncurrent_version_expiration { noncurrent_days = 90 }
  }

  # A copy of production for staging (scripts/copy-production-db.sh
  # --to-staging): credentials and payment identifiers removed, member personal
  # data kept. It exists only to carry one copy to staging inside AWS, where
  # restore-db.sh --production-copy installs it, so it is kept two days and an
  # expired or replaced one a day more. No replication rule names the prefix,
  # so no copy reaches the recovery region, and a copy is replaced, never kept
  # as history: every rehearsal takes a fresh one.
  rule {
    id     = "expire-staging-copy"
    status = "Enabled"
    filter { prefix = "staging-copy/" }
    expiration { days = 2 }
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
}

# ── DR bucket (cross-region snapshots backup) ────────────────────────────────
# Lives in us-west-2 (backup region). Object Lock is enabled at creation, so
# no object ever lands unprotected: the pre-flip cutover snapshot and the
# replicated hourly and daily backups become undeletable for the default
# retention window, which covers the 48h rollback window plus disaster-recovery
# restore headroom. The 90-day window keeps snapshots recoverable well past the
# rollback window. GOVERNANCE mode (not COMPLIANCE) so an administrator, the only
# identity holding s3:BypassGovernanceRetention, can still recover from a mistaken upload and can
# honor a lawful erasure request; COMPLIANCE would make both impossible for the
# full window. If this bucket already exists without
# Object Lock, it must be recreated (import will not add the flag).

resource "aws_s3_bucket" "dr" {
  provider            = aws.us_west_2
  bucket              = "${local.prefix}-db-snapshots-dr"
  object_lock_enabled = true
  # Object Lock makes the snapshot objects undeletable for the retention window;
  # prevent_destroy is the orthogonal guard against a terraform run removing the
  # bucket resource itself. Both apply, matching the other durable buckets.
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_object_lock_configuration" "dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.dr.id
  rule {
    default_retention {
      mode = "GOVERNANCE"
      days = 90
    }
  }
}

resource "aws_s3_bucket_versioning" "dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.dr.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.dr.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "dr" {
  provider                = aws.us_west_2
  bucket                  = aws_s3_bucket.dr.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Deny-only policy. Object Lock protects these copies from deletion; this
# protects them in transit. The two are independent and a bucket policy does not
# interact with the lock.
data "aws_iam_policy_document" "dr" {
  statement {
    sid    = "DenyPlaintextAccess"
    effect = "Deny"
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.dr.arn,
      "${aws_s3_bucket.dr.arn}/*",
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
    resources = ["${aws_s3_bucket.dr.arn}/*"]
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = ["arn:aws:iam::${var.aws_account_id}:user/footbag-operator"]
    }
  }
}

resource "aws_s3_bucket_policy" "dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.dr.id
  policy   = data.aws_iam_policy_document.dr.json
}

# Replication carries the promoted hourly and daily generations here, not the routine
# stream, which goes to the unlocked routine_dr bucket below, so this bucket holds roughly one point an hour rather than one every
# five minutes. Without expiry rules those still accumulate with no end, and the
# routine rule below remains because copies replicated under the earlier
# every-object scope have to age out; nothing new arrives under that prefix.
#
# 90 days, matching the Object Lock window above, so a copy expires at the
# moment it first becomes deletable. A shorter window would not delete anything
# sooner, because the lock refuses until it lapses; it would only put the rule
# and the lock into disagreement.
#
# Each prefix has its own rule, never the whole bucket: the full copy taken at
# launch, under pre-flip/, is kept a year, and S3 honours the shorter of two
# overlapping windows.
resource "aws_s3_bucket_lifecycle_configuration" "dr" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.dr.id

  # Expiry in a versioned bucket only hides a copy behind a delete marker, and
  # the noncurrent clock starts then, not when the copy was written. One day is
  # the shortest window, so the bytes go as the lock lapses instead of a second
  # 90 days later. A copy hidden early stays until its lock ends, because
  # lifecycle never removes a locked version.
  rule {
    id     = "expire-dr-routine-stream"
    status = "Enabled"
    filter { prefix = "routine/" }
    expiration { days = 90 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }

  # The hourly generation is the off-region recovery granularity. 90 days rather than the
  # primary's 30, because Object Lock refuses a delete before the lock lapses
  # and a shorter window would only put the rule and the lock into disagreement.
  rule {
    id     = "expire-dr-hourly-tier"
    status = "Enabled"
    filter { prefix = "hourly/" }
    expiration { days = 90 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }

  # 90 days, matching the Object Lock, not the primary's 400-day daily window.
  # The design fixes one cross-region retention for this bucket and requires the
  # lifecycle rules to match the lock, so a copy stays immutable for as long as
  # it is kept. Matching the primary instead would leave a daily copy sitting
  # for 310 days after its lock lapsed, protected by access control alone in the
  # account whose credentials the lock exists to defend against. The long daily
  # history stays in the primary region; the off-region copy is a disaster hedge
  # for continuity, not an archive.
  rule {
    id     = "expire-dr-daily-tier"
    status = "Enabled"
    filter { prefix = "daily/" }
    expiration { days = 90 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }

  # The full copy of the database taken at launch, and its manifest. It is the
  # way back from a failed launch and the record of what was loaded, so it is
  # kept a year; it holds every member's data, so it is not kept for good. It is
  # uploaded minutes after it is taken, so its age counts from the launch.
  rule {
    id     = "expire-dr-launch-copy"
    status = "Enabled"
    filter { prefix = "pre-flip/" }
    expiration { days = 365 }
    noncurrent_version_expiration { noncurrent_days = 1 }
  }

  # The host uploads the launch copy in parts, and parts left by a killed upload
  # are not objects, so no expiry above reaches them.
  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload { days_after_initiation = 7 }
  }
}

# ── Routine DR bucket (cross-region copy of the five-minute stream) ──────────
# Losing the whole primary region costs no more than the five-minute backup
# window, the same as every other failure, so every routine/ snapshot is copied
# to the recovery region as it is written. It lands here rather than in the
# locked DR bucket above, because Object Lock would hold each five-minute copy
# for 90 days: about 355 GB of near-identical snapshots that nothing could thin.
# This bucket is unlocked and keeps two days, matching the primary's routine/
# window, so the copy is the same short stream the primary keeps and no more.
# Older recovery points come from the locked bucket's hourly and daily copies.
#
# Versioning is on because replication requires it on both ends.
resource "aws_s3_bucket" "routine_dr" {
  provider = aws.us_west_2
  bucket   = "${local.prefix}-db-snapshots-routine-dr"
  # The newest off-region database copy lives here and nowhere else, so a
  # terraform run must not be able to remove the bucket.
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

# Deny-only policy, as on the locked DR bucket: replication writes through the
# replication role's own IAM and the host reads through its runtime role, both
# over TLS, and this refuses anything that is not.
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

# Two days for a copy and two for a superseded version. The bucket is versioned,
# so the expiry only writes a delete marker; the noncurrent rule is what removes
# the bytes, and without it the bucket would grow by every snapshot it ever held.
# Nothing here needs a longer undo window: the primary keeps each routine/
# version for a week, and the locked bucket holds the hourly points for 90 days.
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

# ── Snapshots cross-region replication ───────────────────────────────────────
# Replicates every retention generation (including delete markers) from
# snapshots (us-east-1) to the recovery region using the s3_replication IAM role
# declared in iam.tf: hourly/ and daily/ to the locked dr bucket, routine/ to the
# unlocked routine_dr bucket.
#
# Storage classes. The hourly and daily copies are kept for 90 days and read
# only in a recovery, which is the infrequent-access case, and STANDARD_IA keeps
# them in several Availability Zones: a single-zone class would leave the
# recovery copy exposed to the loss of one zone. The routine copies live two
# days, and every infrequent-access class bills a 30-day minimum, so STANDARD,
# which has no minimum duration, is the cheaper class as well as a multi-zone one.
#
# Three rules because a replication filter takes a single prefix. The priorities
# are distinct as S3 requires; the prefixes cannot overlap, so their order
# carries no meaning.

resource "aws_s3_bucket_replication_configuration" "snapshots" {
  depends_on = [
    aws_s3_bucket_versioning.snapshots,
    aws_s3_bucket_versioning.dr,
    aws_s3_bucket_versioning.routine_dr,
  ]

  role   = aws_iam_role.s3_replication.arn
  bucket = aws_s3_bucket.snapshots.id

  rule {
    id       = "replicate-hourly-tier-to-dr"
    status   = "Enabled"
    priority = 10
    filter { prefix = "hourly/" }
    delete_marker_replication { status = "Enabled" }

    destination {
      bucket        = aws_s3_bucket.dr.arn
      storage_class = "STANDARD_IA"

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

  rule {
    id       = "replicate-daily-tier-to-dr"
    status   = "Enabled"
    priority = 20
    filter { prefix = "daily/" }
    delete_marker_replication { status = "Enabled" }

    destination {
      bucket        = aws_s3_bucket.dr.arn
      storage_class = "STANDARD_IA"

      dynamic "metrics" {
        for_each = var.enable_replication_alarm ? [1] : []
        content {
          status = "Enabled"
        }
      }
    }
  }

  # The five-minute stream, under Replication Time Control, which S3 states
  # replicates 99.9 percent of objects within 15 minutes and publishes the
  # metrics the latency alarm reads. S3 refuses Replication Time Control on a
  # rule whose metrics are off, so this rule's metrics are always on rather than
  # following the alarm flag; only the alarms wait for that flag.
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

# ── Maintenance page ──────────────────────────────────────────────────────────
#
# The bucket and everything in it live in the recovery region, not the primary
# one. The page is the fallback for a failed origin, so it is provisioned
# outside the primary region's failure domain ahead of time: when the primary
# region is impaired, CloudFront, which is global, still reads the page from
# here, and nothing has to change during the outage. A copy in the primary
# region would fail along with the origin it stands in for.

resource "aws_s3_bucket" "maintenance_page" {
  provider = aws.us_west_2
  bucket   = "${local.prefix}-maintenance-page"
}

# The page itself, placed by Terraform rather than by an operator upload. It has
# to be here for the same reason the archive gate pages are: it is the thing the
# stack falls back to, so it cannot be a step somebody runs later. CloudFront's
# rule when a custom error page is missing is to return the status it got from
# the bucket holding that page, and an OAC-read bucket with no ListBucket answers
# 403 for a key that is not there. So an unplaced page does not degrade to a bare
# CloudFront error, it turns every origin 5xx into a 403 carrying S3's XML, which
# is worse than no fallback at all and invisible until an outage.
#
# Ungated, unlike the archive gate pages: the bucket is ungated too, and the page
# should already be in the bucket on the pass that first enables CloudFront
# rather than arriving one apply later.
#
# Cache-Control is short deliberately. The page is edited rarely, but when it is
# edited it is usually because it said something wrong, and a long browser cache
# would keep serving the wrong words after the fix applied.
#
# The address differs from the bucket's because the object lives in the
# recovery region, and Terraform cannot move a resource from one provider
# configuration to another: an address that changed provider would be read and
# deleted through the wrong region's client. A distinct address leaves any
# object recorded under the old one to be deleted through the provider its
# state names.
resource "aws_s3_object" "maintenance_page_html" {
  provider      = aws.us_west_2
  bucket        = aws_s3_bucket.maintenance_page.id
  key           = "maintenance.html"
  content       = file("${path.module}/maintenance-page/maintenance.html")
  content_type  = "text/html; charset=utf-8"
  cache_control = "public, max-age=60"
}

# Declared rather than inherited. Objects here land encrypted either way, from
# the S3 account-level default, but the encryption-at-rest decision says
# Terraform sets this on each application-data bucket, and a baseline that
# twelve buckets assert and this one inherits is a baseline with a hole in it:
# the account default is not visible in this tree and can be changed elsewhere.
resource "aws_s3_bucket_server_side_encryption_configuration" "maintenance_page" {
  provider = aws.us_west_2
  bucket   = aws_s3_bucket.maintenance_page.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "maintenance_page" {
  provider                = aws.us_west_2
  bucket                  = aws_s3_bucket.maintenance_page.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# CloudFront OAC read access on the maintenance bucket. Grants the production
# distribution s3:GetObject scoped via aws:SourceArn so the bucket cannot be
# read through any other CloudFront distribution.

# Ungated document, gated statement, for the same reason as the media bucket
# above: the deny must not disappear when the distribution is off.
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
