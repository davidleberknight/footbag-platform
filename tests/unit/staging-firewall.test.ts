/**
 * The staging firewall keeps the administrators' SSH addresses on both SSH
 * ports, and the dev-and-testers' on the routine port, whatever their
 * parameters hold.
 *
 * Port 2222, which every routine connection uses, reads the joined list; port
 * 22 reads the administrators' list beside the Lightsail console alias. If
 * 2222 read only the dev-and-testers' addresses, or the join dropped the
 * administrators' list, the next apply would lock every administrator out of
 * staging over SSH; if it dropped the dev-and-testers', they would be locked
 * out. Port 22 listing the dev-and-testers as well is what overran the
 * instance's address cap, and leaving it empty could admit every address.
 *
 * Read from the HCL as text, as the job-role policy tests are: the suite has no
 * initialized tree and no credential, by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(__dirname, '../../terraform/staging/lightsail.tf'), 'utf-8');

/** Each port_info block's text, keyed by its from_port. */
function portBlocks(): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of source.matchAll(/\n\s+port_info \{([\s\S]*?)\n\s+\}/g)) {
    const port = /from_port\s+=\s+(\d+)/.exec(m[1]);
    expect(port, 'a port_info block with no from_port').toBeTruthy();
    out.set(Number(port![1]), m[1]);
  }
  return out;
}

describe('the staging firewall keeps the administrators on SSH', () => {
  it('joins the administrators\' list ahead of the dev-and-testers\' and drops neither', () => {
    expect(source).toMatch(
      /\n\s+ssh_cidrs\s+=\s+distinct\(concat\(var\.operator_cidrs, local\.dev_tester_cidrs\)\)/,
    );
  });

  it('admits that joined list, and only it, on the routine SSH port', () => {
    const block = portBlocks().get(2222);
    expect(block, 'no port_info for 2222').toBeTruthy();
    expect(block, 'port 2222').toMatch(/\n\s+cidrs\s+=\s+local\.ssh_cidrs\s*(\n|$)/);
  });

  it('admits the administrators\' list and the console alias, and nothing wider, on port 22', () => {
    const block = portBlocks().get(22);
    expect(block, 'no port_info for 22').toBeTruthy();
    expect(block, 'port 22').toMatch(/\n\s+cidrs\s+=\s+var\.operator_cidrs\s*(\n|$)/);
    expect(block, 'port 22').toMatch(/cidr_list_aliases\s+=\s+\["lightsail-connect"\]/);
  });
});

/** The firewall's web ports, static and gated, from a tree's lightsail.tf: each
 *  port's address list, and for a gated port the for_each ternary that opens it. */
function webPorts(tf: string): Map<number, { cidrs: string; gate?: { variable: string; openWhen: boolean } }> {
  const out = new Map<number, { cidrs: string; gate?: { variable: string; openWhen: boolean } }>();
  for (const m of tf.matchAll(/\n\s+port_info \{([\s\S]*?)\n\s+\}/g)) {
    const port = Number(/from_port\s+=\s+(\d+)/.exec(m[1])![1]);
    out.set(port, { cidrs: /\n\s+cidrs\s+=\s+(\S+)/.exec(m[1])![1] });
  }
  for (const m of tf.matchAll(/\n\s+dynamic "port_info" \{([\s\S]*?)\n\s{2}\}/g)) {
    const each = /for_each\s+=\s+var\.(\w+) \? (\[\d*\]) : (\[\d*\])/.exec(m[1]);
    expect(each, 'a dynamic port_info whose for_each is not one gate\'s ternary').toBeTruthy();
    const openWhen = each![2] !== '[]';
    const port = Number((openWhen ? each![2] : each![3]).slice(1, -1));
    out.set(port, { cidrs: /\n\s+cidrs\s+=\s+(\S+)/.exec(m[1])![1], gate: { variable: each![1], openWhen } });
  }
  return out;
}

