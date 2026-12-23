# =============================================================================
# Container, host-warning, refusal-volume, edge-function and availability
# alarms. Mirrors production, which carries the reasoning; the differences are
# asserted beside each one with how production's behaviour is proved.
#
# Two severities. A warning publishes to the main alarm topic, which the
# account mailbox and the admin console receive. A critical alarm publishes to
# the critical topic as well, which the watch group receives too.
#
# The account's alternate contacts are an account-wide setting on production's
# working path, so they are declared in the production tree only; an apply of
# that tree sets them, and AWS's next billing, operations or security notice to
# the account proves them.
#
# The alarms on this host's two IAM user keys being used away from the host are
# declared in the production tree, beside the account-wide trail whose log group
# they read. Their real trigger is a host credential used away from its host,
# which no proof may make, so they are proved by notification: their state is
# set by scripts/send-test-alarm.sh in the production sitting.
# =============================================================================

# Parity: differs: variable.enable_container_alarms description: each tree's prose describes its own environment
variable "enable_container_alarms" {
  description = <<-EOT
    Set to true only once the container monitor's readings have arrived for a
    few minutes: a deploy carrying it has run, its first reading succeeded, and
    container_monitor_heartbeat shows datapoints in the CWAgent/staging namespace.
    scripts/set-terraform-gate.sh checks that before it flips this. The
    heartbeat alarm treats missing data as breaching, so enabling earlier raises
    it on apply.
  EOT
  type        = bool
  default     = false
}

variable "enable_burst_alarm" {
  description = <<-EOT
    Set to true only once the host's burst monitor is publishing: a deploy
    carrying it has installed its timer, an apply has created the instance-name
    parameter and the read grant it needs, and BurstCapacityPercentage shows
    datapoints in Footbag/{environment}. scripts/set-terraform-gate.sh checks
    the metric before it flips this. Enabling earlier creates an alarm watching
    nothing, which sits in insufficient data and raises that warning.
  EOT
  type        = bool
  default     = false
}

# Parity: differs: variable.rate_limit_refusal_alarm_threshold description: each tree's prose describes its own environment
variable "rate_limit_refusal_alarm_threshold" {
  description = "Rate-limit refusals in 15 minutes above which the refusal-volume warning fires. Production's figure is set from what staging shows under ordinary use."
  type        = number
  default     = 50
}

locals {
  # Every container is watched for crashes and health. Staging leaves the image
  # worker out of the memory and out-of-memory alarms: its limit is scaled down
  # to the small host, where an out-of-memory kill on a large photo is expected
  # and contained (docker-compose.prod.yml, the image service). Production
  # watches all four, and its image memory alarms are proved on production by
  # firing them with scripts/send-test-alarm.sh in the production sitting.
  # Parity: differs: local.container_memory_services value: staging's scaled-down image worker is left out of the memory alarms; production's are proved by scripts/send-test-alarm.sh in the production sitting
  container_services        = ["nginx", "web", "worker", "image"]
  container_memory_services = ["nginx", "web", "worker"]
}

# ── Containers ──────────────────────────────────────────────────────────────

resource "aws_cloudwatch_metric_alarm" "container_memory_warning" {
  for_each                  = var.enable_container_alarms ? toset(local.container_memory_services) : toset([])
  alarm_name                = "${local.prefix}-container-memory-warning-${each.key}"
  comparison_operator       = "GreaterThanOrEqualToThreshold"
  evaluation_periods        = 10
  metric_name               = "container_memory_percent"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Maximum"
  threshold                 = 80
  treat_missing_data        = "notBreaching"
  alarm_description         = "The ${each.key} container's working-set memory has been at or above 80% of its limit for 10 minutes."
  alarm_actions             = local.warning_alarm_actions
  ok_actions                = local.warning_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    container = each.key
  }
}

