# =============================================================================
# KMS — encryption key for SSM SecureString parameters
# =============================================================================

resource "aws_kms_key" "main" {
  description             = "${local.prefix} application key"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  # Every SecureString parameter and both primary alarm topics are encrypted
  # under this key, so no plan may schedule its deletion.
  # Parity: differs: aws_kms_key.main lifecycle: a staging rebuild may replace it, since staging holds nothing that must survive one
  lifecycle {
    prevent_destroy = true
  }

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "RootAccountFullAccess"
        Effect = "Allow"
        Principal = {
          AWS = "arn:aws:iam::${var.aws_account_id}:root"
        }
        Action   = "kms:*"
        Resource = "*"
      },
      {
        # Granting a service principal on a resource policy grants it for EVERY
        # account, not just this one, unless the grant says otherwise. The
        # condition below pins the parameter-store service's use of this key to
        # this account, which prevents the cross-service confused deputy; AWS
        # asks for a source-account or source-ARN condition wherever a service
        # principal appears in a resource policy. The trail's own bucket policy
        # in this same tree carries the equivalent condition; this key protects
        # every secret the platform holds, so it is the last place to omit it.
        Sid    = "AllowSSMServiceUse"
        Effect = "Allow"
        Principal = {
          Service = "ssm.amazonaws.com"
        }
        Action = [
          "kms:GenerateDataKey",
          "kms:Decrypt"
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = var.aws_account_id
          }
        }
      },
      {
        # The two notification topics are encrypted under this key, and a
        # service can only publish into an encrypted topic if it may produce a
        # data key under that key. Without this the mail service's bounce
        # notifications and the monitoring service's alarms both fail to
        # publish, silently from the platform's side: nothing arrives and
        # nothing says why.
        #
        # Same confused-deputy condition as the statement above, and for the
        # same reason: a service principal in a resource policy is granted for
        # every account until the source account says otherwise.
        Sid    = "AllowNotificationServicesUseForTopics"
        Effect = "Allow"
        Principal = {
          Service = [
            "ses.amazonaws.com",
            "cloudwatch.amazonaws.com",
            # EventBridge, which delivers AWS Health events to the alarm topic.
            # The topic is KMS-encrypted, so without this grant the rule matches,
            # EventBridge attempts the publish, and it fails -- with nothing on
            # the topic and no error anywhere the operator looks. A Health-event
            # channel that silently delivers nothing is worse than none.
            "events.amazonaws.com"
          ]
        }
        Action = [
          "kms:GenerateDataKey*",
          "kms:Decrypt"
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = var.aws_account_id
          }
        }
      }
    ]
  })
}

resource "aws_kms_alias" "main" {
  name          = "alias/${local.prefix}"
  target_key_id = aws_kms_key.main.key_id
}

# =============================================================================
# JWT signing key — RSA-2048 asymmetric, SIGN_VERIFY.
# Used by the KMS JWT adapter (src/adapters/jwtSigningAdapter.ts) to sign
# session JWTs. alg=RS256; JWT header.kid must equal this key's ARN or an
# agreed-upon identifier for key rotation.
# =============================================================================

resource "aws_kms_key" "jwt_signing" {
  description              = "${local.prefix} JWT session signing key (RS256)"
  customer_master_key_spec = "RSA_2048"
  key_usage                = "SIGN_VERIFY"
  deletion_window_in_days  = 30
  # Asymmetric keys do not rotate automatically. Rotation is for cause, through
  # scripts/rotate-jwt-signing-key.sh, which replaces this key: a flag day with
  # one key at a time and no overlap, so every session ends at the switch.
  # create_before_destroy makes the replacement create the new key and retarget
  # the alias before the old key is scheduled for deletion; the default
  # destroy-first order would leave the alias on a key pending deletion and
  # refuse every login until the create landed.
  lifecycle {
    create_before_destroy = true
  }

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowRootFullAccess"
        Effect = "Allow"
        Principal = {
          AWS = "arn:aws:iam::${var.aws_account_id}:root"
        }
        Action   = "kms:*"
        Resource = "*"
      },
      {
        Sid    = "AllowRuntimeRoleSign"
        Effect = "Allow"
        Principal = {
          AWS = aws_iam_role.app_runtime.arn
        }
        Action = [
          "kms:Sign",
          "kms:GetPublicKey",
          "kms:DescribeKey"
        ]
        Resource = "*"
      }
    ]
  })
}

resource "aws_kms_alias" "jwt_signing" {
  name          = "alias/${local.prefix}-jwt"
  target_key_id = aws_kms_key.jwt_signing.key_id
}
