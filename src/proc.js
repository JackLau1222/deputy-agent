import { spawn } from 'node:child_process';

function captureTail(stream, maxBytes) {
  const chunks = [];
  let truncated = false;
  let length = 0;
  stream.on('data', (chunk) => {
    if (length + chunk.length > maxBytes) truncated = true;
    chunks.push(chunk);
    length += chunk.length;
    while (length > maxBytes) {
      const excess = length - maxBytes;
      const first = chunks[0];
      if (first.length <= excess) {
        chunks.shift();
        length -= first.length;
      } else {
        chunks[0] = first.subarray(excess);
        length -= excess;
      }
    }
  });
  return { text: () => Buffer.concat(chunks, length).toString('utf8'), truncated: () => truncated };
}

/** Run a command in its own process group and terminate the group on timeout. */
export function runGrouped(cmd, args, { cwd, env, timeoutMs, maxBytes = 8 * 1024 * 1024, input, signal, abortSignal = 'SIGTERM' } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('maxBytes must be a non-negative integer');
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: null, signal: null, timedOut: false, aborted: true,
      stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, error: null });
    let aborted = false;
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    const stdout = captureTail(child.stdout, maxBytes);
    const stderr = captureTail(child.stderr, maxBytes);
    let timedOut = false;
    let error = null;
    let escalation;

    function killGroup(signal) {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch (err) {
        if (err.code !== 'ESRCH') error ??= err;
      }
    }

    function terminate(sig) {
      clearTimeout(escalation);
      killGroup(sig);
      if (sig !== 'SIGKILL') escalation = setTimeout(() => killGroup('SIGKILL'), 5000).unref();
    }
    function abort() {
      aborted = true;
      terminate(signal.reason === 'SIGKILL' ? 'SIGKILL' : abortSignal);
    }
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        if (!aborted) terminate('SIGTERM');
      }, timeoutMs)
      : undefined;

    child.on('error', (err) => { error ??= err; });
    child.once('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timeout);
      clearTimeout(escalation);
      resolve({ code, signal: exitSignal, timedOut, aborted, stdout: stdout.text(), stderr: stderr.text(),
        stdoutTruncated: stdout.truncated(), stderrTruncated: stderr.truncated(), error });
    });
  });
}
