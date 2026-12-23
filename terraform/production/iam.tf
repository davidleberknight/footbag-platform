# =============================================================================
# IAM — Runtime role for the application
#
# Lightsail does not support EC2 instance profiles natively. The runtime AWS
# principal is a source-profile IAM user plus an AssumeRole chain to
# `app-runtime`: the source-profile access keys live at
# /root/.aws/credentials on the host (root-owned, 0640 inside a 0750
# directory owned by the credential group, so the unprivileged web and
# worker containers joined to that group can resolve the profile) and the
# app runs under AWS_PROFILE=<env>-runtime which resolves via sts:AssumeRole.
# =============================================================================

resource "aws_iam_role" "app_runtime" {
  name = "${local.prefix}-app-runtime"

  # Trusts:
  #   - footbag-production-source-profile (host runtime path; long-lived keys
  #     live on the production Lightsail host at /root/.aws/credentials)
  #   - the footbag-operator IAM user (directly authenticated; also the
  #     operator-workstation chained-AssumeRole path used by
  #     tests/smoke/staging-readiness.test.ts via
  #     AWS_PROFILE=footbag-production-runtime)
  #
  # Both entries stay. The footbag-operator IAM user's ARN is what lets a
  # directly authenticated principal reach this role, and AWS resolves a literal-ARN trust
  # to that user's internal unique id, so removing it is not undone by recreating
  # the user: a recreated user is a different principal and this breaks with no
  # plan diff to warn anyone.
  #
  # No human job role appears here. The dev-and-tester role that staging trusts
  # reaches no production resource, and the way that is enforced is by this tree
  # having no variable to set and no principal to add.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "TrustHostAndOperator"
      Effect = "Allow"
      Principal = {
        AWS = compact([
          aws_iam_user.source_profile.arn,
          "arn:aws:iam::${var.aws_account_id}:user/footbag-operator"
        ])
      }
      Action = "sts:AssumeRole"
    }]
  })
}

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
        # Staging's rehearsal records, read-only: the migration preflight refuses
        # a committed migration that staging never applied, with the same bytes,
        # to a copy of production. Plain-text parameters under that path only.
        Sid      = "ReadStagingRehearsals"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter/footbag/staging/app/rehearsals/*"
      },
      {
        # Reading a SecureString parameter needs Decrypt and nothing else. The
        # application never encrypts under this key: it writes no parameters, and
        # ballot envelope encryption, when the voting subsystem lands, will take
        # its own dedicated key rather than this one. GenerateDataKey was granted
        # here and never called, which is a
        # standing grant to produce key material under the key that protects
        # every secret this platform holds.
        Sid      = "DecryptSSMParameters"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = aws_kms_key.main.arn
      }
    ]
  })
}

# PARITY NOTE, a deliberate divergence. Staging's copy of this policy lets the
# staging host read the copy of production that this host uploads under
# staging-copy/ (scripts/copy-production-db.sh --to-staging); production reads no
# copy of itself, so the two statements exist on staging only. They are proved
# by the first copy-to-staging run, whose restore-db.sh --production-copy fetch
# fails with AccessDenied without them.
# Parity: staging only: Sid ReadProductionCopyFromThisHost, Sid ListProductionCopyFromThisHost
# Staging alone rehearses migrations, so only its host writes the rehearsal
# record; proved by the first staging migration applied to a production copy,
# whose closing report names the record or warns that it could not be written.
# Parity: staging only: Sid RecordMigrationRehearsal
resource "aws_iam_role_policy" "app_s3_snapshots" {
  name = "s3-snapshots"
  role = aws_iam_role.app_runtime.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Put, get and list, and deliberately not delete: the backup script uses
        # get and list for generation promotion (it probes each prefix with
        # list-objects-v2 and copies the source object server-side), and expiry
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
        # The copy of production for staging (scripts/copy-production-db.sh
        # --to-staging): put, and get because the upload is proved by reading
        # the stored object's size and digest back with head-object, which S3
        # authorizes as GetObject.
        Sid    = "WriteStagingCopy"
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:GetObject"
        ]
        Resource = ["${aws_s3_bucket.snapshots.arn}/staging-copy/*"]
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
        # Read-only, and read-only on purpose. The host performs the restore
        # itself, pulling the object with this role, so a cutover rollback from
        # the DR bucket fails with AccessDenied without this statement -- after
        # the operator has typed the production confirmation, and with no second
        # attempt available. Delete stays absent, and the only write is the
        # pre-flip statement below: replication is otherwise the sole writer,
        # and the bucket's Object Lock exists so nothing on a host can remove a
        # copy.
        Sid    = "ReadDisasterRecoverySnapshots"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:ListBucket"
        ]
        Resource = [
          aws_s3_bucket.dr.arn,
          "${aws_s3_bucket.dr.arn}/*"
        ]
      },
      {
        # The newest off-region point after a regional loss is a routine copy,
        # and the host pulls it with this role, so a restore from the routine
        # DR bucket fails with AccessDenied without this statement. Read-only:
        # replication is that bucket's only writer.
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
        # The pre-flip rollback artifact, and nothing else. The cutover snapshot
        # gate has the host write that one archive to this bucket under a prefix
        # distinct from the replicated backup stream, so the rollback copy is
        # never confused with a routine one. Without this the gate fails with
        # AccessDenied inside the freeze window, which is the worst place to
        # discover it. Prefix-scoped on purpose: the role can add the artifact
        # and still cannot write over any replicated object.
        Sid      = "WritePreFlipRollbackSnapshot"
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = ["${aws_s3_bucket.dr.arn}/pre-flip/*"]
      }
    ]
  })
}

# Mirror of the staging media policy. Web Put/Delete writes processed photo and
# video assets plus pending/ presigned-PUT keys (DD §6.8). GetObject reads
# pending source bytes back during transcode finalize. ListBucket lets HEAD on
# missing keys return 404 NoSuchKey rather than 403. CloudFront-OAC remains the
# sole serving read path for finalized media. CreateInvalidation, on this
# distribution only, clears a deleted file from the edge cache, where uploads
# are otherwise served immutable for a year.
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

resource "aws_iam_instance_profile" "app_runtime" {
  name = "${local.prefix}-app-runtime"
  role = aws_iam_role.app_runtime.name
}

# JwtSigning grants here are redundant with the role-direct grant in the JWT
# key policy (aws_kms_key.jwt_signing). Kept for parity with the live IAM
# policy attached during host bootstrap and to keep SES Send authorization
# alongside the JWT signing grants in one statement set.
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
      },
      {
        Sid    = "OutboundEmail"
        Effect = "Allow"
        # Both send calls, because the platform makes both. Transactional mail
        # uses the simple SendEmail call; bulk mail carries the one-click
        # unsubscribe headers, which that call has nowhere to put, so it is
        # assembled as raw MIME and sent with SendRawEmail. SES authorises the
        # two actions separately, so granting only the first fails every bulk
        # send with AccessDenied while transactional mail keeps working -- a
        # split failure that would first appear on the first broadcast.
        Action = ["ses:SendEmail", "ses:SendRawEmail"]
        # Every identity in the account, with the From-address condition below
        # carrying the whole bound. Naming the sender identity here instead
        # breaks sending rather than tightening it.
        #
        # The reason: which identity object covers the sender address changes
        # when the sender moves onto the domain identity, so a grant naming the
        # address identity silently stops authorising at that moment, at send
        # time rather than at apply time.
        Resource = "*"
        # And the address, not only the identity that covers it. While the
        # identity is a single verified address the resource above already
        # bounds this to that address; the moment domain auth is enabled the
        # resource becomes the whole domain and the same grant would authorise
        # sending as any address at it, the officer and board addresses
        # included. That flip is exactly when nobody is looking at this file, so
        # the bound is written here rather than left to follow from which
        # identity object happens to exist. Staging grants no send at all (its
        # copy of this policy says why), so this statement is production's alone.
        Condition = {
          StringEquals = {
            "ses:FromAddress" = local.ses_from_addresses
          }
        }
      },
      {
        Sid    = "LiftMemberAddressSuppression"
        Effect = "Allow"
        # The account-level suppression list silently drops every send to a
        # listed address, verification and password-reset mail included. A
        # member whose address bounced or who reported spam resumes mail only
        # by their own act on their own address, and the application lifts that
        # one address here when they do. The grant can only remove a block; it
        # sends nothing and lists nothing.
        Action = ["ses:DeleteSuppressedDestination"]
        # The action takes no resource ARN: the suppression list belongs to the
        # account, so "*" is the only form AWS accepts.
        #
        # Staging has no counterpart: its application sends through the stub
        # adapter, which never reaches the provider.
        Resource = "*"
      }
    ]
  })

  # The permitted list replaces the default rather than extending it, so an
  # address missing from it is not an apply error but an authorisation denial at
  # the outbox drain, minutes after the sender was told the message went out, and
  # reported against a recipient identity rather than the sender. These move both
  # omissions to plan time. They belong here rather than in a test because the
  # values file is a gitignored symlink into the maintainers' private checkout:
  # a plan is the only place the real list can be read.
  lifecycle {
    precondition {
      condition     = contains(local.ses_from_addresses, var.ses_sender_identity)
      error_message = "ses_permitted_from_addresses omits ses_sender_identity (${var.ses_sender_identity}), so the platform's own transactional mail would be refused at the outbox drain. Name the sender in the list, or leave the list empty to fall back to it alone."
    }
    precondition {
      # The address the community announce list is seeded with in
      # database/schema.sql, which the broadcast service passes through to the
      # send. Written out rather than derived, because the seed is a literal and
      # a literal is what has to match it.
      condition     = contains(local.ses_from_addresses, "announce@footbag.org")
      error_message = "ses_permitted_from_addresses omits announce@footbag.org, the from address the community announce list is seeded with, so every community announcement would be refused at the outbox drain after the member was told it was sent."
    }
  }
}

# =============================================================================
# Source-profile IAM user.
# Long-lived keys live on the production Lightsail host at
# /root/.aws/credentials (root-owned, 0640, readable by the credential group
# the app containers join); the host SDK uses them as the
# source profile of the AssumeRole chain into app_runtime. Console access
# disabled. Permission is scoped to sts:AssumeRole on app_runtime, the
# logs-publisher role and, while enable_origin_record is on, the origin-TLS
# role, via the inline policy below.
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

resource "aws_iam_user_policy" "source_profile_assume_role" {
  name = "${local.prefix}-source-profile-assume-role"
  user = aws_iam_user.source_profile.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "AssumeRuntimeRole"
      Effect = "Allow"
      Action = "sts:AssumeRole"
      Resource = concat(
        [
          aws_iam_role.app_runtime.arn,
          aws_iam_role.logs_publisher.arn,
        ],
        aws_iam_role.origin_tls[*].arn,
      )
    }]
  })
}

# =============================================================================
# Origin certificate role (DNS-01 for the origin's own name).
# certbot on the host proves control of origin.<domain> by writing one TXT
# record, _acme-challenge.origin.<domain>, and reads back whether the change has
# propagated. This role can do that and nothing else in the zone: the record
# name and type are pinned by Route 53's normalized-name and record-type
# condition keys, so the apex, www and the mail records stay out of its reach.
# certbot reaches it from the host's source-profile user, the same way the
# runtime and logs roles are reached, so it adds no access key to vault or to
# carry through a host rebuild. scripts/provision-origin-tls.sh simulates the
# policy against the live role before it issues, allowed on the challenge name
# and denied on the others.
# =============================================================================

locals {
  origin_tls_challenge_name = "_acme-challenge.origin.${var.domain_name}"
}

resource "aws_iam_role" "origin_tls" {
  count = var.enable_origin_record ? 1 : 0
  name  = "${local.prefix}-origin-tls"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = aws_iam_user.source_profile.arn }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "origin_tls_challenge" {
  count = var.enable_origin_record ? 1 : 0
  name  = "${local.prefix}-origin-tls-challenge"
  role  = aws_iam_role.origin_tls[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "WriteTheChallengeRecordOnly"
        Effect   = "Allow"
        Action   = "route53:ChangeResourceRecordSets"
        Resource = "arn:aws:route53:::hostedzone/${local.zone_id}"
        # ForAllValues alone is satisfied by a request that carries no value
        # for the key, so the Null test requires both keys to be present.
        Condition = {
          "ForAllValues:StringEquals" = {
            "route53:ChangeResourceRecordSetsNormalizedRecordNames" = [local.origin_tls_challenge_name]
            "route53:ChangeResourceRecordSetsRecordTypes"           = ["TXT"]
          }
          "Null" = {
            "route53:ChangeResourceRecordSetsNormalizedRecordNames" = "false"
            "route53:ChangeResourceRecordSetsRecordTypes"           = "false"
          }
        }
      },
      {
        # certbot finds the zone by listing; listing reveals no record.
        Sid      = "FindTheZone"
        Effect   = "Allow"
        Action   = "route53:ListHostedZones"
        Resource = "*"
      },
      {
        # certbot polls its own change until Route 53 reports it in sync.
        Sid      = "WaitForTheChange"
        Effect   = "Allow"
        Action   = "route53:GetChange"
        Resource = "arn:aws:route53:::change/*"
      },
    ]
  })
}

# The same role keeps the certificate's copy (ssm.tf): certbot's deploy hook
# runs under it after every renewal, and a fresh instance's bootstrap reads the
# copy back through it, so the copy adds no principal and no key. It may read
# and write those five parameters and nothing else in Parameter Store, and use
# the application key only for them: the encryption context Parameter Store
# sends names the parameter, so the key cannot be used here for any other
# secret it protects.
resource "aws_iam_role_policy" "origin_tls_copy" {
  count = var.enable_origin_record ? 1 : 0
  name  = "${local.prefix}-origin-tls-copy"
  role  = aws_iam_role.origin_tls[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "KeepTheCertificateCopy"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = [for p in aws_ssm_parameter.origin_tls_copy : p.arn]
      },
      {
        Sid      = "EncryptTheCopyOnly"
        Effect   = "Allow"
        Action   = ["kms:Encrypt", "kms:GenerateDataKey", "kms:Decrypt"]
        Resource = aws_kms_key.main.arn
        Condition = {
          StringEquals = {
            "kms:EncryptionContext:PARAMETER_ARN" = [for p in aws_ssm_parameter.origin_tls_copy : p.arn if p.type == "SecureString"]
          }
        }
      },
    ]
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

# The backup script publishes BackupAgeMinutes, BackupConsecutiveFailures,
# BackupPromotionFailures and RestoreTestAgeHours under the host's runtime role, in the platform's own metric namespace rather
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
          "cloudwatch:namespace" = "Footbag/production"
        }
      }
    }]
  })
}

# The burst monitor reads this host's CPU burst capacity from Lightsail, which
# publishes it nowhere else, and republishes it in Footbag/production under the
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
# S3 cross-region replication role.
# Used by aws_s3_bucket_replication_configuration.snapshots to replicate
# SQLite snapshot objects from snapshots (us-east-1) to dr and routine_dr
# (us-west-2).
# Separate from app_runtime: the principal of trust is s3.amazonaws.com,
# not the application.
# =============================================================================

resource "aws_iam_role" "s3_replication" {
  name = "${local.prefix}-s3-replication"

  # S3 Batch Operations is trusted because a batch job is how existing objects
  # are copied after the fact (scripts/backfill-replication.sh): the archive's
  # contents loaded before its rule existed, and any snapshot whose replication
  # failed, which S3 never retries. AWS requires a Batch Replication job's role
  # to trust that service, and requires the job's role to sit in the same
  # account as the job, so no other account can hand this role to a job.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "TrustS3"
        Effect    = "Allow"
        Principal = { Service = "s3.amazonaws.com" }
        Action    = "sts:AssumeRole"
      },
      {
        Sid       = "TrustS3BatchOperations"
        Effect    = "Allow"
        Principal = { Service = "batchoperations.s3.amazonaws.com" }
        Action    = "sts:AssumeRole"
      },
    ]
  })
}

resource "aws_iam_role_policy" "s3_replication" {
  name = "s3-replication"
  role = aws_iam_role.s3_replication.id

  # Single policy covering every replication pair:
  #   snapshots (us-east-1) → dr (us-west-2), the hourly and daily generations
  #   snapshots (us-east-1) → routine_dr (us-west-2), the five-minute stream
  #   media     (us-east-1) → media_dr (us-west-2)
  #   archive   (us-east-1) → archive_dr (us-west-2), while the archive exists
  #   archive   (us-east-1) → legacy_mirror_backup (us-west-2), while both exist
  # AWS S3 replication needs Get* on the source bucket and ReplicateObject
  # on the destination; combining the pairs into one policy keeps the role
  # singular and avoids attaching a second policy by hand.
  #
  # The batch statements are what a Batch Replication job needs beyond live
  # replication, scoped to each source it may re-drive and to the one prefix the
  # job writes its generated manifest and completion report under: for the
  # archive a prefix of its log bucket, for the snapshots a prefix of the
  # snapshot bucket that no rule replicates or expires. Inventory configuration
  # is how S3 builds the manifest. A job over the archive replicates through
  # every rule on it, so the archive statements serve the cold-copy rule as
  # well, with the destination grant above.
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
            [
              aws_s3_bucket.snapshots.arn,
              aws_s3_bucket.media.arn,
            ],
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
            [
              "${aws_s3_bucket.snapshots.arn}/*",
              "${aws_s3_bucket.media.arn}/*",
            ],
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
            [
              "${aws_s3_bucket.dr.arn}/*",
              "${aws_s3_bucket.routine_dr.arn}/*",
              "${aws_s3_bucket.media_dr.arn}/*",
            ],
            var.enable_archive ? ["${aws_s3_bucket.archive_dr[0].arn}/*"] : [],
          )
        },
      ],
      # The archive's rule to the legacy mirror cold copy carries writes and
      # never a delete marker, so the grant there is object and tag writes
      # only, without ReplicateDelete.
      var.enable_archive && var.enable_legacy_mirror_backup ? [
        {
          Sid    = "ColdCopyObjectWrite"
          Effect = "Allow"
          Action = [
            "s3:ReplicateObject",
            "s3:ReplicateTags"
          ]
          Resource = ["${aws_s3_bucket.legacy_mirror_backup[0].arn}/*"]
        },
      ] : [],
      [
        {
          Sid      = "SnapshotsBatchReplicationInitiate"
          Effect   = "Allow"
          Action   = ["s3:InitiateReplication"]
          Resource = ["${aws_s3_bucket.snapshots.arn}/*"]
        },
        {
          Sid      = "SnapshotsBatchReplicationManifest"
          Effect   = "Allow"
          Action   = ["s3:PutInventoryConfiguration"]
          Resource = [aws_s3_bucket.snapshots.arn]
        },
        {
          Sid    = "SnapshotsBatchReplicationReport"
          Effect = "Allow"
          Action = [
            "s3:PutObject",
            "s3:GetObject",
            "s3:GetObjectVersion"
          ]
          Resource = ["${aws_s3_bucket.snapshots.arn}/${local.snapshots_batch_replication_prefix}/*"]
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
