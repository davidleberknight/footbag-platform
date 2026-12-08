# =============================================================================
# ACM Certificate — permanently unused on staging, by design.
#
# Staging serves on its unpublished default *.cloudfront.net URL and never
# attaches a custom domain; the production tree owns the real-domain
# certificate. This file stays as a commented sketch only; production's acm.tf
# is the authoritative shape (its count gate, the preview name and its
# validation records). Production's certificate is proved on production
# through preview.<domain> by scripts/verify-preview.sh before the apex and www
# records switch.
# Parity: production only: aws_acm_certificate.main, aws_acm_certificate_validation.main
#
# If staging ever did attach a domain, it would follow production's files:
#   1. Copy production's acm.tf and route53.tf shapes
#   2. Add aliases to the distribution in cloudfront.tf
#   3. Replace viewer_certificate in cloudfront.tf with the ACM cert reference
#   4. Set domain_name and route53_zone_id in terraform.tfvars
# =============================================================================

# resource "aws_acm_certificate" "main" {
#   provider          = aws.us_east_1
#   domain_name       = var.domain_name
#   validation_method = "DNS"
#
#   subject_alternative_names = [
#     "www.${var.domain_name}",
#   ]
#
#   lifecycle {
#     create_before_destroy = true
#   }
# }
#
# resource "aws_route53_record" "acm_validation" {
#   for_each = {
#     for dvo in aws_acm_certificate.main.domain_validation_options :
#     dvo.domain_name => {
#       name  = dvo.resource_record_name
#       type  = dvo.resource_record_type
#       value = dvo.resource_record_value
#     }
#   }
#
#   zone_id = var.route53_zone_id
#   name    = each.value.name
#   type    = each.value.type
#   ttl     = 60
#   records = [each.value.value]
# }
#
# resource "aws_acm_certificate_validation" "main" {
#   provider                = aws.us_east_1
#   certificate_arn         = aws_acm_certificate.main.arn
#   validation_record_fqdns = [for record in aws_route53_record.acm_validation : record.fqdn]
# }
