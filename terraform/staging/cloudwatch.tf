# =============================================================================
# CloudWatch — Log groups, metric alarms, dashboard
# =============================================================================

# ── Log groups ────────────────────────────────────────────────────────────────
# Retention diverges from production on purpose (app 30 vs 90 days, nginx 14
# vs 30): staging logs are rehearsal diagnostics with no forensic value, and
# the shorter windows keep the standing cost of the staging stack down.

# Parity: differs: aws_cloudwatch_log_group.app retention_in_days: production keeps its logs longer; staging's are rehearsal output
resource "aws_cloudwatch_log_group" "app" {
  name              = "/footbag/${var.environment}/app"
  retention_in_days = 30
}

# Parity: differs: aws_cloudwatch_log_group.nginx retention_in_days: production keeps its logs longer; staging's are rehearsal output
resource "aws_cloudwatch_log_group" "nginx" {
  name              = "/footbag/${var.environment}/nginx"
  retention_in_days = 14
}

# Masks the account token of a verify or password-reset link in the nginx log
# group as each event is ingested. The access log withholds it in its own
# format, but nginx's error log writes the raw request line into every request
# error and has no format to change, so a link opened during a restart or a
# rate limit would otherwise land in the log store whole, usable by any reader
# while unexpired. The links carry it in the query, as "t", as an unsubscribe
# link does; a token written as a path segment is masked too. It is a base64url
# string of 43 characters; the path pattern takes 20 or more so a shortened one
# is still caught.
#
# The value of a search that can name a person ("q", the audit log's "member",
# the email log's "recipient") is masked for the same reason: what somebody
# searched for is never logged. The first half of each query pattern takes the plain
# form, the second the percent-encoded one inside the sign-in page's returnTo address. A
# custom pattern may hold no "&" or "%", so \W stands for them and the value
# runs to the next space or quote. One starting with "[" is left alone, so the
# access log's own [redacted] keeps its place in the line.
resource "aws_cloudwatch_log_data_protection_policy" "nginx" {
  log_group_name = aws_cloudwatch_log_group.nginx.name
  policy_document = jsonencode({
    Name    = "footbag-nginx-account-tokens"
    Version = "2021-06-01"
    Configuration = {
      CustomDataIdentifier = [
        { Name = "AccountLinkToken", Regex = "/(verify|password/reset)/[A-Za-z0-9_-]{20,}" },
        { Name = "LinkToken", Regex = "\\Wt=[^ \\[\"][^ \"]*|\\W[0-9A-Fa-f]{2,}t\\W[25]*3[Dd][^ \\[\"][^ \"]*" },
        { Name = "SearchedName", Regex = "\\Wq=[^ \\[\"][^ \"]*|\\W[0-9A-Fa-f]{2,}q\\W[25]*3[Dd][^ \\[\"][^ \"]*" },
        { Name = "SearchedMember", Regex = "\\Wmember=[^ \\[\"][^ \"]*|\\W[0-9A-Fa-f]{2,}member\\W[25]*3[Dd][^ \\[\"][^ \"]*" },
        { Name = "SearchedRecipient", Regex = "\\Wrecipient=[^ \\[\"][^ \"]*|\\W[0-9A-Fa-f]{2,}recipient\\W[25]*3[Dd][^ \\[\"][^ \"]*" },
      ]
    }
    Statement = [
      {
        Sid            = "audit"
        DataIdentifier = ["AccountLinkToken", "LinkToken", "SearchedName", "SearchedMember", "SearchedRecipient"]
        Operation      = { Audit = { FindingsDestination = {} } }
      },
      {
        Sid            = "redact"
        DataIdentifier = ["AccountLinkToken", "LinkToken", "SearchedName", "SearchedMember", "SearchedRecipient"]
        Operation      = { Deidentify = { MaskConfig = {} } }
      },
    ]
  })
}

# ── Application error alarm ──────────────────────────────────────────────────
# logger.error() in src/config/logger.ts emits a JSON line with level="error".
# The metric filter increments AppErrorCount once per matching line; the alarm
# fires on any non-zero count within a 60s window and routes to the existing
# SNS topic, which has an email subscription to var.alarm_email. This is the
# catch-all application-level operator alert; the outbox-backlog and
# webhook-delivery-failure alarms below watch specific failure modes that never
# reach logger.error(). Any new operator-visible failure mode that does call
# logger.error() is surfaced here automatically.
#
# One deliberate divergence from production: the daily administrator-loss
# sweep's "no administrator can sign in" line (msg admin.none_left) does not
# count here. Staging's database is rebuilt routinely, and every rebuild leaves
# it with no administrator until the persona seed or an allowlisted
# registration restores one, so on staging the line reports a normal state and
# would fire this alarm once a day. Production keeps it, because there it means
# the platform has lost every administrator. Production's unfiltered pattern is
# proved on production itself: scripts/verify-prelive-probes.sh writes one
# deliberate error line in the production sitting and the alarm fires.
# Parity: differs: aws_cloudwatch_log_metric_filter.app_errors pattern: staging's routine rebuilds leave no administrator, so the sweep's admin.none_left line is excluded there; production's unfiltered pattern is proved by scripts/verify-prelive-probes.sh probe C in the production sitting

