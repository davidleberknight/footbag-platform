/**
 * Production's origin TLS infrastructure: the role certbot assumes to prove
 * control of the origin's name, and the alarm that watches the certificate's
 * expiry.
 *
 * The role writes one TXT record, the DNS-01 challenge for the origin's own
 * name, and nothing else in the zone; a wider grant would turn a compromise of
 * the host into control of the apex, www and the mail records. The alarm is the
 * only watcher of a certificate that lives on the host rather than in ACM.
 * Both exist only once the origin record does, so a plan before the zone move
 * changes nothing.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design. scripts/provision-origin-tls.sh simulates the live
 * role's policy before it issues.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const iam = readFileSync(resolve(__dirname, '../../terraform/production/iam.tf'), 'utf-8');
const monitoring = readFileSync(resolve(__dirname, '../../terraform/production/monitoring.tf'), 'utf-8');
const outputs = readFileSync(resolve(__dirname, '../../terraform/production/outputs.tf'), 'utf-8');

function resource(tf: string, type: string, name: string): string {
  const start = tf.indexOf(`resource "${type}" "${name}"`);
  expect(start, `${type}.${name}`).toBeGreaterThan(-1);
  const next = tf.indexOf('\nresource "', start + 1);
  return tf.slice(start, next === -1 ? undefined : next);
}

describe('the origin certificate role', () => {
  const role = resource(iam, 'aws_iam_role', 'origin_tls');
  const policy = resource(iam, 'aws_iam_role_policy', 'origin_tls_challenge');

  it('exists only once the origin record does', () => {
    // Defect caught: a role able to write to the zone created before the
    // zone is ours, or one left behind when the record is withdrawn.
    expect(role).toMatch(/\n\s+count\s+=\s+var\.enable_origin_record \? 1 : 0\n/);
    expect(policy).toMatch(/\n\s+count\s+=\s+var\.enable_origin_record \? 1 : 0\n/);
  });

  it('is assumed by the host source-profile user and no one else', () => {
    // Defect caught: a new access key minted for certbot, which would need
    // vaulting and carrying through every rebuild, or a trust any principal
    // in the account could use.
    expect(role).toMatch(/Principal\s+=\s+\{ AWS = aws_iam_user\.source_profile\.arn \}/);
    const assume = resource(iam, 'aws_iam_user_policy', 'source_profile_assume_role');
    expect(assume).toMatch(/aws_iam_role\.origin_tls\[\*\]\.arn/);
  });

  it('may change only the TXT record at the origin\'s challenge name, and requires both keys present', () => {
    // Defect caught: certbot's role able to rewrite the apex, www or MX
    // records, or a request that omits the keys slipping through
    // ForAllValues, which is satisfied by an empty set.
    expect(iam).toMatch(/origin_tls_challenge_name = "_acme-challenge\.origin\.\$\{var\.domain_name\}"/);
    const write = /Sid\s+=\s+"WriteTheChallengeRecordOnly"([\s\S]*?)\n\s{6}\},/.exec(policy)?.[1] ?? '';
    expect(write).toMatch(/Action\s+=\s+"route53:ChangeResourceRecordSets"/);
    expect(write).toMatch(/Resource\s+=\s+"arn:aws:route53:::hostedzone\/\$\{local\.zone_id\}"/);
    expect(write).toMatch(/"ForAllValues:StringEquals" = \{\s*"route53:ChangeResourceRecordSetsNormalizedRecordNames" = \[local\.origin_tls_challenge_name\]\s*"route53:ChangeResourceRecordSetsRecordTypes"\s+= \["TXT"\]/);
    expect(write).toMatch(/"Null" = \{\s*"route53:ChangeResourceRecordSetsNormalizedRecordNames" = "false"\s*"route53:ChangeResourceRecordSetsRecordTypes"\s+= "false"/);
  });

  it('grants no other Route 53 write', () => {
    // Defect caught: a later edit widening the role to zone or record
    // management beside the one challenge change.
    const actions = [...policy.matchAll(/"(route53:[A-Za-z]+)"/g)].map((m) => m[1]).filter((a) => !a.includes('ChangeResourceRecordSets'));
    expect(new Set(actions)).toEqual(new Set(['route53:ListHostedZones', 'route53:GetChange']));
  });

  it('is published for the provisioning script, empty while it does not exist', () => {
    // Defect caught: the script assuming a role name of its own making, or
    // reading a stale value when the record is off.
    expect(outputs).toMatch(/output "origin_tls_role_arn" \{[\s\S]*?value\s+=\s+var\.enable_origin_record \? aws_iam_role\.origin_tls\[0\]\.arn : ""/);
    expect(outputs).toMatch(/output "origin_hostname" \{[\s\S]*?value\s+=\s+var\.enable_origin_record \? aws_route53_record\.origin_a\[0\]\.fqdn : ""/);
  });
});

describe('the certificate copy a fresh instance restores from', () => {
  const ssm = readFileSync(resolve(__dirname, '../../terraform/production/ssm.tf'), 'utf-8');
  const copy = resource(ssm, 'aws_ssm_parameter', 'origin_tls_copy');
  const policy = resource(iam, 'aws_iam_role_policy', 'origin_tls_copy');
  const entries = /origin_tls_copy = \{([\s\S]*?)\n\s{2}\}\n/.exec(ssm)?.[1] ?? '';
  const declared = Object.fromEntries(
    [...entries.matchAll(/\n\s+(\w+)\s+=\s+\{ type = "(\w+)", tier = "(\w+)" \}/g)].map((m) => [m[1], { type: m[2], tier: m[3] }]),
  );

  it('holds the chain, the key, the account, the renewal configuration and the fingerprint, secrets encrypted', () => {
    // Defect caught: a restore that can serve the certificate but never renew
    // it (account or renewal configuration missing), or the private key or the
    // account key stored in plain text.
    expect(declared).toEqual({
      fullchain: { type: 'SecureString', tier: 'Advanced' },
      privkey: { type: 'SecureString', tier: 'Standard' },
      account: { type: 'SecureString', tier: 'Standard' },
      renewal: { type: 'String', tier: 'Standard' },
      fingerprint: { type: 'String', tier: 'Standard' },
    });
    expect(copy).toMatch(/\n\s+key_id\s+=\s+each\.value\.type == "SecureString" \? aws_kms_alias\.main\.name : null\n/);
  });

  it('lives outside the prefix the application role reads, and exists only with the origin record', () => {
    // Defect caught: the origin's private key readable by the web application,
    // whose role reads every parameter under /footbag/<env>/.
    expect(ssm).toMatch(/\n\s+origin_tls_copy_prefix = "\/footbag-host\/\$\{var\.environment\}\/origin-tls"\n/);
    expect(copy).toMatch(/\n\s+name\s+=\s+"\$\{local\.origin_tls_copy_prefix\}\/\$\{each\.key\}"\n/);
    expect(iam).toMatch(/parameter\$\{local\.ssm_prefix\}\/\*"/);
    expect(copy).toMatch(/if var\.enable_origin_record \}/);
  });

  it('is written by the host alone, from a placeholder status reads as not issued', () => {
    // Defect caught: an apply reverting the copy to the placeholder, so the
    // next fresh instance restores nothing; or a placeholder status cannot tell
    // from a real fingerprint.
    expect(copy).toMatch(/\n\s+value\s+=\s+"none"\n\s+lifecycle \{ ignore_changes = \[value\] \}/);
  });

  it('may be read and written only by the challenge role, on those parameters alone', () => {
    // Defect caught: a wildcard letting the host role read every secret in
    // Parameter Store, or the copy grant attached to the application role.
    expect(policy).toMatch(/\n\s+role\s+=\s+aws_iam_role\.origin_tls\[0\]\.id\n/);
    expect(policy).toMatch(/\n\s+count\s+=\s+var\.enable_origin_record \? 1 : 0\n/);
    const keep = /Sid\s+=\s+"KeepTheCertificateCopy"([\s\S]*?)\n\s{6}\},/.exec(policy)?.[1] ?? '';
    expect(keep).toMatch(/Action\s+=\s+\["ssm:GetParameter", "ssm:PutParameter"\]/);
    expect(keep).toMatch(/Resource\s+=\s+\[for p in aws_ssm_parameter\.origin_tls_copy : p\.arn\]/);
    expect(policy).not.toMatch(/\*/);
    // No other role in the tree may write a parameter.
    expect([...iam.matchAll(/"ssm:PutParameter"/g)].length).toBe(1);
  });

  it('may use the application key only for the copy\'s own secrets', () => {
    // Defect caught: kms:Encrypt or Decrypt granted on the key that protects
    // every platform secret with no condition, so the host role could decrypt
    // the Stripe or session secrets.
    const kms = /Sid\s+=\s+"EncryptTheCopyOnly"([\s\S]*?)\n\s{6}\},/.exec(policy)?.[1] ?? '';
    expect(kms).toMatch(/Action\s+=\s+\["kms:Encrypt", "kms:GenerateDataKey", "kms:Decrypt"\]/);
    expect(kms).toMatch(/Resource\s+=\s+aws_kms_key\.main\.arn\n/);
    expect(kms).toMatch(/StringEquals = \{\s*"kms:EncryptionContext:PARAMETER_ARN" = \[for p in aws_ssm_parameter\.origin_tls_copy : p\.arn if p\.type == "SecureString"\]/);
  });
});

