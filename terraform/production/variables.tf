# =============================================================================
# Variables — production
# Fill in terraform.tfvars (never commit the real values file).
# =============================================================================

variable "environment" {
  description = "Deployment environment name. Pinned by the validation below: this tree describes production and nothing else."
  type        = string
  default     = "production"

  # Both trees live in one AWS account, and every resource name, parameter path,
  # log group and IAM role in this file derives from this value. A tfvars holding
  # the other environment's name therefore does not fail — it succeeds, against
  # the other environment's namespace. The arming switches are the sharpest
  # example: a staging apply carrying environment = "production" would write
  # production's payments arming parameter.
  #
  # Pinned rather than left to care, because the mistake is one word, the plan
  # output looks plausible, and the blast radius is the live site.
  validation {
    condition     = var.environment == "production"
    error_message = "This is the production tree: environment must be \"production\". Both environments share one AWS account and every resource name, SSM path, log group and IAM role derives from this value, so another environment's name here targets that environment's namespace from this state file."
  }
}

variable "aws_region" {
  description = "Primary AWS region. us-east-1: the SES sender identity and the CloudFront ACM certificate are region-bound there."
  type        = string
  default     = "us-east-1"
}

variable "aws_account_id" {
  description = "AWS account ID (used in IAM resource ARNs)"
  type        = string
  # TODO: Fill in before apply
}

# No human job role reaches this tree. Staging declares a dev_tester_role_arn
# and this one deliberately declares nothing equivalent: the role that reaches no
# production resource must not chain into this environment's runtime role either,
# and the enforcement is that there is nothing here to set. Adding such a
# variable would be a change to what that role can reach, not a convenience.
#
# Production is operated by the directly authenticated identity, whose ARN is
# named literally in the runtime role's trust below.

variable "domain_name" {
  description = "Apex domain served by CloudFront"
  type        = string
  default     = "footbag.org" # TODO: Confirm apex domain
}

# The hosted zone is not an input. Terraform creates it (route53.tf) and every
# record reads its id from there, so there is no value to supply, nothing to
# import, and no way for the id to be empty or point at the wrong zone. Nor can
# the certificate hang on validation against a zone that does not exist,
# because the zone is created in the same configuration that validates
# against it.

variable "lightsail_bundle_id" {
  description = "Lightsail instance bundle (size)"
  type        = string
  default     = "medium_3_0" # 2 vCPU / 4GB RAM / 80GB SSD / 4TB transfer, ~$24/mo dualstack — production size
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
  # TODO: Paste the contents of your production deploy key (~/.ssh/id_ed25519.pub)
}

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

variable "ops_alert_email" {
  description = "The operational alarm group, ops-alert@footbag.org, subscribed to the critical alarm topic, the keyless alarm topic and the us-west-2 Health topic, and listed on the monthly cost budget's notifications, so every alarm that needs someone to act now, every AWS Health notice and every budget warning reaches everyone on the watch; alarm_email receives every alarm. Empty until the group exists and receives mail, which is after mail day: a subscription to an address that cannot receive is never confirmed. Its confirmation is authenticated by scripts/confirm-alarm-subscription.sh, so the unsubscribe link in an alarm cannot remove it."
  type        = string
  default     = ""
}