resource "aws_cloudwatch_log_metric_filter" "app_errors" {
  name           = "${local.prefix}-app-errors"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ ($.level = \"error\") && ($.msg != \"admin.none_left\") }"
  metric_transformation {
    namespace     = "Footbag/${var.environment}"
    name          = "AppErrorCount"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "app_errors" {
  alarm_name          = "${local.prefix}-app-errors"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "AppErrorCount"
  namespace           = "Footbag/${var.environment}"
  statistic           = "Sum"
  period              = 60
  threshold           = 1
  alarm_actions       = [aws_sns_topic.alarms.arn]
  # The platform records an alarm when this fires and clears it when the monitor
  # reports back to normal. Without the return-to-normal publication that clear
  # never arrives, so the recorded alarm stays open on the admin dashboard for
  # good and acknowledging it does not end it.
  ok_actions         = [aws_sns_topic.alarms.arn]
  treat_missing_data = "notBreaching"
  alarm_description  = "The site recorded an error in the last minute. For the system administrator: one or more logger.error() calls in the app log; the line names the cause."
}

# ── Alarms ────────────────────────────────────────────────────────────────────
# Lightsail does not natively push metrics to CloudWatch, so the CloudWatch
# agent on the host pushes CPU, memory and disk metrics to the namespace below.
# CloudWatch is this project's
# default monitoring substrate: logs, metrics, dashboards, alarms, and SNS
# notification fan-out all live here rather than in an external tool.

# Alarm dimensions match what amazon-cloudwatch-agent's telegraf inputs emit on
# this host: cpu=cpu-total, path plus fstype for disk, and no dimension at all
# for mem. The agent publishes no instance dimension, so a datapoint cannot be
# attributed to a host from the metric alone and environments are told apart by
# namespace: this host publishes to CWAgent/staging (local.cwagent_namespace),
# and the publisher user's PutMetricData grant in iam.tf is scoped to the same
# string.
#
# Missing data is reportable here, not good news. All three metrics arrive every
# 60 seconds from a service that should always be running, so their absence means
# the host is unmonitored rather than healthy. Not-breaching held these alarms at
# OK for as long as the agent stayed down; breaching would announce "disk above
# 85%" when the disk is merely unmeasured. Absence therefore raises
# INSUFFICIENT_DATA, and insufficient_data_actions carries that state to the same
# topic as everything else, where the application records it as a warning an
# administrator acknowledges and the return to OK clears.
#
# scripts/verify-cwagent-metrics.sh proves the emitted dimensions before these
# alarms are armed: one bound to a combination the host never publishes can never
# leave INSUFFICIENT_DATA.
resource "aws_cloudwatch_metric_alarm" "high_cpu" {
  count                     = var.enable_cwagent_alarms ? 1 : 0
  alarm_name                = "${local.prefix}-high-cpu"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 3
  metric_name               = "cpu_usage_active"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Average"
  threshold                 = 85
  treat_missing_data        = "missing"
  alarm_description         = "CPU utilization above 85% for 3 consecutive minutes"
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    cpu = "cpu-total"
  }
}

resource "aws_cloudwatch_metric_alarm" "high_memory" {
  count                     = var.enable_cwagent_alarms ? 1 : 0
  alarm_name                = "${local.prefix}-high-memory"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 3
  metric_name               = "mem_used_percent"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Average"
  threshold                 = 85
  treat_missing_data        = "missing"
  alarm_description         = "Memory utilization above 85% for 3 consecutive minutes"
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions
}

# Disk used % on root filesystem. CWAgent config sets drop_device:true so the
# device dim does not appear; fstype is pinned to xfs (AL2023 default). A
# future filesystem change here is loud: the alarm flips to INSUFFICIENT_DATA
# and, with the action below, says so on the operator's topic.
resource "aws_cloudwatch_metric_alarm" "high_disk" {
  count                     = var.enable_cwagent_alarms ? 1 : 0
  alarm_name                = "${local.prefix}-high-disk"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 3
  metric_name               = "disk_used_percent"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Average"
  threshold                 = 85
  treat_missing_data        = "missing"
  alarm_description         = "Root filesystem usage above 85% for 3 consecutive minutes"
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    path   = "/"
    fstype = "xfs"
  }
}

resource "aws_cloudwatch_metric_alarm" "db_backup_age" {
  count               = var.enable_backup_alarm ? 1 : 0
  alarm_name          = "${local.prefix}-db-backup-stale"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "BackupAgeMinutes"
  namespace           = "Footbag/${var.environment}"
  period              = 600 # 10 minutes
  statistic           = "Maximum"
  threshold           = 15 # Alert if no backup in 15 minutes
  treat_missing_data  = "breaching"
  alarm_description   = "SQLite backup has not completed in 15+ minutes"
  alarm_actions       = local.critical_alarm_actions
  ok_actions          = local.critical_alarm_actions
}

# The weekly restore test (scripts/restore-test.sh) restores the newest routine
# DR copy into scratch and records a pass; the five-minute backup publishes the
# pass's age. Eight days without a pass means a week's test failed or never
# ran, so the backups have gone unproved. Missing data breaches: the backup
# publishes the age every five minutes once a test has passed.
resource "aws_cloudwatch_metric_alarm" "db_restore_test_age" {
  count               = var.enable_restore_test_alarm ? 1 : 0
  alarm_name          = "${local.prefix}-db-restore-test-stale"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "RestoreTestAgeHours"
  namespace           = "Footbag/${var.environment}"
  period              = 3600
  statistic           = "Maximum"
  threshold           = 192 # eight days
  treat_missing_data  = "breaching"
  alarm_description   = "The weekly test that a backup can be restored has not passed for eight days. The site is working, but the backups are unproven. For the system administrator: the test restores the newest DR backup; bash scripts/host-diagnostics.sh --target staging journal footbag-restore-test.service 20 says why."
  alarm_actions       = local.warning_alarm_actions
  ok_actions          = local.warning_alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "db_backup_failures" {
  count               = var.enable_backup_alarm ? 1 : 0
  alarm_name          = "${local.prefix}-db-backup-failing"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "BackupConsecutiveFailures"
  namespace           = "Footbag/${var.environment}"
  period              = 600 # 10 minutes (covers at least one backup cycle)
  statistic           = "Maximum"
  threshold           = 3              # Alert after three consecutive failed backups
  treat_missing_data  = "notBreaching" # silence is covered by the staleness alarm
  alarm_description   = "SQLite backup has failed three or more times in a row"
  alarm_actions       = local.critical_alarm_actions
  ok_actions          = local.critical_alarm_actions
}

# Promotion is the retention story rather than the backup itself, and it fails on
# its own terms. A run can snapshot, upload, and refresh the age metric while the
# server-side copy that carries the first run of the hour into hourly/ and the
# first of the day into daily/ fails, so both alarms above stay green while the
# generations stop advancing. routine/ expires after two days, so a stuck
# promotion collapses the recovery history to those two days. Staging's snapshot
# bucket replicates only its routine/ stream, so the locked off-region history
# production carries is absent here and the alarm still belongs: staging is where the backup pipeline is
# rehearsed, and an alarm that has never been proved on staging is an alarm the
# operator meets for the first time in production.
#
# Minimum over an hour rather than Maximum over a backup cycle, because a single
# failed promotion is self-healing: the producer asks S3 whether the window
# already holds a point, so the next run promotes in its place. Minimum reaches 1
# only when every run in the hour failed, which is the persistent state worth
# waking someone for, and an hour is the window the hourly generation is cut on,
# so an hour of failure means one generation point is lost rather than late.
resource "aws_cloudwatch_metric_alarm" "db_backup_promotion" {
  count               = var.enable_backup_alarm ? 1 : 0
  alarm_name          = "${local.prefix}-db-backup-promotion-failing"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "BackupPromotionFailures"
  namespace           = "Footbag/${var.environment}"
  period              = 3600 # one hour: the window the hourly generation is cut on
  statistic           = "Minimum"
  threshold           = 1
  treat_missing_data  = "notBreaching" # silence is covered by the staleness alarm
  alarm_description   = "SQLite backup generation promotion failed on every run for an hour"
  # Critical: with promotion failing the recovery window shrinks to the
  # fine-grained stream's two days, like the stale and failing backup alarms.
  alarm_actions = local.critical_alarm_actions
  ok_actions    = local.critical_alarm_actions
}

# ── Cross-region replication health ───────────────────────────────────────────
# The DR copies of the snapshot, media and archive buckets are maintained by S3
# replication and, until these, nothing watched them. A replication rule that
# stops working is silent: the source bucket keeps accepting writes and the copy
# that recovery depends on quietly falls behind. Staging's snapshot bucket
# replicates its routine/ stream only, with no locked hourly and daily copy,
# which is the one shape difference from production here.
#
# A failed replication is not retried by S3. Recovery is re-uploading the object
# or running S3 Batch Replication to clear the backlog.

locals {
  # Parity: differs: local.replicated_buckets value: production alone keeps the locked hourly and daily history and the legacy mirror backup; proved on production by scripts/verify-replication.sh
  replicated_buckets = var.enable_replication_alarm ? merge(
    {
      "snapshots-routine" = {
        source      = aws_s3_bucket.snapshots.id
        destination = aws_s3_bucket.routine_dr.id
        rule        = "replicate-routine-stream-to-routine-dr"
      }
      media = {
        source      = aws_s3_bucket.media.id
        destination = aws_s3_bucket.media_dr.id
        rule        = "replicate-all-to-media-dr"
      }
    },
    # The archive pair exists only while the archive stack does.
    var.enable_archive ? {
      archive = {
        source      = aws_s3_bucket.archive[0].id
        destination = aws_s3_bucket.archive_dr[0].id
        rule        = "replicate-all-to-archive-dr"
      }
    } : {},
  ) : {}
}

# The alarms above detect. This queue diagnoses, and both are needed because
# they answer different questions.
#
# The CloudWatch metric reports a COUNT of failed operations for a rule. The
# per-object event carries the object key, its version, and a `failureReason`
# from a fixed taxonomy: AssumeRoleNotPermitted, DstKmsKeyInvalidState,
# DstBucketUnversioned, DstPutObjectNotPermitted and some thirty more. Nearly
# every one of those is a configuration fault rather than a transient error,
# which decides the remediation: a broken IAM role or a disabled KMS key is
# fixed once in Terraform, while genuinely lost objects are re-uploaded or swept
# up by S3 Batch Replication. A count alone distinguishes none of that, and S3
# does not retry a failed replication, so the operator must be able to tell.
#
# A queue rather than the operator topic, deliberately. A systemic fault fails
# EVERY eligible object, so the event stream is one message per object and can
# run to thousands. Delivered to the alarm topic that pages a human, that is a
# mail flood arriving alongside the one alarm that actually said something.
#
# Receiving these events requires replication metrics on the rule, which is the
# same flag, so the detection and diagnosis halves cannot be armed apart.
resource "aws_sqs_queue" "replication_failures" {
  count                     = var.enable_replication_alarm ? 1 : 0
  name                      = "${local.prefix}-replication-failures"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue_policy" "replication_failures" {
  count     = var.enable_replication_alarm ? 1 : 0
  queue_url = aws_sqs_queue.replication_failures[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "s3.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.replication_failures[0].arn
      Condition = {
        ArnLike      = { "aws:SourceArn" = "arn:aws:s3:::${local.prefix}-*" }
        StringEquals = { "aws:SourceAccount" = var.aws_account_id }
      }
    }]
  })
}