describe('the origin certificate expiry alarm', () => {
  const alarm = resource(monitoring, 'aws_cloudwatch_metric_alarm', 'origin_cert_expiry');

  it('is off until its own gate is set, so it never fires before a certificate exists', () => {
    // Defect caught: a breaching-on-missing alarm applied before the
    // certificate is issued, paging the watch group at once.
    expect(alarm).toMatch(/\n\s+count\s+=\s+var\.enable_origin_cert_alarm \? 1 : 0\n/);
    expect(monitoring).toMatch(/variable "enable_origin_cert_alarm" \{[\s\S]*?default\s+=\s+false/);
  });

  it('pages the watch group below 14 days left, and when the reading stops', () => {
    // Defect caught: a failing renewal found only when CloudFront starts
    // answering 502, because the alarm watched the wrong metric, published
    // only to the warning topic, or treated a missing reading as fine.
    expect(alarm).toMatch(/metric_name\s+=\s+"origin_cert_days_to_expiry"/);
    expect(alarm).toMatch(/namespace\s+=\s+local\.cwagent_namespace/);
    expect(alarm).toMatch(/comparison_operator\s+=\s+"LessThanThreshold"/);
    expect(alarm).toMatch(/threshold\s+=\s+14\n/);
    expect(alarm).toMatch(/statistic\s+=\s+"Minimum"/);
    expect(alarm).toMatch(/treat_missing_data\s+=\s+"breaching"/);
    expect(alarm).toMatch(/alarm_actions\s+=\s+local\.critical_alarm_actions/);
  });

  it('pages only after three hourly periods all breach, so one good reading in three hours holds it OK', () => {
    // Defect caught: one hour without a reading (an agent restart, a host
    // reboot) paging the critical topic, when the heartbeat alarm already
    // pages a stopped monitor within minutes; or an alarm needing fewer
    // breaching hours than the three the arming check reads, so it fires the
    // moment it is created over a reading only minutes old.
    expect(alarm).toMatch(/\n\s+period\s+=\s+3600\n/);
    expect(alarm).toMatch(/\n\s+evaluation_periods\s+=\s+3\n/);
    expect(alarm).toMatch(/\n\s+datapoints_to_alarm\s+=\s+3\n/);
  });
});

describe('the CloudFront switch to an encrypted origin hop', () => {
  const cloudfront = readFileSync(resolve(__dirname, '../../terraform/production/cloudfront.tf'), 'utf-8');
  const variables = readFileSync(resolve(__dirname, '../../terraform/production/variables.tf'), 'utf-8');
  const distribution = resource(cloudfront, 'aws_cloudfront_distribution', 'main');
  const origin = /\n\s+origin \{\n\s+origin_id\s+=\s+"lightsail-origin"([\s\S]*?)\n\s{2}\}\n/.exec(distribution)?.[1] ?? '';

  it('is one gate, off by default, choosing both the protocol and the origin name', () => {
    // Defect caught: https-only turned on against the nip.io name, which no
    // certificate covers, so CloudFront answers every visitor 502; or the
    // name moved to origin.<domain> while the protocol stays http-only.
    expect(cloudfront).toMatch(/variable "enable_origin_https" \{[\s\S]*?type\s+=\s+bool\n[\s\S]*?default\s+=\s+false\n/);
    expect(origin).toMatch(/\n\s+domain_name\s+=\s+var\.enable_origin_https \? "origin\.\$\{var\.domain_name\}" : var\.lightsail_origin_dns\n/);
    expect(origin).toMatch(/\n\s+origin_protocol_policy\s+=\s+var\.enable_origin_https \? "https-only" : "http-only"/);
    expect(origin).toMatch(/\n\s+origin_ssl_protocols\s+=\s+\["TLSv1\.2"\]/);
  });

  it('keeps the origin id the hop check reads', () => {
    // Defect caught: the origin renamed, so the go-live and live-payment
    // guards read no origin and refuse for ever, or read another one.
    const lib = readFileSync(resolve(__dirname, '../../scripts/lib/origin-tls.sh'), 'utf-8');
    expect(lib).toMatch(/\nORIGIN_TLS_ORIGIN_ID="lightsail-origin"\n/);
    expect(origin).not.toBe('');
  });

  it('refuses at plan to switch before the origin record and its certificate name exist', () => {
    // Defect caught: CloudFront pointed at origin.<domain> before the record
    // exists, so every request fails its origin lookup.
    expect(distribution).toMatch(/precondition \{\s*condition\s+=\s+!var\.enable_origin_https \|\| var\.enable_origin_record\n/);
  });

  it('no longer needs the nip.io name once the switch is on', () => {
    // Defect caught: the plaintext shortcut's value still required in the
    // values file after it has stopped being read, so it can never be retired.
    expect(variables).toMatch(/condition\s+=\s+!var\.enable_cloudfront \|\| var\.enable_origin_https \|\| \(var\.lightsail_origin_dns != ""/);
  });
});
