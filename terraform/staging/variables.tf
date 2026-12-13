# =============================================================================
# Environment variables — staging
# Copy this file to terraform.tfvars and fill in all TODO values before apply.
# See terraform.tfvars.example for a template.
# =============================================================================

variable "environment" {
  description = "Deployment environment name. Pinned by the validation below: this tree describes staging and nothing else."
  type        = string
  default     = "staging"

  # The mirror of the production guard, and the direction that actually matters:
  # both trees share one AWS account, so a staging tfvars carrying
  # environment = "production" would not fail, it would succeed against
  # production's namespace from staging's state file. Every resource name, SSM
  # path, log group and IAM role here derives from this one value.
  validation {
    condition     = var.environment == "staging"
    error_message = "This is the staging tree: environment must be \"staging\". Both environments share one AWS account and every resource name, SSM path, log group and IAM role derives from this value, so another environment's name here targets that environment's namespace from this state file."
  }
}

# Parity: differs: variable.aws_region description: each tree's prose describes its own environment
variable "aws_region" {
  description = "Primary AWS region for this environment."
  type        = string
  default     = "us-east-1"
}

variable "aws_account_id" {
  description = "AWS account ID (used in IAM resource ARNs)"
  type        = string
}

# The shared job role a named dev-and-tester assumes, declared in the identity
# tree. It exists in this tree and deliberately not in production's: the job is
# staging and the reads a deploy makes, so it chains into this environment's
# runtime role and no other. Production carries no equivalent variable at all,
# which is what makes "reaches no production resource" a property of the
# configuration rather than of somebody's care.
#
# Empty until the identity tree has been applied, which is why this tree keeps
# applying cleanly without it. The directly authenticated operator's own ARN
# stays in the trust alongside it permanently: AWS resolves a literal-ARN trust
# to the principal's internal unique id, so dropping it is not undone by
# recreating the user, and it is the only route into this role when the job
# role itself is what cannot be assumed.
variable "dev_tester_role_arn" {
  description = "ARN of the shared FootbagDevTester job role. Predictable from the account id and the role name rather than generated, so it is written here directly once the identity tree has been applied."
  type        = string
  default     = ""

  validation {
    condition     = var.dev_tester_role_arn == "" || can(regex("^arn:aws:iam::[0-9]{12}:role/FootbagDevTester$", var.dev_tester_role_arn))
    error_message = "dev_tester_role_arn must be an ordinary IAM role ARN ending in exactly role/FootbagDevTester. A path-prefixed or differently named role is a different principal and trusting it grants the dev-and-testers nothing."
  }
}

# ── Domain ────────────────────────────────────────────────────────────────────

# Parity: differs: variable.domain_name default: staging serves on its cloudfront.net name with no custom domain or certificate; production's is proved on production through preview.<domain> by scripts/verify-preview.sh before the apex and www records switch
# Parity: differs: variable.domain_name description: each tree's prose describes its own environment
variable "domain_name" {
  description = <<-EOT
    Primary domain name for this environment.
    DEFERRED: not used in test deployment mode (CloudFront default URL).
    Staging attaches no custom domain and serves on its CloudFront name;
    this variable stays empty and exists for parity with production.
  EOT
  type        = string
  default     = ""
}

variable "route53_zone_id" {
  description = <<-EOT
    Route 53 hosted zone ID for var.domain_name.
    DEFERRED: not used in test deployment mode (CloudFront default URL).
    Set when attaching a real domain (see acm.tf activation checklist).
  EOT
  type        = string
  default     = ""

  # The archive's custom-domain half (archive.tf) validates its certificate
  # through a Route 53 record, so an empty or wrong zone id hangs the apply
  # ~15 minutes on certificate validation before failing. Fail fast instead.
  # Inert while enable_archive_custom_domain stays off, which in staging is
  # always.
  validation {
    condition     = !var.enable_archive_custom_domain || var.route53_zone_id != ""
    error_message = "route53_zone_id is required when enable_archive_custom_domain is true: the archive certificate validates through a Route 53 record and the archive alias records are written into the same zone, so an empty or wrong zone id hangs the apply on certificate validation before failing."
  }
}

# ── Lightsail ─────────────────────────────────────────────────────────────────