# A bucket holds one notification configuration, so the snapshots bucket's is
# declared once and carries both what it sends: every event to EventBridge,
# always, where the backup-deletion rule reads it, and failed replications to
# the queue once the replication alarm is on.
resource "aws_s3_bucket_notification" "snapshots_replication_failures" {
  bucket      = aws_s3_bucket.snapshots.id
  eventbridge = true
  depends_on  = [aws_sqs_queue_policy.replication_failures]

  dynamic "queue" {
    for_each = var.enable_replication_alarm ? [1] : []
    content {
      queue_arn = aws_sqs_queue.replication_failures[0].arn
      events    = ["s3:Replication:OperationFailedReplication"]
    }
  }
}

moved {
  from = aws_s3_bucket_notification.snapshots_replication_failures[0]
  to   = aws_s3_bucket_notification.snapshots_replication_failures
}

# ── A backup deleted by hand ─────────────────────────────────────────────────
# Every backup bucket is versioned, so a delete through the API writes a
# delete marker and the backup stays recoverable as a version for its tier's
# noncurrent window; nobody but the operator user can remove the version. That
# window is only worth having if someone learns of the delete inside it, so
# each backup bucket sends its events to EventBridge and a delete made by any
# principal through the API reaches the alarm topic in the bucket's region.
# Lifecycle expiry deletes under its own reason and is not matched, so the
# rules stay quiet on an ordinary day.
# Parity: production only: aws_s3_bucket_notification.dr_events
resource "aws_s3_bucket_notification" "routine_dr_events" {
  provider    = aws.us_west_2
  bucket      = aws_s3_bucket.routine_dr.id
  eventbridge = true
}

