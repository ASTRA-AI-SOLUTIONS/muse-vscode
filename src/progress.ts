import { createHash } from 'node:crypto';
export interface Progress {
  task: string;
  mode: 'agent' | 'edit';
  limit: number;
  steps: number;
  chars: number;
  recent: string[];
  result: string;
  complete: boolean;
  plan: string[];
  current: number;
}
export function start(task: string, mode: Progress['mode'], limit = 0): Progress {
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Choose a valid step budget.');
  return {
    task,
    mode,
    limit,
    steps: 0,
    chars: 0,
    recent: [],
    result: '',
    complete: false,
    plan: [],
    current: 0,
  };
}
export function recap(p: Progress) {
  return JSON.stringify({
    goal: p.task,
    steps: p.steps,
    plan: p.plan,
    completed: p.current,
    recent: p.recent.slice(-10),
    lastResult: p.result,
  });
}
export class LoopGuard {
  private requests: string[] = [];
  private failures = 0;
  check(req: Record<string, unknown>) {
    const key = createHash('sha256')
      .update(
        JSON.stringify(
          Object.keys(req)
            .sort()
            .filter((k) => !['id', 'plan', 'completed'].includes(k))
            .map((k) => [k, req[k]]),
        ),
      )
      .digest('hex');
    this.requests.push(key);
    if (this.requests.length > 12) this.requests.shift();
    for (let n = 1; n <= 4; n++) {
      const a = this.requests.slice(-n).join('');
      if (this.requests.length >= 3 * n && this.requests.slice(-3 * n).join('') === a.repeat(3))
        return true;
    }
    return false;
  }
  failed(error: boolean) {
    this.failures = error ? this.failures + 1 : 0;
    return this.failures >= 4;
  }
}