# Parity: differs: variable.lightsail_bundle_id default: staging runs a smaller bundle; the deploy sizes the swapfile to the environment by the same function, so production's size is proved by production's own deploy
variable "lightsail_bundle_id" {
  description = "Lightsail instance bundle (size)"
  type        = string
  default     = "nano_3_0"
}

variable "lightsail_blueprint_id" {
  description = "Lightsail OS blueprint"
  type        = string
  default     = "amazon_linux_2023"
}

variable "lightsail_instance_name" {
  description = "Name of the web instance when it is not the original <prefix>-web: written by scripts/restore-host.sh after an in-region restore, never by hand. Empty means the original name."
  type        = string
  default     = ""

  validation {
    condition     = var.lightsail_instance_name == "" || can(regex("^footbag-${var.environment}-web-r[0-9]{12}$", var.lightsail_instance_name))
    error_message = "lightsail_instance_name must be empty or footbag-<environment>-web-r<YYYYMMDDHHMM>, the name scripts/restore-host.sh gives a restored instance."
  }
}

variable "ssh_public_key" {
  description = "SSH public key to inject into the Lightsail instance"
  type        = string
}

# ── Notifications ─────────────────────────────────────────────────────────────

variable "alarm_email" {
  description = "Email address for CloudWatch alarm SNS notifications. This is the AWS account's own operations mailbox, which doubles as the account-recovery identity, so it is vault-governed credential material rather than an ordinary contact address: it is set from the gitignored secrets file, never from a committed one, and never appears in plan output."
  type        = string
  sensitive   = true
}

variable "alarm_email_subscription_generation" {
  description = "Raise this number and apply to recreate every alarm email subscription (the alarm_email mailbox's, and the ops_alert_email group's when it is set), which sends each a fresh confirmation email. That is also the resend path when a confirmation email was lost or its link expired. Each fresh link is then confirmed through scripts/confirm-alarm-subscription.sh, so a subscription can only be removed by a caller with AWS credentials rather than by the unsubscribe link in any alarm email. Alarm mail to those addresses pauses from the apply until the confirmation."
  type        = number
  default     = 0
}

# Parity: differs: variable.ops_alert_email description: each tree's prose describes its own environment
variable "ops_alert_email" {
  description = "The operational alarm group, ops-alert@footbag.org, subscribed to the critical alarm topic and the us-west-2 Health topic, so every alarm that needs someone to act now, and every AWS Health notice, reaches everyone on the watch; alarm_email receives every alarm. Empty until the group exists and receives mail, which is after mail day: a subscription to an address that cannot receive is never confirmed. Its confirmation is authenticated by scripts/confirm-alarm-subscription.sh, so the unsubscribe link in an alarm cannot remove it."
  type        = string
  default     = ""
}

# ── Operator access ───────────────────────────────────────────────────────────

# Parity: differs: variable.operator_cidrs description: each tree's prose describes its own environment
variable "operator_cidrs" {
  description = <<-EOT
    The administrators' CIDR ranges permitted to SSH into the Lightsail
    instance. Each dev-and-tester's addresses are joined to these from their own
    parameter under /footbag-ops/<environment>/dev-testers, never listed here.
    Must be set before first apply. Do not leave as 0.0.0.0/0.
    Example: ["1.2.3.4/32"]
    To find your current public IP: curl -s https://checkip.amazonaws.com
  EOT
  type        = list(string)

  validation {
    condition     = length(var.operator_cidrs) > 0 && alltrue([for c in var.operator_cidrs : c != ""])
    error_message = "operator_cidrs must list at least one non-empty CIDR; an empty entry produces an invalid Lightsail firewall rule that fails at apply."
  }

  # The list opens the SSH ports, so an entry with a zero-length prefix opens
  # them to every address.
  validation {
    condition     = alltrue([for c in var.operator_cidrs : !endswith(trimspace(c), "/0")])
    error_message = "operator_cidrs may not contain 0.0.0.0/0, ::/0 or any other /0 range: it would open SSH to every address on the internet."
  }
}

# ── CloudFront bootstrap ──────────────────────────────────────────────────────