resource "aws_cloudwatch_event_rule" "backup_deleted" {
  name        = "${local.prefix}-backup-deleted"
  description = "A database backup deleted through the API, not by lifecycle expiry, delivered to the alarm topic"

  event_pattern = jsonencode({
    source        = ["aws.s3"]
    "detail-type" = ["Object Deleted"]
    detail = {
      bucket = { name = [aws_s3_bucket.snapshots.bucket] }
      reason = ["DeleteObject"]
    }
  })
}

resource "aws_cloudwatch_event_target" "backup_deleted_to_alarms" {
  rule      = aws_cloudwatch_event_rule.backup_deleted.name
  target_id = "alarms-topic"
  arn       = aws_sns_topic.alarms.arn
}

resource "aws_cloudwatch_event_rule" "backup_deleted_us_west_2" {
  provider    = aws.us_west_2
  name        = "${local.prefix}-backup-deleted-usw2"
  description = "A database backup deleted through the API in the backup region, not by lifecycle expiry, delivered to that region's alarm topic"

  # Parity: differs: aws_cloudwatch_event_rule.backup_deleted_us_west_2 event_pattern: staging has no locked DR bucket, only the routine copy
  event_pattern = jsonencode({
    source        = ["aws.s3"]
    "detail-type" = ["Object Deleted"]
    detail = {
      bucket = { name = [aws_s3_bucket.routine_dr.bucket] }
      reason = ["DeleteObject"]
    }
  })
}

resource "aws_cloudwatch_event_target" "backup_deleted_us_west_2_to_alarms" {
  provider  = aws.us_west_2
  rule      = aws_cloudwatch_event_rule.backup_deleted_us_west_2.name
  target_id = "alarms-topic"
  arn       = aws_sns_topic.alarms_us_west_2.arn
}

# A bucket holds one notification configuration, so the media bucket's is
# declared once and carries both what it sends: every event to EventBridge,
# always, where the mass-delete rule reads it, and failed replications to the
# queue once the replication alarm is on.
resource "aws_s3_bucket_notification" "media_replication_failures" {
  bucket      = aws_s3_bucket.media.id
  eventbridge = true
  depends_on  = [aws_sqs_queue_policy.replication_failures]

  dynamic "queue" {
    for_each = var.enable_replication_alarm ? [1] : []
    content {
      queue_arn = aws_sqs_queue.replication_failures[0].arn
      events    = ["s3:Replication:OperationFailedReplication"]
    }
  }
}

moved {
  from = aws_s3_bucket_notification.media_replication_failures[0]
  to   = aws_s3_bucket_notification.media_replication_failures
}

# ── Member media deleted in bulk ─────────────────────────────────────────────
# A deleted photo stays recoverable as a superseded version for 30 days, and
# that window is only worth having if someone learns of a mass delete inside
# it. Members and erasure delete photos every day, so a single delete is not
# news; the count is. The rule matches each object deleted through the API,
# leaving out lifecycle expiry and the pending upload area, whose sources the
# transcode worker deletes as routine, and the alarm counts the matches. A
# multi-object delete still counts once per object, because S3 sends one event
# per key.
resource "aws_cloudwatch_event_rule" "media_deleted" {
  name        = "${local.prefix}-media-deleted"
  description = "A member media object deleted through the API, outside the pending upload area; counted by the mass-delete alarm"

  event_pattern = jsonencode({
    source        = ["aws.s3"]
    "detail-type" = ["Object Deleted"]
    detail = {
      bucket = { name = [aws_s3_bucket.media.bucket] }
      reason = ["DeleteObject"]
      object = { key = [{ "anything-but" = { prefix = "pending/" } }] }
    }
  })
}

resource "aws_cloudwatch_metric_alarm" "media_mass_delete" {
  alarm_name          = "${local.prefix}-media-mass-delete"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "MatchedEvents"
  namespace           = "AWS/Events"
  dimensions          = { RuleName = aws_cloudwatch_event_rule.media_deleted.name }
  period              = 300
  statistic           = "Sum"
  threshold           = var.media_delete_alarm_threshold
  treat_missing_data  = "notBreaching"
  alarm_description   = "More member media objects deleted in five minutes than ordinary use explains; each stays recoverable as a version for 30 days"
  alarm_actions       = local.critical_alarm_actions
  ok_actions          = local.critical_alarm_actions
}

resource "aws_s3_bucket_notification" "archive_replication_failures" {
  count      = var.enable_replication_alarm && var.enable_archive ? 1 : 0
  bucket     = aws_s3_bucket.archive[0].id
  depends_on = [aws_sqs_queue_policy.replication_failures]

  queue {
    queue_arn = aws_sqs_queue.replication_failures[0].arn
    events    = ["s3:Replication:OperationFailedReplication"]
  }
}

resource "aws_cloudwatch_metric_alarm" "replication_failed" {
  for_each            = local.replicated_buckets
  alarm_name          = "${local.prefix}-${each.key}-replication-failed"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "OperationsFailedReplication"
  namespace           = "AWS/S3"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  treat_missing_data  = "notBreaching" # no operations is the normal quiet state
  alarm_description   = "S3 replication failed for one or more ${each.key} objects; they will not retry on their own"
  alarm_actions       = local.critical_alarm_actions
  ok_actions          = local.critical_alarm_actions

  dimensions = {
    SourceBucket      = each.value.source
    DestinationBucket = each.value.destination
    RuleId            = each.value.rule
  }
}

# S3 publishes the pending-operations metric in the destination bucket's
# region, not the source's (only the failed-operations count is published at
# the source). This alarm therefore lives in the backup region and notifies its
# alarm topic, which feeds the same mailbox and the admin dashboard queue;
# created in the source region it would watch a metric that never arrives.
resource "aws_cloudwatch_metric_alarm" "replication_backlog_us_west_2" {
  provider            = aws.us_west_2
  for_each            = local.replicated_buckets
  alarm_name          = "${local.prefix}-${each.key}-replication-backlog"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3 # sustained, not a momentary queue behind a burst
  metric_name         = "OperationsPendingReplication"
  namespace           = "AWS/S3"
  period              = 900
  # The lowest count in each window, not the highest: a backup lands every few
  # minutes and waits about a minute to copy, so the highest count is 1 in
  # nearly every window on a healthy copy. Only a queue that never empties
  # keeps the lowest count above zero.
  statistic          = "Minimum"
  threshold          = 0
  treat_missing_data = "notBreaching"
  alarm_description  = "S3 replication for ${each.key} has been backlogged for 45 minutes; the DR copy is behind"
  alarm_actions      = [aws_sns_topic.alarms_us_west_2.arn]
  ok_actions         = [aws_sns_topic.alarms_us_west_2.arn]

  dimensions = {
    SourceBucket      = each.value.source
    DestinationBucket = each.value.destination
    RuleId            = each.value.rule
  }
}

