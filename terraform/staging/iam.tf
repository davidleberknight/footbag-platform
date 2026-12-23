# =============================================================================
# IAM — Runtime role for the application
#
# Lightsail does not support EC2 instance profiles natively. The runtime AWS
# principal is a source-profile IAM user plus an AssumeRole chain into
# `app-runtime`: the source-profile access keys live on the host at
# /root/.aws/credentials (root-owned, 0640 inside a 0750 directory owned by
# the credential group, so the unprivileged web and worker containers joined
# to that group can resolve the profile) and the app runs under
# AWS_PROFILE=footbag-staging-runtime, which resolves via sts:AssumeRole.
# =============================================================================

# Parity: differs: aws_iam_role.app_runtime assume_role_policy: dev-and-testers reach staging only, so only staging's runtime role trusts their role and only its port 2222 admits them
resource "aws_iam_role" "app_runtime" {
  name = "${local.prefix}-app-runtime"

  # Trusts:
  #   - footbag-staging-source-profile (host runtime path; long-lived keys
  #     live on the staging Lightsail host at /root/.aws/credentials)
  #   - the footbag-operator IAM user (directly authenticated; also the
  #     operator-workstation chained-AssumeRole path used by
  #     tests/smoke/staging-readiness.test.ts via
  #     AWS_PROFILE=footbag-staging-runtime)
  #   - the shared job role a named dev-and-tester assumes, once the identity
  #     tree has been applied
  #
  # All three entries stay. The footbag-operator IAM user's ARN is what lets a
  # directly authenticated principal reach this role when the job role is the
  # thing that cannot be assumed, and AWS resolves a literal-ARN trust to that
  # user's internal unique id, so removing it is not undone by recreating the
  # user: a recreated user is a different principal and this breaks with no plan
  # diff to warn anyone.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "TrustHostAndOperator"
      Effect = "Allow"
      Principal = {
        AWS = compact([
          aws_iam_user.source_profile.arn,
          "arn:aws:iam::${var.aws_account_id}:user/footbag-operator",
          # Staging carries the dev-and-tester job role, because the reads a
          # deploy makes are part of that job. Production deliberately has no
          # such variable to set, and its absence there is the whole control.
          var.dev_tester_role_arn
        ])
      }
      Action = "sts:AssumeRole"
    }]
  })
}