# Parity: differs: variable.lightsail_origin_dns validation: origin TLS needs origin.<domain> in a zone staging does not have; proved on production by scripts/provision-origin-tls.sh
# Parity: differs: variable.lightsail_origin_dns description: each tree's prose describes its own environment
variable "lightsail_origin_dns" {
  description = <<-EOT
    Resolvable DNS hostname used as the CloudFront custom origin domain_name.
    CloudFront requires a DNS hostname — a raw IP address is not supported.
    Lightsail does not provide public DNS hostnames (unlike EC2). The
    publicDnsName field in the Lightsail API always returns None.
    For staging: construct from the static IP Terraform output using nip.io:
      lightsail_origin_dns = "<static_ip>.nip.io"
      e.g. lightsail_origin_dns = "203.0.113.20.nip.io"   (203.0.113.x is a placeholder per RFC 5737; substitute your real static IP)
    For production: use a real DNS A record pointing to the static IP,
    the origin name under the platform domain. Do not use nip.io in production.
    Set this value and enable_cloudfront = true for the second apply pass.
    Leave as empty string for the first apply pass (set enable_cloudfront = false).
  EOT
  type        = string
  default     = ""

  validation {
    condition     = !var.enable_cloudfront || (var.lightsail_origin_dns != "" && !startswith(var.lightsail_origin_dns, "TODO"))
    error_message = "lightsail_origin_dns must be a real resolvable hostname for the CloudFront custom origin when enable_cloudfront is true; a TODO- placeholder is rejected."
  }
}

variable "enable_cloudfront" {
  description = <<-EOT
    Creates the CloudFront distribution and the CloudFront-dependent alarms.
    On its own the distribution answers only on its own cloudfront.net name
    under CloudFront's default certificate, which needs no domain, no hosted
    zone and no certificate, so it can be applied as soon as a resolvable
    origin hostname exists. The custom domain is a separate flag below.
    False for the first apply pass (Lightsail plus base infra only).
  EOT
  type        = bool
  default     = false
}

# ── Monitoring gates ──────────────────────────────────────────────────────────

variable "enable_cwagent_alarms" {
  description = <<-EOT
    Set to true only after scripts/verify-cwagent-metrics.sh --target staging
    passes. It proves the host is publishing cpu_usage_active, mem_used_percent
    and disk_used_percent on the exact dimensions these alarms bind to, which
    "the agent is running" does not: an alarm bound to a combination the host
    never publishes can never leave INSUFFICIENT_DATA. Enabling earlier raises an
    insufficient-data warning on the administrators' dashboard for an alarm that
    was never watching anything, which trains operators to ignore monitoring.
  EOT
  type        = bool
  default     = false
}

# Parity: differs: variable.enable_replication_alarm description: each tree's prose describes its own environment
variable "enable_replication_alarm" {
  description = <<-EOT
    Watch the cross-region replication that carries the media bucket and the
    routine snapshot stream to their DR copies. Off by default and off until the
    rules have replicated at least once, because the same flag turns on the
    media rule's S3 replication metrics the alarms read. The routine snapshot
    rule runs under Replication Time Control, which S3 accepts only with its
    metrics on, so its metrics are on whatever this says and only its alarms,
    the latency alarm among them, wait for this flag.

    Staging replicates the routine/ snapshots only: unlike production it has no
    locked DR copy of the hourly and daily generations to watch.

    A failed replication is not retried by S3. Recovery is re-uploading the
    object or running S3 Batch Replication to clear the backlog.
  EOT
  type        = bool
  default     = false
}

variable "media_delete_alarm_threshold" {
  description = "Member media objects deleted through the API in five minutes above which the mass-delete alarm fires. Above one member's account deletion with a large gallery, two objects per photo, and far below a sweep of the bucket."
  type        = number
  default     = 250
}

variable "enable_backup_alarm" {
  description = <<-EOT
    Set to true only after the SQLite backup job runs on schedule and emits
    BackupAgeMinutes to the Footbag/{environment} namespace. Arms all three
    backup alarms: staleness, consecutive failures, and generation promotion.
    The staleness alarm uses treat_missing_data = "breaching"; enabling before
    metric data exists fires it on apply.
  EOT
  type        = bool
  default     = false
}