# The routine copy falling behind, declared as production declares it so the
# alarm is proved here first. Replication Time Control states 99.9 percent of
# objects within 15 minutes, so a latency of 15 minutes is where that promise is
# broken and a regional loss would cost more than the backup window. In the
# backup region, where S3 publishes the latency metric. Missing data keeps the
# alarm's state, as AWS advises for replication metrics.
resource "aws_cloudwatch_metric_alarm" "snapshot_routine_replication_latency_us_west_2" {
  provider            = aws.us_west_2
  count               = var.enable_replication_alarm ? 1 : 0
  alarm_name          = "${local.prefix}-snapshots-routine-replication-latency"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "ReplicationLatency"
  namespace           = "AWS/S3"
  period              = 300
  statistic           = "Maximum"
  threshold           = 900 # seconds: the 15 minutes Replication Time Control promises
  treat_missing_data  = "ignore"
  alarm_description   = "The five-minute database backups are reaching the DR region 15 or more minutes late, so a regional loss would cost more than the backup window. Check the snapshot bucket's routine replication rule."
  alarm_actions       = [aws_sns_topic.alarms_us_west_2.arn]
  ok_actions          = [aws_sns_topic.alarms_us_west_2.arn]

  dimensions = {
    SourceBucket      = aws_s3_bucket.snapshots.id
    DestinationBucket = aws_s3_bucket.routine_dr.id
    RuleId            = "replicate-routine-stream-to-routine-dr"
  }
}

# Parity: differs: aws_cloudwatch_metric_alarm.cloudfront_5xx count: the cutover notice is production's alone; the alarm is off while the notice holds the site, proved on production at the cutover
resource "aws_cloudwatch_metric_alarm" "cloudfront_5xx" {
  count               = var.enable_cloudfront ? 1 : 0
  alarm_name          = "${local.prefix}-cloudfront-5xx"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "5xxErrorRate"
  namespace           = "AWS/CloudFront"
  period              = 60
  statistic           = "Average"
  threshold           = 5 # Alert if >5% 5xx rate
  # CloudFront publishes no error rate for a minute with no requests, so a
  # missing minute is an idle one. Treating it as normal keeps the alarm in OK
  # instead of cycling through insufficient data, where every return to OK
  # would publish a notice.
  treat_missing_data = "notBreaching"
  alarm_description  = "CloudFront 5xx error rate above 5%"
  alarm_actions      = local.critical_alarm_actions
  # Published on the way back to normal as well, so the alarm the platform
  # recorded can actually clear rather than sitting open for ever.
  ok_actions = local.critical_alarm_actions

  dimensions = {
    DistributionId = aws_cloudfront_distribution.main[0].id
    Region         = "Global"
  }
}

# ── Outbox backlog ────────────────────────────────────────────────────────────
# The worker logs a structured `outbox.depth` line at warn when the depth is
# above this alarm's threshold (OUTBOX_BACKLOG_ALARM_DEPTH in the worker; move
# the two together); the filter turns $.depth into the OutboxDepth metric. A
# sustained backlog means SES is failing, sending is paused, or a large bulk
# send is still draining, while members wait for verify links. A stopped worker
# writes no line, so it raises the missed-run alarm below instead.

