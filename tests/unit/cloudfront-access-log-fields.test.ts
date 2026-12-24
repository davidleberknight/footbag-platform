/**
 * The CloudFront access log of the site records no query string and no referring
 * address, because either can hold the name a member searched for or the one-time
 * code of an emailed link. Everything else CloudFront records by default is
 * kept, in its standard order, on staging and production alike.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { hclBlocks } from '../fixtures/hclBlocks';

// The fields a CloudFront delivery records when none are named, in order, as the
// log service's own configuration template for CloudFront access logs gives them.
const DEFAULT_FIELDS = [
  'date', 'time', 'x-edge-location', 'sc-bytes', 'c-ip', 'cs-method', 'cs(Host)', 'cs-uri-stem',
  'sc-status', 'cs(Referer)', 'cs(User-Agent)', 'cs-uri-query', 'cs(Cookie)', 'x-edge-result-type',
  'x-edge-request-id', 'x-host-header', 'cs-protocol', 'cs-bytes', 'time-taken', 'x-forwarded-for',
  'ssl-protocol', 'ssl-cipher', 'x-edge-response-result-type', 'cs-protocol-version', 'fle-status',
  'fle-encrypted-fields', 'c-port', 'time-to-first-byte', 'x-edge-detailed-result-type',
  'sc-content-type', 'sc-content-len', 'sc-range-start', 'sc-range-end',
];
const WITHHELD = ['cs-uri-query', 'cs(Referer)'];

function recordedFields(environment: string): string[] {
  const tf = readFileSync(resolve(__dirname, `../../terraform/${environment}/cloudfront.tf`), 'utf-8');
  const delivery = tf.match(/resource "aws_cloudwatch_log_delivery" "platform_access_logs" \{([\s\S]*?)\n\}/)?.[1] ?? '';
  const list = (delivery.match(/\n\s+record_fields\s+=\s+\[([\s\S]*?)\]/)?.[1] ?? '').replace(/^\s*#.*$/gm, '');
  return [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

describe('the site distribution access log', () => {
  it.each(['staging', 'production'])('records every default field on %s except the two that can hold a searched name', (environment) => {
    // Defect caught: a searched name or a live code kept for ninety days in the log bucket,
    // through a withheld field put back or the list dropped, which returns the
    // delivery to the default; or an incident with a field missing or shifted;
    // or something new recorded about visitors that nobody decided to keep.
    expect(recordedFields(environment)).toEqual(DEFAULT_FIELDS.filter((field) => !WITHHELD.includes(field)));
  });

  it.each(['staging', 'production'])('is the only access log the site distribution writes on %s', (environment) => {
    // Defect caught: a second log of the same requests, by another delivery or
    // by the distribution's own logging, which records the default fields and
    // so the query string and the referring address.
    const dir = resolve(__dirname, `../../terraform/${environment}`);
    const blocks = readdirSync(dir)
      .filter((file) => file.endsWith('.tf'))
      .flatMap((file) => hclBlocks(readFileSync(resolve(dir, file), 'utf-8'), 'resource'));
    const naming = (type: string, reference: string): string[] =>
      blocks.filter((b) => b.type === type && b.body.includes(reference)).map((b) => b.name);
    expect(naming('aws_cloudwatch_log_delivery_source', 'aws_cloudfront_distribution.main[')).toEqual(['platform_access_logs']);
    expect(naming('aws_cloudwatch_log_delivery', 'aws_cloudwatch_log_delivery_source.platform_access_logs[')).toEqual(['platform_access_logs']);
    const site = blocks.find((b) => b.type === 'aws_cloudfront_distribution' && b.name === 'main');
    expect(site, 'the site distribution').toBeDefined();
    expect(site!.body).not.toMatch(/^\s*(logging_config\s*\{|realtime_log_config_arn\s*=)/m);
  });
});