resource "aws_cloudwatch_metric_alarm" "container_memory_critical" {
  for_each                  = var.enable_container_alarms ? toset(local.container_memory_services) : toset([])
  alarm_name                = "${local.prefix}-container-memory-critical-${each.key}"
  comparison_operator       = "GreaterThanOrEqualToThreshold"
  evaluation_periods        = 3
  metric_name               = "container_memory_percent"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Maximum"
  threshold                 = 90
  treat_missing_data        = "notBreaching"
  alarm_description         = "The ${each.key} container's working-set memory has been at or above 90% of its limit for 3 minutes; it is close to being killed for memory."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    container = each.key
  }
}

resource "aws_cloudwatch_metric_alarm" "container_oom_kills" {
  for_each                  = var.enable_container_alarms ? toset(local.container_memory_services) : toset([])
  alarm_name                = "${local.prefix}-container-oom-${each.key}"
  comparison_operator       = "GreaterThanOrEqualToThreshold"
  evaluation_periods        = 1
  metric_name               = "container_oom_kills"
  namespace                 = local.cwagent_namespace
  period                    = 300
  statistic                 = "Sum"
  threshold                 = 1
  treat_missing_data        = "notBreaching"
  alarm_description         = "The kernel killed the ${each.key} container for exceeding its memory limit in the last 5 minutes; Docker restarted it."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    container = each.key
  }
}

resource "aws_cloudwatch_metric_alarm" "container_crashes" {
  for_each                  = var.enable_container_alarms ? toset(local.container_services) : toset([])
  alarm_name                = "${local.prefix}-container-crash-${each.key}"
  comparison_operator       = "GreaterThanOrEqualToThreshold"
  evaluation_periods        = 1
  metric_name               = "container_crashes"
  namespace                 = local.cwagent_namespace
  period                    = 300
  statistic                 = "Sum"
  threshold                 = 1
  treat_missing_data        = "notBreaching"
  alarm_description         = "The ${each.key} container exited with an error in the last 5 minutes; Docker restarted it."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    container = each.key
  }
}

resource "aws_cloudwatch_metric_alarm" "container_unhealthy" {
  for_each                  = var.enable_container_alarms ? toset(local.container_services) : toset([])
  alarm_name                = "${local.prefix}-container-unhealthy-${each.key}"
  comparison_operator       = "GreaterThanOrEqualToThreshold"
  evaluation_periods        = 3
  metric_name               = "container_unhealthy"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Maximum"
  threshold                 = 1
  treat_missing_data        = "notBreaching"
  alarm_description         = "The ${each.key} container has not been running and healthy for 3 minutes: absent, restarting, stopped, or failing its healthcheck."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    container = each.key
  }
}

resource "aws_cloudwatch_metric_alarm" "container_monitor_heartbeat" {
  count                     = var.enable_container_alarms ? 1 : 0
  alarm_name                = "${local.prefix}-container-monitor-heartbeat"
  comparison_operator       = "LessThanThreshold"
  evaluation_periods        = 5
  metric_name               = "container_monitor_heartbeat"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Sum"
  threshold                 = 1
  treat_missing_data        = "breaching"
  alarm_description         = "No container monitor reading for 5 minutes: the per-container alarms are blind until it returns."
  alarm_actions             = local.warning_alarm_actions
  ok_actions                = local.warning_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions
}

# ── Host warning tier ───────────────────────────────────────────────────────

resource "aws_cloudwatch_metric_alarm" "high_cpu_warning" {
  count                     = var.enable_cwagent_alarms ? 1 : 0
  alarm_name                = "${local.prefix}-high-cpu-warning"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 10
  metric_name               = "cpu_usage_active"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Average"
  threshold                 = 80
  treat_missing_data        = "missing"
  alarm_description         = "CPU utilization above 80% for 10 consecutive minutes"
  alarm_actions             = local.warning_alarm_actions
  ok_actions                = local.warning_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    cpu = "cpu-total"
  }
}

resource "aws_cloudwatch_metric_alarm" "high_memory_warning" {
  count                     = var.enable_cwagent_alarms ? 1 : 0
  alarm_name                = "${local.prefix}-high-memory-warning"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 10
  metric_name               = "mem_used_percent"
  namespace                 = local.cwagent_namespace
  period                    = 60
  statistic                 = "Average"
  threshold                 = 80
  treat_missing_data        = "missing"
  alarm_description         = "Memory utilization above 80% for 10 consecutive minutes"
  alarm_actions             = local.warning_alarm_actions
  ok_actions                = local.warning_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions
}