variable "enable_restore_test_alarm" {
  description = <<-EOT
    Set to true only after the weekly restore test (footbag-restore-test.timer,
    installed by scripts/install-backup-timer.sh) has passed once on the host
    and the backup is publishing RestoreTestAgeHours to Footbag/{environment}.
    The alarm treats missing data as breaching; enabling before the first pass
    fires it on apply.
  EOT
  type        = bool
  default     = false
}

variable "enable_jobs_heartbeat_alarm" {
  description = <<-EOT
    Set to true only after a worker running the job registry is deployed here and
    its log stream shows a `jobs.heartbeat` line every five minutes. Arms the
    missed-run alarm, which uses treat_missing_data = "breaching": enabling
    before the heartbeat arrives fires it on apply.
  EOT
  type        = bool
  default     = false
}

# ── Arming switches (inert on staging) ────────────────────────────────────────
# Staging adapters stay stubbed below production regardless of these values;
# the variables exist so both trees publish the same app/* parameter set and
# the deploy sync reads one uniform contract. Production is where the switches
# bite (armed -> live adapter, dark -> stub adapter, derived at deploy).

# Parity: differs: variable.payments_armed default: the adapter is stubbed on staging, so the switch is inert there and defaults armed; production defaults dark until each arming is proved
# Parity: differs: variable.payments_armed description: each tree's prose describes its own environment
variable "payments_armed" {
  description = "Payments arming switch, published as SSM app/payments_armed. Inert on staging: the payment adapter is stubbed below production regardless."
  type        = string
  default     = "armed"

  validation {
    condition     = contains(["armed", "dark"], var.payments_armed)
    error_message = "payments_armed must be exactly 'armed' or 'dark'."
  }
}

# Parity: differs: variable.email_send_armed default: the adapter is stubbed on staging, so the switch is inert there and defaults armed; production defaults dark until each arming is proved
# Parity: differs: variable.email_send_armed description: each tree's prose describes its own environment
variable "email_send_armed" {
  description = "Email arming switch, published as SSM app/email_send_armed. Inert on staging: the SES adapter is stubbed below production regardless."
  type        = string
  default     = "armed"

  validation {
    condition     = contains(["armed", "dark"], var.email_send_armed)
    error_message = "email_send_armed must be exactly 'armed' or 'dark'."
  }
}

# ── Arming switches that are NOT inert on staging ─────────────────────────────
# The pair above is inert here because money and mail must not leave a lower
# environment whatever the switch says. These two are different: URL screening
# and reachability run for real on staging, which is the only place the live
# path is exercised before members see it, so the switch is the only thing that
# decides and the deploy derives the adapter here as well as on production.

# Parity: differs: variable.url_screening_armed default: staging screens with a real key to keep the path exercised; production defaults dark until its key is set
# Parity: differs: variable.url_screening_armed description: each tree's prose describes its own environment
variable "url_screening_armed" {
  description = "URL screening arming switch, published as SSM app/url_screening_armed. Live on staging by design: arming here is what keeps the Google Safe Browsing path exercised somewhere other than the public site, and the data-authoring URL verifier reads this environment's key."
  type        = string
  default     = "armed"

  validation {
    condition     = contains(["armed", "dark"], var.url_screening_armed)
    error_message = "url_screening_armed must be exactly 'armed' or 'dark'."
  }
}

# Parity: differs: variable.reachability_armed description: each tree's prose describes its own environment
variable "reachability_armed" {
  description = "Outbound URL-reachability arming switch, published as SSM app/reachability_armed. Armed on staging: the probe is what catches a link whose host no longer resolves before it renders dead on a page."
  type        = string
  default     = "armed"

  validation {
    condition     = contains(["armed", "dark"], var.reachability_armed)
    error_message = "reachability_armed must be exactly 'armed' or 'dark'."
  }
}

variable "enable_feed_queues" {
  description = <<-EOT
    Create the SQS queues the worker polls for the SES bounce/complaint feed and
    the platform alarm feed, and subscribe each to its topic.
    Flip once the application deployed to this environment runs a build that
    polls them: the queues fill from the moment they are subscribed, and a
    subscribed queue nothing drains is a backlog that ages out rather than an
    error anyone sees.
  EOT
  type        = bool
  default     = false
}
