# =============================================================================
# KMS Keys
# One key per environment for SSM SecureString parameter encryption.
# =============================================================================

resource "aws_kms_key" "main" {
  description             = "${local.prefix} application key"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  # Every SecureString parameter and both primary alarm topics are encrypted
  # under this key, so no plan may schedule its deletion.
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
        # principal appears in a resource policy.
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
        # publish, silently from the platform's side. Mirrors production.
        Sid    = "AllowNotificationServicesUseForTopics"
        Effect = "Allow"
        Principal = {
          Service = [
            "ses.amazonaws.com",
            "cloudwatch.amazonaws.com",
            # EventBridge, delivering AWS Health events to the alarm topic. The
            # topic is KMS-encrypted, so without this grant the rule matches,
            # the publish fails, and nothing appears on the topic or in any
            # error the operator would see.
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
# Used by KmsJwtAdapter (src/adapters/jwtSigningAdapter.ts) to sign session
# JWTs. alg=RS256; JWT header.kid is this key's alias, never its ARN, so the
# account id is not published in every session token.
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