resource "aws_cloudwatch_log_metric_filter" "outbox_depth" {
  name           = "${local.prefix}-outbox-depth"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"outbox.depth\" }"
  metric_transformation {
    namespace     = "Footbag/${var.environment}"
    name          = "OutboxDepth"
    value         = "$.depth"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "outbox_backlog" {
  alarm_name          = "${local.prefix}-outbox-backlog"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "OutboxDepth"
  namespace           = "Footbag/${var.environment}"
  period              = 300
  statistic           = "Maximum"
  threshold           = 50
  treat_missing_data  = "notBreaching"
  alarm_description   = "Email outbox backlog above 50 for 15+ minutes (SES failing, sending paused, or a large bulk send still draining)"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

# ── Scheduled-job heartbeat (missed-run alarm) ────────────────────────────────
# The worker's scheduler writes one `jobs.heartbeat` line at warn on every
# five-minute tick, carrying the count of overdue jobs; the filter turns $.overdue
# into the JobsOverdue metric. The filter has no default value on purpose: a tick
# that writes no line leaves the metric missing, and missing data breaches, so one
# alarm catches both a job that stopped running and a worker that died.

resource "aws_cloudwatch_log_metric_filter" "jobs_heartbeat" {
  count          = var.enable_jobs_heartbeat_alarm ? 1 : 0
  name           = "${local.prefix}-jobs-heartbeat"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"jobs.heartbeat\" }"
  metric_transformation {
    namespace = "Footbag/${var.environment}"
    name      = "JobsOverdue"
    value     = "$.overdue"
  }
}

resource "aws_cloudwatch_metric_alarm" "jobs_missed_run" {
  count               = var.enable_jobs_heartbeat_alarm ? 1 : 0
  alarm_name          = "${local.prefix}-jobs-missed-run"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "JobsOverdue"
  namespace           = "Footbag/${var.environment}"
  period              = 300
  statistic           = "Maximum"
  threshold           = 0
  treat_missing_data  = "breaching"
  alarm_description   = "A scheduled job is overdue, or the worker stopped writing its heartbeat, for 15+ minutes"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

# ── Payment webhook delivery ──────────────────────────────────────────────────
# Three webhook failure paths log webhook.delivery_failed at warn: a rejected
# signature (reason=signature) and a recoverable processing failure the
# provider should retry (reason=recoverable), both answering 400 and neither
# reaching logger.error, so the blanket AppErrorCount alarm does not cover
# them; and an unexpected failure (reason=error), answering 500, which also
# logs at error.
# The failure this exists for is a signing secret rotated on one side only,
# which makes every delivery fail while staying invisible until the provider
# disables the endpoint days later. An occasional failure is normal, and one
# recurring signup can log three when its events arrive out of order; a
# sustained run is not. A request with no signature logs reason=signature too,
# so check the provider's own delivery list to confirm a secret mismatch.

resource "aws_cloudwatch_log_metric_filter" "webhook_delivery_failures" {
  name           = "${local.prefix}-webhook-delivery-failures"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"webhook.delivery_failed\" }"
  metric_transformation {
    namespace     = "Footbag/${var.environment}"
    name          = "WebhookDeliveryFailures"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "webhook_delivery_failures" {
  alarm_name          = "${local.prefix}-webhook-delivery-failures"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "WebhookDeliveryFailures"
  namespace           = "Footbag/${var.environment}"
  # A day rather than minutes: payments are few and the provider spaces its
  # retries over hours, so only a long window collects the failures of a single
  # payment. The alarm therefore clears up to a day after the last failures.
  period             = 86400
  statistic          = "Sum"
  threshold          = 3
  treat_missing_data = "notBreaching"
  alarm_description  = "More than three payment notices from Stripe could not be processed in 24 hours. Some payments may not show on the site yet. For the system administrator: check the reason field on the failed webhook deliveries (signature = secret mismatch or an unsigned request, recoverable = processing, error = unexpected failure)"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# ── Human-verification outage ─────────────────────────────────────────────────
# When the captcha verifier cannot answer (its secret unreadable, Cloudflare
# erroring or unreachable) every sign-in, registration, verify-email resend and
# password-reset form is refused with a retry-later page, and the app logs
# captcha.unavailable at warn, which the blanket AppErrorCount alarm does not
# see. One line is enough to alarm: no visitor can sign in while it lasts. The
# cause field on the logged line names which part failed. Staging runs the stub,
# whose unavailable sentinel token drives this alarm for the staging proof.

resource "aws_cloudwatch_log_metric_filter" "captcha_unavailable" {
  name           = "${local.prefix}-captcha-unavailable"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"captcha.unavailable\" }"
  metric_transformation {
    namespace     = "Footbag/${var.environment}"
    name          = "CaptchaUnavailable"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "captcha_unavailable" {
  alarm_name          = "${local.prefix}-captcha-unavailable"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "CaptchaUnavailable"
  namespace           = "Footbag/${var.environment}"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_description   = "The check that a visitor is a person is not answering, so the sign-in forms are refusing visitors. For the system administrator: check the cause field on captcha.unavailable in the app log."
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

# ── SES reputation ────────────────────────────────────────────────────────────
# Account-level bounce/complaint rates. SES advises staying below 2% bounce /
# 0.1% complaint, reviews an account well above that, and can then pause its
# sending; both alarms fire at the rates that stop bulk mail by default.

resource "aws_cloudwatch_metric_alarm" "ses_bounce_rate" {
  alarm_name          = "${local.prefix}-ses-bounce-rate"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Reputation.BounceRate"
  namespace           = "AWS/SES"
  period              = 3600
  statistic           = "Average"
  threshold           = 0.05
  treat_missing_data  = "notBreaching"
  alarm_description   = "SES account bounce rate above 5% (SES pauses sending near 10%)"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "ses_complaint_rate" {
  alarm_name          = "${local.prefix}-ses-complaint-rate"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Reputation.ComplaintRate"
  namespace           = "AWS/SES"
  period              = 3600
  statistic           = "Average"
  threshold           = 0.0025
  treat_missing_data  = "notBreaching"
  alarm_description   = "SES account complaint rate above 0.25% (SES pauses sending near 0.5%)"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

# ── Origin latency ────────────────────────────────────────────────────────────
# Gated on enable_cloudfront like the rest of staging's CloudFront wiring;
# OriginLatency requires the per-distribution additional-metrics subscription.

resource "aws_cloudfront_monitoring_subscription" "main" {
  count           = var.enable_cloudfront ? 1 : 0
  distribution_id = aws_cloudfront_distribution.main[0].id
  monitoring_subscription {
    realtime_metrics_subscription_config {
      realtime_metrics_subscription_status = "Enabled"
    }
  }
}

# Calibrated 2026-09-13 against a measured staging baseline, and set to the
# warning-level latency target the design decisions already state. The staging
# load check ran twenty minutes at five concurrent clients, 8,156 requests, no
# errors, and its worst five-minute p95 origin latency was 1,414 ms. Seven days
# of idle traffic on the same distribution were worse than the loaded run,
# peaking at 2,770 ms on cold caches, but never produced two adjacent
# five-minute periods above 2,000 ms. Two periods rather than one because a
# single-period alarm would have fired twelve times in that week.
#
# A period counts only when it carried at least ten origin requests. On a quiet
# distribution the p95 of one or two requests is simply those requests' own
# latency, and the alarm's sliding window skips periods with no data, so two
# lone slow requests far apart would otherwise read as two breaching periods in
# a row. The sample count of the same metric is the period's origin request
# count, and a quieter period evaluates as 0, below the threshold. Ten sits
# between what idle staging produced when it fired falsely (one to four requests
# a period) and the genuinely slow spells it should report (fourteen and up).
resource "aws_cloudwatch_metric_alarm" "origin_latency" {
  count               = var.enable_cloudfront ? 1 : 0
  alarm_name          = "${local.prefix}-origin-latency"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  threshold           = 2000
  treat_missing_data  = "notBreaching"
  alarm_description   = "CloudFront p95 origin latency above 2s for 10+ minutes"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  metric_query {
    id          = "busy_latency"
    expression  = "IF(requests >= 10, latency, 0)"
    label       = "p95 origin latency in periods with at least 10 origin requests"
    return_data = true
  }

  metric_query {
    id = "latency"
    metric {
      metric_name = "OriginLatency"
      namespace   = "AWS/CloudFront"
      period      = 300
      stat        = "p95"
      dimensions = {
        DistributionId = aws_cloudfront_distribution.main[0].id
        Region         = "Global"
      }
    }
  }

  metric_query {
    id = "requests"
    metric {
      metric_name = "OriginLatency"
      namespace   = "AWS/CloudFront"
      period      = 300
      stat        = "SampleCount"
      dimensions = {
        DistributionId = aws_cloudfront_distribution.main[0].id
        Region         = "Global"
      }
    }
  }
}

# ── Origin spike ──────────────────────────────────────────────────────────────
# The fourth leg of the edge posture the design decisions name, alongside
# Shield Standard, Turnstile at the form boundary and in-process rate limiting.
# This alarm tells an operator that origin request volume spiked.
#
# Requests rather than a derived origin-request count, because CloudFront
# publishes no origin-request metric, and because this is the metric AWS's own
# DDoS-resiliency guidance names for request-volume alarms. It
# counts viewer requests at the edge, a superset of what reaches the origin, but
# every HTML behaviour on this distribution uses CachingDisabled, so the page
# traffic in it is origin traffic; the overcount is cached static and media
# assets, and it errs towards firing early rather than late.
#
# The number: the staging load check drove 397 requests a minute at five
# concurrent readers, 8,156 requests over twenty minutes with no errors, which is
# the highest rate anything has legitimately asked of this platform. 1,000 a
# minute is two and a half times that, so the supported staging load run cannot
# trip it, and neither can a launch-day readership for an association this size.
# Two five-minute periods rather than one so a crawler pass or a link
# aggregator's burst does not fire it, and the same shape as the origin-latency
# alarm above, which is also the statistic and period scripts/load-check.sh
# reads back. The threshold is deliberately identical in both environments: the
# load check runs against staging, and a number it can trip is a number that
# teaches the operator to ignore the alarm.
resource "aws_cloudwatch_metric_alarm" "origin_spike" {
  count               = var.enable_cloudfront ? 1 : 0
  alarm_name          = "${local.prefix}-origin-spike"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "Requests"
  namespace           = "AWS/CloudFront"
  period              = 300
  statistic           = "Sum"
  threshold           = 5000
  treat_missing_data  = "notBreaching"
  alarm_description   = "CloudFront serving over 1,000 requests/minute for 10+ minutes (sustained traffic flood)"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  dimensions = {
    DistributionId = aws_cloudfront_distribution.main[0].id
    Region         = "Global"
  }
}

# The successful-sign-in count, the metric production's zero-logins cutover
# alarm reads. Declared here too, so a staging sign-in proves the filter matches
# the line the login controller writes before production's cutover depends on it.
resource "aws_cloudwatch_log_metric_filter" "login_success" {
  name           = "${local.prefix}-login-success"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"auth.login_success\" }"
  metric_transformation {
    namespace     = "Footbag/${var.environment}"
    name          = "LoginSuccessCount"
    value         = "1"
    default_value = "0"
  }
}

# The archive's own certificate renews the same way and can fail the same way,
# and members reach the archive only while it is valid, so it is watched like
# the platform's.
resource "aws_cloudwatch_metric_alarm" "acm_archive_cert_expiry" {
  # Follows the archive certificate, which exists only with the archive's
  # custom domain, for the same reason the platform's alarm follows its own.
  count               = var.enable_archive_custom_domain ? 1 : 0
  provider            = aws.us_east_1
  alarm_name          = "${local.prefix}-acm-archive-cert-expiry"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 1
  metric_name         = "DaysToExpiry"
  namespace           = "AWS/CertificateManager"
  period              = 86400
  statistic           = "Minimum"
  threshold           = 30
  treat_missing_data  = "notBreaching"
  alarm_description   = "archive.footbag.org certificate expires in under 30 days (ACM auto-renewal is failing)"
  alarm_actions       = local.critical_alarm_actions
  ok_actions          = local.critical_alarm_actions

  dimensions = {
    CertificateArn = aws_acm_certificate.archive[0].arn
  }

  lifecycle {
    precondition {
      condition     = var.aws_region == "us-east-1"
      error_message = "The archive certificate-expiry alarm publishes to the primary region's alarm topic, which must be in us-east-1 with it."
    }
  }
}

# ── Production-only monitoring, intentionally absent here ─────────────────────
# These monitoring resources exist in production and not in staging, by design,
# so this divergence is asserted rather than silent:
#   - the zero-logins cutover alarm: it watches the production DNS-cutover
#     window for a login blackout; staging has no cutover. Its metric filter is
#     declared above, so the count it reads is proved on staging, and the alarm
#     is forced in the production sitting.
#   - the platform's ACM certificate-expiry alarm: staging serves on its default
#     CloudFront name, so production's certificate is not here. The alarm is
#     proved by the production pass that creates it, after the zone move.
#   - the account's estimated-charges alarm and the monthly budget: billing is
#     account-wide and both environments share one account, so one alarm, on
#     production's topic, and one budget, mailing the same addresses, cover
#     both. The alarm's notice path is proved by scripts/send-test-alarm.sh in
#     the production sitting.
# Parity: production only: aws_cloudwatch_metric_alarm.cutover_zero_logins
# Parity: production only: aws_cloudwatch_metric_alarm.acm_cert_expiry
# Parity: production only: aws_cloudwatch_metric_alarm.estimated_charges
# Parity: production only: aws_budgets_budget.monthly_cost
#
# The trail-derived security and audit alarms, the break-glass host-access
# alarm among them, are also declared in production only: the trail is
# account-global and production's alarms read its log group, so a call made
# against staging raises them there. The trail itself, its bucket and log
# group, and the role that delivers to the log group are production's for the
# same reason. Each is proved before go-live as scripts/lib/alarm-proofs.tsv
# records: break-glass by scripts/host-break-glass.sh --drill --target staging,
# and the audit alarms by scripts/prove-audit-alarms.sh, whose triggers are
# staging-named calls; the root-account, SSM-denied, KMS-error,
# console-auth-failure, console-without-MFA and host-key alarms by
# scripts/send-test-alarm.sh in the production sitting, because their real
# triggers may not be made.
#
# The alarm topic holding no customer key, with its policy and subscriptions,
# serves only two of those trail-derived alarms, so it is production's too and
# is proved with them.
# Parity: production only: aws_sns_topic.alarms_keyless, aws_sns_topic_policy.alarms_keyless
# Parity: production only: aws_sns_topic_subscription.alarm_email_keyless, aws_sns_topic_subscription.alarm_ops_alert_keyless
# Parity: production only: aws_cloudtrail.main, aws_cloudwatch_log_group.cloudtrail
# Parity: production only: aws_iam_role.cloudtrail_logs, aws_iam_role_policy.cloudtrail_logs
# Parity: production only: aws_s3_bucket.cloudtrail, aws_s3_bucket_policy.cloudtrail
# Parity: production only: aws_s3_bucket_public_access_block.cloudtrail
# Parity: production only: aws_s3_bucket_versioning.cloudtrail
# Parity: production only: aws_s3_bucket_server_side_encryption_configuration.cloudtrail
# Parity: production only: aws_s3_bucket_lifecycle_configuration.cloudtrail
# Parity: production only: Sid AWSCloudTrailAclCheck, Sid AWSCloudTrailWrite, Sid DenyObjectDeletion
# Parity: production only: aws_cloudwatch_log_metric_filter.root_account_used
# Parity: production only: aws_cloudwatch_metric_alarm.root_account_used
# Parity: production only: aws_cloudwatch_log_metric_filter.break_glass_host_access
# Parity: production only: aws_cloudwatch_metric_alarm.break_glass_host_access
# Parity: production only: aws_cloudwatch_log_metric_filter.ssm_access_denied
# Parity: production only: aws_cloudwatch_metric_alarm.ssm_access_denied
# Parity: production only: aws_cloudwatch_log_metric_filter.kms_errors
# Parity: production only: aws_cloudwatch_metric_alarm.kms_errors
# Parity: production only: aws_cloudwatch_log_metric_filter.console_auth_failure
# Parity: production only: aws_cloudwatch_metric_alarm.console_auth_failure
# Parity: production only: aws_cloudwatch_log_metric_filter.audit, aws_cloudwatch_metric_alarm.audit
# Parity: production only: aws_cloudwatch_log_metric_filter.host_key_off_host
# Parity: production only: aws_cloudwatch_metric_alarm.host_key_off_host
# The exceptions are the two backup alarms, backup-protection-changed and
# backup-access-changed,
# which name production's backup buckets and their sources only: staging's
# buckets hold rebuildable test data, and every staging apply that touches
# them would otherwise raise them. prove-audit-alarms.sh proves them by
# re-setting production's media backup bucket's versioning to the Enabled it
# already reads and its public access block to the four blocks it already
# reads.

# ── Dashboard ─────────────────────────────────────────────────────────────────

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = local.prefix

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "CloudFront Error Rates"
          region = "us-east-1"
          metrics = [
            ["AWS/CloudFront", "4xxErrorRate", "DistributionId", var.enable_cloudfront ? aws_cloudfront_distribution.main[0].id : "CLOUDFRONT-NOT-YET-ENABLED", "Region", "Global"],
            ["AWS/CloudFront", "5xxErrorRate", "DistributionId", var.enable_cloudfront ? aws_cloudfront_distribution.main[0].id : "CLOUDFRONT-NOT-YET-ENABLED", "Region", "Global"]
          ]
          period = 60
          view   = "timeSeries"
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "DB Backup Age"
          region = var.aws_region
          metrics = [
            ["Footbag/${var.environment}", "BackupAgeMinutes"]
          ]
          period = 300
          view   = "timeSeries"
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "CPU utilization (active %)"
          region = var.aws_region
          metrics = [
            [local.cwagent_namespace, "cpu_usage_active", "cpu", "cpu-total"]
          ]
          period = 60
          view   = "timeSeries"
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "Memory used %"
          region = var.aws_region
          metrics = [
            [local.cwagent_namespace, "mem_used_percent"]
          ]
          period = 60
          view   = "timeSeries"
        }
      },
      {
        type   = "metric"
        width  = 12
        height = 6
        properties = {
          title  = "Root disk used %"
          region = var.aws_region
          metrics = [
            [local.cwagent_namespace, "disk_used_percent", "path", "/", "fstype", "xfs"]
          ]
          period = 60
          view   = "timeSeries"
        }
      }
    ]
  })
}

# A notification that reached its dead-letter queue is one the platform never
# recorded: a bounce that leaves a dead mailbox looking deliverable, or an alarm
# nobody sees. The queue holds it for two weeks, which is only useful if someone
# is told it is there, so each dead-letter queue is watched. One message is worth
# waking on: these queues are empty in normal operation, so any depth at all is
# the signal.
resource "aws_cloudwatch_metric_alarm" "ses_feedback_feed_dlq_depth" {
  count               = var.enable_feed_queues ? 1 : 0
  alarm_name          = "${local.prefix}-ses-feedback-feed-dlq"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 300
  statistic           = "Maximum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_description   = "A bounce or complaint notification could not be processed and is held in the dead-letter queue; until it is handled the platform's record of which mailboxes are dead is incomplete"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  dimensions = {
    QueueName = aws_sqs_queue.ses_feedback_feed_dlq[0].name
  }
}

resource "aws_cloudwatch_metric_alarm" "alarm_feed_dlq_depth" {
  count               = var.enable_feed_queues ? 1 : 0
  alarm_name          = "${local.prefix}-alarm-feed-dlq"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 300
  statistic           = "Maximum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_description   = "An alarm notification could not be processed and is held in the dead-letter queue, so it never reached the administrator surface; the operator mailbox still received it"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  dimensions = {
    QueueName = aws_sqs_queue.alarm_feed_dlq[0].name
  }
}

# The feed itself falling behind. A worker that has stopped polling leaves
# notifications waiting rather than losing them, which is the whole point of the
# queue, but it is still a failure: bounces stop being recorded and alarms stop
# reaching the administrator surface while everything else looks healthy. Fifteen
# minutes of unread age is well past any deploy.
resource "aws_cloudwatch_metric_alarm" "ses_feedback_feed_age" {
  count               = var.enable_feed_queues ? 1 : 0
  alarm_name          = "${local.prefix}-ses-feedback-feed-age"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "ApproximateAgeOfOldestMessage"
  namespace           = "AWS/SQS"
  period              = 300
  statistic           = "Maximum"
  threshold           = 900
  treat_missing_data  = "notBreaching"
  alarm_description   = "Bounce and complaint notifications are waiting unread, so the worker is not polling the feed"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  dimensions = {
    QueueName = aws_sqs_queue.ses_feedback_feed[0].name
  }
}