# Production alone refuses an unrehearsed migration, so only its host reads
# staging's rehearsal records; proved on production before any DNS change by
# the first scripts/deploy-migrate.sh --target production, whose preflight
# names the rehearsal or fails with AccessDenied without it.
# Parity: production only: Sid ReadStagingRehearsals
resource "aws_iam_role_policy" "app_ssm_read" {
  name = "ssm-read"
  role = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadSSMParameters"
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath"
        ]
        Resource = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.ssm_prefix}/*"
      },
      {
        # The first-admin bootstrap token is single-use: the app deletes it the
        # moment the claim is consumed. What keeps the endpoint from granting
        # twice is the in-database invariant, not this deletion; without delete
        # permission the token survives a successful claim and the operator has
        # to remove it by hand, which the app raises an operational error for.
        Sid      = "DeleteBootstrapAdminToken"
        Effect   = "Allow"
        Action   = ["ssm:DeleteParameter"]
        Resource = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.ssm_prefix}/app/bootstrap/admin_token"
      },
      {
        # The rehearsal record: the code deploy's host half, having applied a
        # numbered migration to a copy of production, writes its checksum and
        # the copy's date here, plain text, under its own path only. Production's
        # migration preflight reads it and refuses a migration without one.
        Sid      = "RecordMigrationRehearsal"
        Effect   = "Allow"
        Action   = ["ssm:PutParameter"]
        Resource = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.ssm_prefix}/app/rehearsals/*"
      },
      {
        # Reading a SecureString parameter needs Decrypt and nothing else. The
        # application never encrypts under this key: it writes no parameters, and
        # ballot envelope encryption, when the voting subsystem lands, will take
        # its own dedicated key rather than this one. GenerateDataKey was granted
        # here and never called, which is a
        # standing grant to produce key material under the key that protects
        # every secret this environment holds. Removed to match production,
        # which dropped it for the same reason.
        Sid      = "DecryptSSMParameters"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = aws_kms_key.main.arn
      }
    ]
  })
}

# PARITY NOTE, a deliberate divergence. Production's copy of this policy also
# lets its host write the copy of production for staging under staging-copy/;
# staging makes no copy of itself for anyone, so the statement exists on
# production only. It is proved on production before any DNS change by the
# first scripts/copy-production-db.sh --to-staging run, whose upload and
# read-back fail with AccessDenied without it.
# Parity: production only: Sid WriteStagingCopy
resource "aws_iam_role_policy" "app_s3_snapshots" {
  name = "s3-snapshots"
  role = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Put, get and list, and deliberately not delete, matching production: the
        # backup script uses get and list for generation promotion, and expiry
        # belongs entirely to the bucket's lifecycle rules. Objects only under
        # the three generations the backup writes, the prefixes the lifecycle
        # and replication rules govern.
        Sid    = "WriteSnapshots"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject",
          "s3:ListBucket"
        ]
        Resource = [
          aws_s3_bucket.snapshots.arn,
          "${aws_s3_bucket.snapshots.arn}/routine/*",
          "${aws_s3_bucket.snapshots.arn}/hourly/*",
          "${aws_s3_bucket.snapshots.arn}/daily/*"
        ]
      },
      {
        # A restore over a database too damaged to back up uploads it as it
        # stood, with its write-ahead log, before replacing it: put, and get
        # because the upload is proved by reading the stored size back with
        # head-object, which S3 authorizes as GetObject.
        Sid    = "WriteQuarantinedDatabase"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject"
        ]
        Resource = ["${aws_s3_bucket.snapshots.arn}/quarantine/*"]
      },
      {
        # The off-host snapshot a migration takes before it runs, copied
        # server-side out of the two-day routine/ stream into pre-migration/,
        # where it is kept long enough to be the rollback for a migration whose
        # damage shows late: put, and get because the copy is proved by reading
        # the stored object back with head-object.
        Sid    = "PinPreMigrationSnapshot"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject"
        ]
        Resource = ["${aws_s3_bucket.snapshots.arn}/pre-migration/*"]
      },
      {
        # The host pulls a restore's snapshot itself with this role, so a
        # restore from the routine DR copy fails with AccessDenied without this
        # statement. Read-only: replication is that bucket's only writer.
        Sid    = "ReadRoutineDisasterRecoverySnapshots"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:ListBucket"
        ]
        Resource = [
          aws_s3_bucket.routine_dr.arn,
          "${aws_s3_bucket.routine_dr.arn}/*"
        ]
      },
      {
        # The staging host fetches a copy of production that
        # scripts/copy-production-db.sh --to-staging left under staging-copy/ in
        # production's snapshot bucket, and restore-db.sh --production-copy
        # installs it, so the copy goes from production to staging without
        # leaving AWS. Only that prefix, read-only, and only from this host's
        # own static address: the dev-and-tester role can assume this role, and
        # before go-live a copy of production never reaches a workstation.
        Sid      = "ReadProductionCopyFromThisHost"
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${local.production_snapshots_bucket_arn}/staging-copy/*"
        Condition = {
          IpAddress = { "aws:SourceIp" = "${aws_lightsail_static_ip.web.ip_address}/32" }
        }
      },
      {
        Sid      = "ListProductionCopyFromThisHost"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = local.production_snapshots_bucket_arn
        Condition = {
          StringLike = { "s3:prefix" = "staging-copy/*" }
          IpAddress  = { "aws:SourceIp" = "${aws_lightsail_static_ip.web.ip_address}/32" }
        }
      },
    ]
  })
}

locals {
  # Production's snapshot bucket, named here because this tree holds no
  # reference to production's resources; both environments share one account.
  production_snapshots_bucket_arn = "arn:aws:s3:::footbag-production-db-snapshots"
}

# Media bucket access for the app, mirrored in production. Put/Delete write
# processed photo and video assets plus pending/ presigned-PUT keys. GetObject
# reads pending source bytes back during transcode finalize and backs the
# HeadObject existence check (there is no separate s3:HeadObject action).
# ListBucket lets HEAD on missing keys return 404 NoSuchKey rather than 403.
# CloudFront-OAC remains the sole serving read path for finalized media.
# CreateInvalidation, on this distribution only, clears a deleted file from the
# edge cache, where uploads are otherwise served immutable for a year.
resource "aws_iam_role_policy" "app_s3_media" {
  name = "s3-media"
  role = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid    = "ReadWriteMediaObjects"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:GetObject"
        ]
        Resource = "${aws_s3_bucket.media.arn}/*"
      },
      {
        Sid      = "HeadMediaObjects"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = aws_s3_bucket.media.arn
      }
      ], var.enable_cloudfront ? [
      {
        Sid      = "InvalidateMediaPaths"
        Effect   = "Allow"
        Action   = "cloudfront:CreateInvalidation"
        Resource = aws_cloudfront_distribution.main[0].arn
      }
    ] : [])
  })
}

# JwtSigning grants here are redundant with the role-direct grant in the JWT
# key policy (aws_kms_key.jwt_signing). Kept for parity with the live IAM
# policy attached during the runtime AWS identity bring-up (AWS_OPERATIONS.md,
# private GitHub repo).
#
# PARITY NOTE, a deliberate divergence. Production's copy of this policy grants
# the two SES send actions; staging's grants none. On staging, email is the
# adapter stub and nothing else: the deploy forces the stub onto every
# non-production host, and nothing that runs as this role sends. A send grant
# here would also be reachable by every dev-and-tester who can assume the shared job
# role, since that role chains into this one, so withholding it keeps staging
# from mailing anybody as the project. Real sending is first exercised on
# production, where scripts/rehearse-bulk-send.sh --raw-probe proves the send
# grant. The resource name keeps its jwt-ses form so the address matches
# production's; renaming it would replace the inline policy for nothing. The
# same holds for lifting a member's address off the SES suppression list, an
# account-level SES write staging has no sending identity to need.
# Parity: production only: Sid OutboundEmail, Sid LiftMemberAddressSuppression
# Parity: differs: aws_iam_role_policy.app_jwt_ses lifecycle: staging's mail adapter is stubbed, so only production checks its sender list
resource "aws_iam_role_policy" "app_jwt_ses" {
  name = "${local.prefix}-app-runtime-jwt-ses"
  role = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "JwtSigning"
        Effect = "Allow"
        Action = [
          "kms:Sign",
          "kms:GetPublicKey"
        ]
        Resource = aws_kms_key.jwt_signing.arn
      }
    ]
  })
}

resource "aws_iam_instance_profile" "app_runtime" {
  name = "${local.prefix}-app-runtime"
  role = aws_iam_role.app_runtime.name
}

# =============================================================================
# Source-profile IAM user.
# Long-lived keys live on the staging Lightsail host at /root/.aws/credentials
# (root-owned, 0640, readable by the credential group the app containers
# join); the host SDK uses them as the source profile of the
# AssumeRole chain into app_runtime. Console access disabled. Permission is
# scoped to sts:AssumeRole on app_runtime via the inline policy below.
#
# Do not delete-and-recreate this user as a rotation strategy. AWS resolves
# the runtime role's trust principal to this user's internal unique ID at
# trust-policy save time; recreation produces a different unique ID and
# silently breaks AssumeRole. Rotate via "second access key under the same
# user".
# =============================================================================

resource "aws_iam_user" "source_profile" {
  name          = "${local.prefix}-source-profile"
  force_destroy = false

  # Recreation breaks the runtime role's trust (see above), so no plan may
  # destroy it.
  lifecycle {
    prevent_destroy = true
  }
}

# Parity: differs: aws_iam_user_policy.source_profile_assume_role policy: origin TLS needs origin.<domain> in a zone staging does not have; proved on production by scripts/provision-origin-tls.sh
resource "aws_iam_user_policy" "source_profile_assume_role" {
  name = "${local.prefix}-source-profile-assume-role"
  user = aws_iam_user.source_profile.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "AssumeRuntimeRole"
      Effect = "Allow"
      Action = "sts:AssumeRole"
      Resource = [
        aws_iam_role.app_runtime.arn,
        aws_iam_role.logs_publisher.arn,
      ]
    }]
  })
}

# =============================================================================
# Container-log publisher role (awslogs driver).
# The prod compose overlay routes every container's stdout to CloudWatch via the
# awslogs driver, which authenticates with the Docker daemon's own credential
# chain. The daemon assumes this role through a source-profile -> AssumeRole
# chain (the footbag-<env>-logs profile in /root/.aws/config), reusing the
# existing static-key-free pattern. Scoped to writing the two container log
# groups (app, shared by web, worker and image, and nginx) only; app_runtime is
# intentionally NOT widened, so the daemon never inherits the application's
# SSM/S3/KMS/SES permissions.
# =============================================================================

resource "aws_iam_role" "logs_publisher" {
  name = "${local.prefix}-logs-publisher"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "TrustSourceProfile"
      Effect    = "Allow"
      Principal = { AWS = aws_iam_user.source_profile.arn }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "logs_publisher_write" {
  name = "logs-write"
  role = aws_iam_role.logs_publisher.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "ShipContainerLogs"
      Effect = "Allow"
      Action = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = [
        "${aws_cloudwatch_log_group.app.arn}:*",
        "${aws_cloudwatch_log_group.nginx.arn}:*",
      ]
    }]
  })
}

# =============================================================================
# CWAgent publisher IAM user (long-lived static keys).
# Lightsail does not support EC2 instance profiles, and CWAgent's
# common-config.toml does not honor source_profile chaining: the agent reads
# only the static credentials file, not config-file profile chains. This user
# provides static credentials for CWAgent only, scoped to PutMetricData on
# the CWAgent namespace.
#
# Key creation is out-of-band (aws iam create-access-key) per the source-
# profile pattern; secret stored in the operator vault and dropped into
# /root/.aws/credentials on the host. Rotate via "second access key under
# the same user", never delete-and-recreate.
# =============================================================================

resource "aws_iam_user" "cwagent_publisher" {
  name          = "${local.prefix}-cwagent-publisher"
  force_destroy = false
}

# The backup script publishes BackupAgeMinutes, BackupConsecutiveFailures and
# BackupPromotionFailures under the host's runtime role, in the platform's own metric namespace rather
# than the CWAgent one. Without this grant the put fails with AccessDenied and
# the script swallows it, so the metric is never emitted, the backup alarm can
# never satisfy its documented "confirmed to emit" precondition, and a backup
# pipeline that has stopped looks exactly like one that is healthy. Scoped by
# namespace for the same reason the CWAgent grant is: PutMetricData takes no
# resource ARN, so the namespace condition is the only bound available.
resource "aws_iam_role_policy" "app_backup_metrics" {
  name = "${local.prefix}-app-runtime-backup-metrics"
  role = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "BackupMetrics"
      Effect   = "Allow"
      Action   = "cloudwatch:PutMetricData"
      Resource = "*"
      Condition = {
        StringEquals = {
          "cloudwatch:namespace" = "Footbag/staging"
        }
      }
    }]
  })
}

# The burst monitor reads this host's CPU burst capacity from Lightsail, which
# publishes it nowhere else, and republishes it in Footbag/staging under the
# grant above for the burst-capacity alarm. Lightsail authorizes this action on
# "*" only: it defines no resource type and no condition key for it, so a grant
# naming the instance's ARN never matches and every read is refused. The action
# is read-only and returns instance metrics, nothing held on any host.
# Should the read be refused, the monitor publishes nothing, and the gate that
# arms the alarm refuses while the metric is absent, so a refused read surfaces
# at arming rather than as a silent alarm.
resource "aws_iam_role_policy" "app_burst_metric_read" {
  name = "${local.prefix}-app-runtime-burst-metric-read"
  role = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "BurstCapacityRead"
      Effect   = "Allow"
      Action   = "lightsail:GetInstanceMetricData"
      Resource = "*"
    }]
  })
}

resource "aws_iam_user_policy" "cwagent_publisher_putmetric" {
  name = "${local.prefix}-cwagent-publisher-putmetric"
  user = aws_iam_user.cwagent_publisher.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "CWAgentMetrics"
      Effect   = "Allow"
      Action   = "cloudwatch:PutMetricData"
      Resource = "*"
      Condition = {
        StringEquals = {
          "cloudwatch:namespace" = local.cwagent_namespace
        }
      }
    }]
  })
}

# =============================================================================
# S3 cross-region replication role for the snapshot, media and archive buckets.
# Separate from app_runtime: the principal of trust is s3.amazonaws.com,
# not the application. Combining would muddy each role's purpose.
# =============================================================================

# Parity: differs: aws_iam_role.s3_replication assume_role_policy: production alone re-drives its locked snapshot history by batch job, so it trusts S3 Batch Operations without the archive; proved on production by scripts/backfill-replication.sh --target production --source snapshots --dry-run
resource "aws_iam_role" "s3_replication" {
  name = "${local.prefix}-s3-replication"

  # S3 Batch Operations is trusted only while the archive exists, because the
  # archive is the one source whose existing objects a batch job copies
  # (scripts/backfill-replication.sh). AWS requires a Batch Replication job's
  # role to trust that service, and requires the job's role to sit in the same
  # account as the job, so no other account can hand this role to a job.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Sid       = "TrustS3"
        Effect    = "Allow"
        Principal = { Service = "s3.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }],
      var.enable_archive ? [{
        Sid       = "TrustS3BatchOperations"
        Effect    = "Allow"
        Principal = { Service = "batchoperations.s3.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }] : [],
    )
  })
}

# Parity: differs: aws_iam_role_policy.s3_replication policy: production alone keeps the locked hourly and daily history and the legacy mirror backup, and re-drives the history by batch job; proved on production by scripts/verify-replication.sh and scripts/backfill-replication.sh --target production --source snapshots --dry-run
resource "aws_iam_role_policy" "s3_replication" {
  name = "s3-replication"
  role = aws_iam_role.s3_replication.id

  # One policy covering every replication pair:
  #   snapshots (us-east-1) → routine_dr (us-west-2), the five-minute stream
  #   media   (us-east-1) → media_dr (us-west-2)
  #   archive (us-east-1) → archive_dr (us-west-2), while the archive exists
  #
  # The last statements are what a Batch Replication job over the archive needs
  # beyond live replication, scoped to the archive and to the one prefix of
  # its log bucket the job writes its generated manifest and completion report
  # under. Inventory configuration is how S3 builds the manifest.
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Sid    = "SourceBucketRead"
          Effect = "Allow"
          Action = [
            "s3:GetReplicationConfiguration",
            "s3:ListBucket"
          ]
          Resource = concat(
            [aws_s3_bucket.snapshots.arn, aws_s3_bucket.media.arn],
            var.enable_archive ? [aws_s3_bucket.archive[0].arn] : [],
          )
        },
        {
          Sid    = "SourceObjectRead"
          Effect = "Allow"
          Action = [
            "s3:GetObjectVersionForReplication",
            "s3:GetObjectVersionAcl",
            "s3:GetObjectVersionTagging"
          ]
          Resource = concat(
            ["${aws_s3_bucket.snapshots.arn}/*", "${aws_s3_bucket.media.arn}/*"],
            var.enable_archive ? ["${aws_s3_bucket.archive[0].arn}/*"] : [],
          )
        },
        {
          Sid    = "DestinationObjectWrite"
          Effect = "Allow"
          Action = [
            "s3:ReplicateObject",
            "s3:ReplicateDelete",
            "s3:ReplicateTags"
          ]
          Resource = concat(
            ["${aws_s3_bucket.routine_dr.arn}/*", "${aws_s3_bucket.media_dr.arn}/*"],
            var.enable_archive ? ["${aws_s3_bucket.archive_dr[0].arn}/*"] : [],
          )
        },
      ],
      var.enable_archive ? [
        {
          Sid      = "ArchiveBatchReplicationInitiate"
          Effect   = "Allow"
          Action   = ["s3:InitiateReplication"]
          Resource = ["${aws_s3_bucket.archive[0].arn}/*"]
        },
        {
          Sid      = "ArchiveBatchReplicationManifest"
          Effect   = "Allow"
          Action   = ["s3:PutInventoryConfiguration"]
          Resource = [aws_s3_bucket.archive[0].arn]
        },
        {
          Sid    = "ArchiveBatchReplicationReport"
          Effect = "Allow"
          Action = [
            "s3:PutObject",
            "s3:GetObject",
            "s3:GetObjectVersion"
          ]
          Resource = ["${aws_s3_bucket.archive_logs[0].arn}/${local.archive_batch_replication_prefix}/*"]
        },
      ] : [],
    )
  })
}

# The worker reads both notification feeds from queues rather than being pushed
# to over HTTPS, so this grant is what authorizes the feed at all: with it the
# poll needs no shared secret in a URL, and without it the feed is silent.
# GetQueueAttributes is what lets the worker report queue depth; receive and
# delete are the poll itself.
resource "aws_iam_role_policy" "app_sqs_feeds" {
  count = var.enable_feed_queues ? 1 : 0
  name  = "sqs-feeds"
  role  = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "PollNotificationFeeds"
      Effect = "Allow"
      Action = [
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:GetQueueAttributes"
      ]
      Resource = [
        aws_sqs_queue.ses_feedback_feed[0].arn,
        aws_sqs_queue.alarm_feed[0].arn
      ]
    }]
  })
}