# ── Host CPU burst capacity ─────────────────────────────────────────────────
# A Lightsail host runs at its baseline CPU once its burst allowance is spent,
# where pages slow and heavy jobs crawl and time out. Lightsail reports the
# allowance only through its own API, so the host's burst monitor
# (scripts/burst-monitor.sh) republishes it here every five minutes, at the
# grain Lightsail reports. A warning, not a page: a spent allowance degrades the
# site rather than stopping it, and it refills while the host idles. The
# threshold warns well before the allowance reaches zero, leaving time to hold
# back a heavy step; like every threshold it moves if it proves noisy. Two
# five-minute periods keep one busy moment from raising it. The lowest reading
# in each period is the one judged, since a dip is what the host felt. A missing
# reading means the monitor did not run, which this alarm does not claim to
# know about, so the state is held rather than moved; a host that is down
# raises its own alarms.

resource "aws_cloudwatch_metric_alarm" "burst_capacity_low" {
  count                     = var.enable_burst_alarm ? 1 : 0
  alarm_name                = "${local.prefix}-burst-capacity-low"
  comparison_operator       = "LessThanThreshold"
  evaluation_periods        = 2
  metric_name               = "BurstCapacityPercentage"
  namespace                 = "Footbag/${var.environment}"
  period                    = 300
  statistic                 = "Minimum"
  threshold                 = 20
  treat_missing_data        = "missing"
  alarm_description         = "The host's CPU burst capacity has been below 20% for 10 minutes; once it is spent the host runs at its baseline CPU."
  alarm_actions             = local.warning_alarm_actions
  ok_actions                = local.warning_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions
}

# ── Rate-limit refusals ─────────────────────────────────────────────────────

resource "aws_cloudwatch_log_metric_filter" "rate_limit_refused" {
  name           = "${local.prefix}-rate-limit-refused"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.msg = \"rate_limit.refused\" }"
  metric_transformation {
    namespace     = "Footbag/${var.environment}"
    name          = "RateLimitRefusals"
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "rate_limit_refusals" {
  alarm_name                = "${local.prefix}-rate-limit-refusals"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 1
  metric_name               = "RateLimitRefusals"
  namespace                 = "Footbag/${var.environment}"
  period                    = 900
  statistic                 = "Sum"
  threshold                 = var.rate_limit_refusal_alarm_threshold
  treat_missing_data        = "notBreaching"
  alarm_description         = "The site refused an unusual number of repeated requests in 15 minutes. Someone may be trying the same action over and over. For the system administrator: more than ${var.rate_limit_refusal_alarm_threshold} rate-limit refusals; the app log's rate_limit.refused lines name the action."
  alarm_actions             = local.warning_alarm_actions
  ok_actions                = local.warning_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions
}

# ── Edge functions ──────────────────────────────────────────────────────────
# The media-prefix and archive edge functions, the same pair per function as
# production. Staging carries no apex-redirect function, because it serves on
# its default CloudFront name with no apex to redirect. Production's function is
# proved before any DNS change by scripts/verify-cutover-notice.sh --function,
# and its two alarms by scripts/send-test-alarm.sh in the production sitting.
# Parity: production only: aws_cloudfront_function.apex_redirect
# Parity: production only: aws_cloudwatch_metric_alarm.cf_function_validation_errors_apex
# Parity: production only: aws_cloudwatch_metric_alarm.cf_function_execution_errors_apex

resource "aws_cloudwatch_metric_alarm" "cf_function_validation_errors_media" {
  count                     = var.enable_cloudfront ? 1 : 0
  alarm_name                = "${local.prefix}-cf-function-validation-errors-media-prefix"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 1
  metric_name               = "FunctionValidationErrors"
  namespace                 = "AWS/CloudFront"
  period                    = 60
  statistic                 = "Sum"
  threshold                 = 0
  treat_missing_data        = "notBreaching"
  alarm_description         = "The media-prefix edge function returned an invalid response; member photo URLs are returning 502."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    FunctionName = aws_cloudfront_function.strip_media_store_prefix[0].name
    Region       = "Global"
  }
}

resource "aws_cloudwatch_metric_alarm" "cf_function_execution_errors_media" {
  count                     = var.enable_cloudfront ? 1 : 0
  alarm_name                = "${local.prefix}-cf-function-execution-errors-media-prefix"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 1
  metric_name               = "FunctionExecutionErrors"
  namespace                 = "AWS/CloudFront"
  period                    = 60
  statistic                 = "Sum"
  threshold                 = 0
  treat_missing_data        = "notBreaching"
  alarm_description         = "The media-prefix edge function failed to complete; the media origin is never reached."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    FunctionName = aws_cloudfront_function.strip_media_store_prefix[0].name
    Region       = "Global"
  }
}