variable "operator_cidrs" {
  description = "CIDR ranges permitted to SSH into the Lightsail instance. Set in tfvars; do not leave empty."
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

variable "lightsail_origin_dns" {
  description = "Resolvable DNS hostname used as the CloudFront custom origin while the hop is plaintext. Required only when enable_cloudfront is true and enable_origin_https is false; once enable_origin_https is on the origin is origin.<domain> and this value is no longer read. CloudFront does not accept raw IPs."
  type        = string
  default     = ""

  validation {
    condition     = !var.enable_cloudfront || var.enable_origin_https || (var.lightsail_origin_dns != "" && !startswith(var.lightsail_origin_dns, "TODO"))
    error_message = "lightsail_origin_dns must be a real resolvable hostname for the CloudFront custom origin when enable_cloudfront is true and enable_origin_https is false; the terraform.tfvars.example placeholder (TODO-...) is rejected."
  }
}

# ── Phased-apply feature gates ───────────────────────────────────────────────
# Production mirrors the staging gates so apply can land in phases:
#   pass 1: infra-only, CloudFront/ACM/DNS and alarms/dashboard/backup-alarm off
#   pass 2: enable CloudFront on its own cloudfront.net name once a resolvable
#           origin hostname exists; the custom domain waits for the zone to be
#           delegated
#   pass 3: enable CW agent alarms once the agent is installed and emitting
#   pass 4: enable backup alarm once the snapshot job emits BackupAgeMinutes
# Without these gates, alarms fire INSUFFICIENT_DATA or breaching from the
# first apply and train operators to ignore monitoring.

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

variable "enable_platform_custom_domain" {
  description = <<-EOT
    Serves the platform at the apex, www and preview names: the ACM
    certificate and its validation records, the distribution's aliases, and
    the apex/www/preview DNS records. Requires enable_cloudfront and
    domain_name; the hosted zone is created by this configuration.

    Turn it on only once the zone is authoritative for the domain, which
    follows the registrar handover. The zone existing is not enough: the
    certificate validates through a record in it, and a resolver only finds
    that record once the registrar delegates to Route 53. Enabling it earlier
    hangs the apply on validation for about fifteen minutes and then fails.

    Off, the distribution is reachable only at its unpublished cloudfront.net
    address. That is deliberate: it lets production exist and be exercised
    before the domain moves, and it keeps the platform out of search results,
    because the application marks itself indexable only when its configured
    base URL is the canonical www host.
  EOT
  type        = bool
  default     = false
}

variable "enable_cwagent_alarms" {
  description = <<-EOT
    Set to true only after scripts/verify-cwagent-metrics.sh --target production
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

variable "enable_replication_alarm" {
  description = <<-EOT
    Watch the cross-region replication that carries the snapshot and media
    buckets to their DR copies. Off by default and off until the buckets have
    replicated at least once, because the same flag turns on the S3 replication
    metrics the alarms read: armed against a rule that has never run, the
    pending-operations alarm has no data to evaluate. The routine snapshot rule
    is the exception: it runs under Replication Time Control, which S3 accepts
    only with its metrics on, so its metrics are on whatever this says and only
    its alarms, the latency alarm among them, wait for this flag.

    Replication is the mechanism the DR copy depends on and nothing currently
    watches it, so a replication failure is silent and the DR copy drifts until
    the day it is needed. A failed replication cannot be retried automatically:
    recovery is re-uploading the object or running S3 Batch Replication to clear
    the backlog.
  EOT
  type        = bool
  default     = false
}

variable "media_delete_alarm_threshold" {
  description = "Member media objects deleted through the API in five minutes above which the mass-delete alarm fires. Above one member's account deletion with a large gallery, two objects per photo, and far below a sweep of the bucket."
  type        = number
  default     = 250
}

# ── Production arming switches ────────────────────────────────────────────────
# Each switch is published as an SSM app/* parameter and synced into the host
# env by every deploy, which also derives the matching adapter on production
# hosts (armed -> live, dark -> stub). 'dark' keeps the side staging-like: the
# stub adapter runs the full flows with no real-world side effect. Flipping a
# switch is a tfvars change + apply + deploy; SSM parameter history is the
# audit trail.

variable "payments_armed" {
  description = "Payments arming switch. 'dark' = stub payment adapter (checkout flows clickable, no real money can move); 'armed' = live Stripe adapter with every strict config check."
  type        = string
  default     = "dark"

  validation {
    condition     = contains(["armed", "dark"], var.payments_armed)
    error_message = "payments_armed must be exactly 'armed' or 'dark'."
  }
}

variable "email_send_armed" {
  description = "Email arming switch. 'dark' = stub SES adapter (mail captured in memory, simulated-email card renders, nothing delivered); 'armed' = live SES adapter with every strict config check."
  type        = string
  default     = "dark"

  validation {
    condition     = contains(["armed", "dark"], var.email_send_armed)
    error_message = "email_send_armed must be exactly 'armed' or 'dark'."
  }
}

# The two switches below differ from the pair above in one way worth stating:
# they bite in EVERY deployed environment, not on production alone. Payments and
# email are stubbed below production regardless of their switch, because money
# and mail must not leave a lower environment. URL screening and reachability
# have no such side effect and run for real on staging, so their switch is the
# only thing that decides, and the deploy derives their adapters on every host.

variable "url_screening_armed" {
  description = "URL screening arming switch. 'armed' = live Google Safe Browsing lookups on member-submitted links; 'dark' = the stub, whose deny list holds only Google's canonical test address, so every other link is unscreened. Defaults dark on production because arming without a real key in Parameter Store fails every URL-bearing form: set the key first, then flip this."
  type        = string
  default     = "dark"

  validation {
    condition     = contains(["armed", "dark"], var.url_screening_armed)
    error_message = "url_screening_armed must be exactly 'armed' or 'dark'."
  }
}

variable "reachability_armed" {
  description = "Outbound URL-reachability arming switch. 'armed' = the validation path probes each submitted link and rejects one whose host does not answer; 'dark' = no outbound probe, every link reported reachable. Defaults armed because that is the protective direction and it needs no credential."
  type        = string
  default     = "armed"

  validation {
    condition     = contains(["armed", "dark"], var.reachability_armed)
    error_message = "reachability_armed must be exactly 'armed' or 'dark'."
  }
}

variable "enable_billing_alarm" {
  description = <<-EOT
    Create the CloudWatch alarm on estimated charges. Set to true only after
    the "Receive CloudWatch Billing Alerts" preference is enabled in the
    Billing console, which is a console action Terraform cannot perform and
    which cannot be undone once taken. Until it is set the AWS/Billing
    namespace publishes nothing, so the alarm would sit in INSUFFICIENT_DATA
    watching a metric that does not exist.
  EOT
  type        = bool
  default     = false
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
