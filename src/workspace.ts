import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

export type Change = { file: string; before: string | null; after: string | null; mode?: number };
const blocked =
  /^(?:\.|node_modules$|dist$|build$|out$|vendor$|coverage$|__pycache__$|credentials?\b|secrets?\b|id_rsa|id_ed25519)|\.(?:p12|pem|key|pfx|keystore|kdbx|sqlite|db|log|vsix|map)$|[\x00-\x1f\x7f\\:\u202a-\u202e\u2066-\u2069]/i;
const maxSize = 256 * 1024;
export class Workspace {
  readonly root: string;
  constructor(
    folder: string,
    private readonly dirty: (file: string) => boolean = () => false,
  ) {
    this.root = fs.realpathSync(folder);
  }
  resolve(file: string, dir = false) {
    if (dir && file === '.') return this.root;
    if (!file || path.isAbsolute(file) || file.length > 1024)
      throw Error('Use a relative workspace path.');
    let target = this.root;
    const parts = file.split('/');
    for (const [i, part] of parts.entries()) {
      if (!part || blocked.test(part) || part.trim() !== part)
        throw Error('Invalid or excluded workspace path.');
      target = path.join(target, part);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isSymbolicLink()) throw Error('Symbolic links are excluded.');
      if (dir || i < parts.length - 1) {
        if (!stat.isDirectory()) throw Error('Expected a directory.');
      } else if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxSize)
        throw Error('Expected a small, unlinked text file.');
    }
    return target;
  }
  snapshot(file: string) {
    const target = this.resolve(file);
    if (this.dirty(target)) throw Error('Save or discard unsaved changes first.');
    if (!fs.existsSync(target)) return null;
    const data = fs.readFileSync(target);
    const text = data.toString('utf8');
    if (data.includes(0) || !Buffer.from(text).equals(data))
      throw Error('Only UTF-8 text is supported.');
    return text;
  }
  inspect(file: string, query?: string) {
    const start = this.resolve(file, true);
    const results: string[] = [];
    let budget = 1400,
      bytes = 0;
    const visit = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (--budget < 0 || results.length >= 150 || bytes > 8 * 1024 * 1024) return;
        if (blocked.test(e.name) || e.isSymbolicLink()) continue;
        const p = path.join(dir, e.name),
          rel = path.relative(this.root, p).split(path.sep).join('/');
        if (!query) results.push(rel + (e.isDirectory() ? '/' : ''));
        else if (e.isDirectory()) visit(p);
        else if (e.isFile()) {
          let text: string | null;
          try {
            text = this.snapshot(rel);
          } catch {
            continue;
          }
          if (!text) continue;
          bytes += Buffer.byteLength(text);
          const lines = text.split('\n');
          for (let i = 0; i < lines.length && results.length < 150; i++) {
            const at = lines[i].indexOf(query);
            if (at >= 0)
              results.push(rel + ':' + (i + 1) + ' ' + lines[i].slice(Math.max(0, at - 60), at + 180));
          }
        }
      }
    };
    visit(start);
    if (budget <= 0 || results.length >= 150 || bytes > 8 * 1024 * 1024)
      results.push('[scan limit reached]');
    return results.join('\n') || '(empty)';
  }
  prepare(action: string, file: string, value: string, find?: string): Change {
    const before = this.snapshot(file);
    if (action === 'create' && before !== null) throw Error('File already exists.');
    if (action !== 'create' && before === null) throw Error('File does not exist.');
    let after: string | null = value;
    if (action === 'delete') after = null;
    else if (action === 'replace') {
      if (
        !find ||
        before === null ||
        !before.includes(find) ||
        before.indexOf(find) !== before.lastIndexOf(find)
      )
        throw Error('Replacement requires exactly one match.');
      after = before.replace(find, () => value);
    } else if (action !== 'create' && action !== 'write') throw Error('Unknown edit.');
    if (after === before) throw Error('No change.');
    if (
      after !== null &&
      (after.includes('\0') ||
        Buffer.byteLength(after) > maxSize ||
        Buffer.from(after).toString() !== after)
    )
      throw Error('Invalid text or size.');
    return {
      file,
      before,
      after,
      mode: before === null ? undefined : fs.statSync(this.resolve(file)).mode & 0o777,
    };
  }
  apply({ file, before, after, mode: restoreMode }: Change) {
    if (this.snapshot(file) !== before) throw Error('File changed since review. No changes applied.');
    const target = this.resolve(file);
    if (after === null) {
      fs.unlinkSync(target);
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    this.resolve(file);
    if (before === null) {
      fs.writeFileSync(target, after, { flag: 'wx', mode: restoreMode ?? 0o600 });
      return;
    }
    // Keep the existing permissions while replacing the file atomically.
    const temp = path.join(path.dirname(target), '.muse-' + randomUUID());
    const mode = fs.statSync(target).mode & 0o777;
    fs.writeFileSync(temp, after, { flag: 'wx', mode: 0o600 });
    try {
      fs.chmodSync(temp, mode);
      if (this.snapshot(file) !== before) throw Error('File changed during edit.');
      fs.renameSync(temp, target);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }
}
export function runCommand(cwd: string, args: string[], signal: AbortSignal, timeout = 90000) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'HOME',
    'USER',
    'LANG',
    'TMPDIR',
    'SystemRoot',
    'TEMP',
    'TMP',
    'APPDATA',
    'LOCALAPPDATA',
  ])
    if (process.env[key]) env[key] = process.env[key];
  env.NO_COLOR = '1';
  return new Promise<string>((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(args[0], args.slice(1), {
      windowsHide: true,
      cwd,
      env,
      detached: group,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '',
      reason = '';
    const capture = (chunk: string) => {
      output = (output + chunk).slice(-12000);
    };
    child.stdout.setEncoding('utf8').on('data', capture);
    child.stderr.setEncoding('utf8').on('data', capture);
    const kill = () => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => {
      reason = 'Timed out';
      kill();
    }, timeout);
    signal.addEventListener('abort', kill, { once: true });
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      if (signal.aborted) reject(signal.reason);
      else resolve((reason || 'Exit ' + code) + '\n' + output);
    });
  });
}