resource "aws_cloudwatch_metric_alarm" "cf_function_validation_errors_archive" {
  count                     = var.enable_archive ? 1 : 0
  alarm_name                = "${local.prefix}-cf-function-validation-errors-archive-edge"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 1
  metric_name               = "FunctionValidationErrors"
  namespace                 = "AWS/CloudFront"
  period                    = 60
  statistic                 = "Sum"
  threshold                 = 0
  treat_missing_data        = "notBreaching"
  alarm_description         = "The archive edge function returned an invalid response; archive viewers are getting 502."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    FunctionName = aws_cloudfront_function.archive_edge[0].name
    Region       = "Global"
  }
}

resource "aws_cloudwatch_metric_alarm" "cf_function_execution_errors_archive" {
  count                     = var.enable_archive ? 1 : 0
  alarm_name                = "${local.prefix}-cf-function-execution-errors-archive-edge"
  comparison_operator       = "GreaterThanThreshold"
  evaluation_periods        = 1
  metric_name               = "FunctionExecutionErrors"
  namespace                 = "AWS/CloudFront"
  period                    = 60
  statistic                 = "Sum"
  threshold                 = 0
  treat_missing_data        = "notBreaching"
  alarm_description         = "The archive edge function failed to complete; the archive origin is never reached."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    FunctionName = aws_cloudfront_function.archive_edge[0].name
    Region       = "Global"
  }
}

# ── Availability from outside ───────────────────────────────────────────────
# Staging has no cutover notice, so the check follows the distribution alone.

# Parity: differs: aws_route53_health_check.site_ready count: the cutover notice is production's alone; the alarm is off while the notice holds the site, proved on production at the cutover
resource "aws_route53_health_check" "site_ready" {
  count             = var.enable_cloudfront ? 1 : 0
  fqdn              = aws_cloudfront_distribution.main[0].domain_name
  type              = "HTTPS"
  port              = 443
  resource_path     = "/health/ready"
  request_interval  = 30
  failure_threshold = 3
  enable_sni        = true

  tags = {
    Name = "${local.prefix}-site-ready"
  }
}

# Parity: differs: aws_cloudwatch_metric_alarm.site_unavailable count: the cutover notice is production's alone; the alarm is off while the notice holds the site, proved on production at the cutover
resource "aws_cloudwatch_metric_alarm" "site_unavailable" {
  count                     = var.enable_cloudfront ? 1 : 0
  alarm_name                = "${local.prefix}-site-unavailable"
  comparison_operator       = "LessThanThreshold"
  evaluation_periods        = 2
  metric_name               = "HealthCheckStatus"
  namespace                 = "AWS/Route53"
  period                    = 60
  statistic                 = "Minimum"
  threshold                 = 1
  treat_missing_data        = "breaching"
  alarm_description         = "The site's readiness check has failed from outside for 2 minutes: visitors cannot use the site."
  alarm_actions             = local.critical_alarm_actions
  ok_actions                = local.critical_alarm_actions
  insufficient_data_actions = local.warning_alarm_actions

  dimensions = {
    HealthCheckId = aws_route53_health_check.site_ready[0].id
  }
}
