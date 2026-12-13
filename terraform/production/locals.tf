# =============================================================================
# Locals — production
# =============================================================================

locals {
  prefix     = "footbag-${var.environment}"
  ssm_prefix = "/footbag/${var.environment}"

  # The web instance's name: the original, or the one a restore recorded.
  web_instance_name = var.lightsail_instance_name != "" ? var.lightsail_instance_name : "${local.prefix}-web"

  # The monthly spend ceiling, read by both halves of the cost control in
  # budgets.tf: the budget's limit and the billing alarm's threshold. They are
  # the same number by definition, and two literals that must agree are two
  # literals that eventually do not.
  monthly_cost_ceiling_usd = 60

  # The metric namespace this host's CloudWatch agent publishes to, read by the
  # host alarms in cloudwatch.tf, the container, heartbeat, origin-certificate
  # and host-warning alarms in monitoring.tf, and the publisher user's
  # PutMetricData condition in iam.tf. The agent emits no instance dimension,
  # so the namespace is the only thing separating this host's numbers from
  # staging's, and a grant that disagreed with the alarms would leave the
  # alarms watching nothing while the agent published somewhere no alarm reads. The install and deploy scripts
  # pass the same CWAgent/<environment> string to the host and are the one copy
  # Terraform cannot reach.
  cwagent_namespace = "CWAgent/${var.environment}"

  # The From addresses the runtime role may send as. Empty list means the sender
  # identity alone, which misses the announce list's announce@footbag.org sends,
  # so the plan-time precondition in ses.tf refuses it in production; see the
  # ses_permitted_from_addresses variable for why the grant needs this rather
  # than relying on the identity it names as its resource.
  ses_from_addresses = length(var.ses_permitted_from_addresses) > 0 ? var.ses_permitted_from_addresses : [var.ses_sender_identity]

  # The owner grant every topic policy in this tree restates. Attaching any
  # policy to a topic replaces the default one, so without this statement the
  # account keeps access only through identity policies. It is the action set
  # that default policy grants, enumerated because SNS rejects a wildcard in a
  # topic policy: see the comment beside either use.
  sns_owner_actions = [
    "SNS:GetTopicAttributes",
    "SNS:SetTopicAttributes",
    "SNS:AddPermission",
    "SNS:RemovePermission",
    "SNS:DeleteTopic",
    "SNS:Subscribe",
    "SNS:ListSubscriptionsByTopic",
    "SNS:Publish",
  ]
}
