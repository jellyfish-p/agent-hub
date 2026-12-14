import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { release, version } from 'node:os';

function details(): string {
  if (process.platform === 'darwin') {
    return execFileSync('/usr/bin/sw_vers', ['-productVersion'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  }
  if (process.platform === 'win32') return version();
  if (process.platform === 'linux') {
    try {
      return readFileSync('/etc/os-release', 'utf8');
    } catch {
      return readFileSync('/usr/lib/os-release', 'utf8');
    }
  }
  return '';
}

export function systemLabel(platform: NodeJS.Platform, kernel: string, detail: string) {
  if (platform === 'darwin') {
    const product = /^(\d+)(?:\.(\d+))?(?:\.\d+)*$/.exec(detail.trim());
    if (!product) return 'macOS';
    const [, major, minor] = product;
    return 'macOS ' + (major === '10' && minor ? major + '.' + minor : major);
  }
  if (platform === 'win32') {
    const server = /Windows Server(?: \d{4})?/i.exec(detail);
    if (server) return server[0];
    // Windows 10 and 11 both report NT 10.0. The first Windows 11 build was 22000.
    const build = /^10\.0\.(\d+)/.exec(kernel);
    return build ? (Number(build[1]) >= 22000 ? 'Windows 11' : 'Windows 10') : 'Windows';
  }
  if (platform === 'linux') {
    // Parse only the display fields, never source os-release as a shell script.
    const fields: Record<string, string> = {};
    for (const line of detail.split(/\r?\n/)) {
      const match = /^(NAME|VERSION_ID|PRETTY_NAME)=(.*)$/.exec(line);
      if (match) fields[match[1]] = match[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    }
    const { NAME: name, VERSION_ID: id, PRETTY_NAME: pretty } = fields;
    const text = name && id ? name + ' ' + id : pretty || name;
    if (!text || /\p{C}/u.test(text) || [...text].length > 48) return 'Linux';
    return text;
  }
  return platform;
}

let cached: string | undefined;
export function hostSystem() {
  if (!cached) {
    let detail = '';
    try {
      detail = details();
    } catch {
      // Missing system utilities in a minimal installation must not prevent login.
    }
    cached = systemLabel(process.platform, release(), detail);
  }
  return cached;
}