describe('port 80 admits CloudFront within the instance address cap, in both trees', () => {
  for (const tree of ['staging', 'production']) {
    const tf = readFileSync(resolve(__dirname, `../../terraform/${tree}/lightsail.tf`), 'utf-8');
    const ports = webPorts(tf);
    const preconditions = [...tf.matchAll(/\n\s+precondition \{([\s\S]*?)\n\s+\}/g)].map((m) => m[1]);

    // Defect caught: port 80 goes back to one entry per origin-facing range, the
    // firewall overruns Lightsail's 60-entry cap, and every apply is refused.
    it(`${tree}: port 80 reads the collapsed CloudFront list`, () => {
      expect(ports.get(80)?.cidrs, 'port 80').toBe('local.cloudfront_port_cidrs');
    });

    // Defect caught: a container from another service, another region's list, or
    // wider than /16 is admitted, opening port 80 beyond CloudFront's own space.
    it(`${tree}: widens only to CloudFront's own GLOBAL ranges of /16 or narrower`, () => {
      const edge = /\n\s+cloudfront_edge_blocks\s+=\s+\[([\s\S]*?)\n\s{2}\]/.exec(tf);
      expect(edge, 'no cloudfront_edge_blocks local').toBeTruthy();
      expect(edge![1]).toMatch(/if prefix\.service == "CLOUDFRONT" && prefix\.region == "GLOBAL"\n/);
      expect(edge![1]).toMatch(/\n\s+if tonumber\(split\("\/", cidr\)\[1\]\) >= 16$/);
    });

    // Defect caught: a selection mistake leaves an origin-facing range uncovered
    // and CloudFront's requests from it are dropped while the plan reads clean.
    it(`${tree}: refuses to apply a port-80 list that leaves an origin-facing range out`, () => {
      expect(preconditions.some((p) => /condition\s+=\s+local\.cloudfront_origin_facing_covered\n/.test(p))).toBe(true);
    });

    // Defect caught: a port is added, gated or closed without the cap check
    // counting it as it is then, so an overrun is refused mid-apply rather than
    // at plan, or a closed port's room is never given back. The cap's own
    // expression is evaluated for every setting of the gates the ports read and
    // compared with the address lists the open ports then carry.
    it(`${tree}: the 60-entry cap check counts every open port's addresses, in every gate setting`, () => {
      const cap = preconditions.find((p) => /<= 60\n/.test(p));
      expect(cap, 'no precondition capping the firewall at 60 entries').toBeTruthy();
      const condition = /condition\s+=\s+(.*?) <= 60\n/.exec(cap!)![1];
      const lists = [...new Set([...ports.values()].map((p) => p.cidrs))];
      const gates = [...new Set([...ports.values()].flatMap((p) => (p.gate ? [p.gate.variable] : [])))];
      const sizes = Object.fromEntries(lists.map((l, i) => [l, 100 ** i]));
      for (let combo = 0; combo < 2 ** gates.length; combo++) {
        const setting = Object.fromEntries(gates.map((g, i) => [g, Boolean(combo & (1 << i))]));
        let expected = 0;
        for (const p of ports.values()) {
          if (!p.gate || setting[p.gate.variable] === p.gate.openWhen) expected += sizes[p.cidrs];
        }
        const js = condition
          .replace(/length\(([^)]+)\)/g, (_m, l: string) => {
            expect(sizes[l], `the cap counts ${l}, which no port reads`).toBeDefined();
            return String(sizes[l]);
          })
          .replace(/var\.(\w+)/g, (_m, v: string) => {
            expect(setting[v], `the cap reads var.${v}, which gates no port`).toBeDefined();
            return String(setting[v]);
          });
        expect(/^[\d\s+*()?:truefals]+$/.test(js), `cap expression not evaluable: ${js}`).toBe(true);
        // eslint-disable-next-line no-new-func -- a checked arithmetic and ternary expression
        expect(new Function(`return ${js};`)(), `cap with ${JSON.stringify(setting)}`).toBe(expected);
      }
    });
  }
});

describe('production opens port 443 to CloudFront only once the origin has its own name', () => {
  const tf = readFileSync(resolve(__dirname, '../../terraform/production/lightsail.tf'), 'utf-8');
  const ports = webPorts(tf);

  it('admits the same collapsed CloudFront list as port 80, gated on the origin record', () => {
    // Defect caught: 443 open before any certificate can exist, to addresses
    // beyond CloudFront's, or never opened, so CloudFront's switch to
    // https-only meets a closed port and every visitor gets 502.
    expect(ports.get(443)).toEqual({ cidrs: 'local.cloudfront_port_cidrs', gate: { variable: 'enable_origin_record', openWhen: true } });
  });
});

describe('production closes port 80 only behind its own gate, and only after the https-only switch', () => {
  const tf = readFileSync(resolve(__dirname, '../../terraform/production/lightsail.tf'), 'utf-8');
  const ports = webPorts(tf);
  const preconditions = [...tf.matchAll(/\n\s+precondition \{([\s\S]*?)\n\s+\}/g)].map((m) => m[1]);

  it('keeps port 80 open until close_origin_port_80 is set', () => {
    // Defect caught: port 80 open forever, so the origin still accepts a
    // plaintext request after the hop is encrypted; or closed by a gate that
    // defaults to closed, so the first apply cuts CloudFront off.
    expect(ports.get(80)?.gate).toEqual({ variable: 'close_origin_port_80', openWhen: false });
    expect(tf).toMatch(/variable "close_origin_port_80" \{[\s\S]*?type\s+=\s+bool\n[\s\S]*?default\s+=\s+false\n/);
  });

  it('refuses at plan to close port 80 while CloudFront still reaches the origin over it', () => {
    // Defect caught: port 80 closed with the distribution still http-only, so
    // every visitor gets 502 until someone reopens it.
    expect(preconditions.some((p) => /condition\s+=\s+!var\.close_origin_port_80 \|\| var\.enable_origin_https\n/.test(p))).toBe(true);
  });
});

describe('a replaced instance keeps its address and its firewall, in both trees', () => {
  // A replacement keeps the instance's name, so neither the static address's
  // attachment nor the firewall plans a change from instance_name alone, while
  // Lightsail detaches the address from the instance it deletes and starts the
  // new one on its default rules with SSH and HTTP open to every address.
  // Defect caught: either resource stops being replaced with the instance, or is
  // triggered by the whole instance, whose in-place updates (tags, the snapshot
  // add-on) would then detach the address from a running host.
  const resourceBlock = (tf: string, type: string): string => {
    const start = tf.indexOf(`resource "${type}" "web"`);
    expect(start, type).toBeGreaterThan(-1);
    const next = tf.indexOf('\nresource "', start + 1);
    return tf.slice(start, next === -1 ? undefined : next);
  };
  for (const tree of ['staging', 'production']) {
    const tf = readFileSync(resolve(__dirname, `../../terraform/${tree}/lightsail.tf`), 'utf-8');
    for (const type of ['aws_lightsail_static_ip_attachment', 'aws_lightsail_instance_public_ports']) {
      it(`${tree}: ${type} is replaced when the instance's ARN changes, and only then`, () => {
        expect(resourceBlock(tf, type)).toMatch(/\n\s+replace_triggered_by\s+=\s+\[aws_lightsail_instance\.web\.arn\]/);
      });
    }
  }
});
