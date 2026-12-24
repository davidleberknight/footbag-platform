/**
 * Record, in a test's own home directory, that this machine's disk is
 * encrypted, so a suite driving a script that downloads a private copy meets
 * only the question it is about. The record is the one the scripts read.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { hostname } from 'node:os';

/** This machine as the record names it: the machine id, else the host name. */
function thisMachine(): string {
  try {
    const id = fs.readFileSync('/etc/machine-id', 'utf8').replace(/\s/g, '');
    if (id) return id;
  } catch {
    // no machine id on this system
  }
  return hostname();
}

export function attestEncryptedDisk(home: string): void {
  const dir = path.join(home, '.config', 'footbag');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'dev-copy-attestation'), `disk_encrypted=yes\nmachine=${thisMachine()}\n`, { mode: 0o600 });
}
