import { spawn } from 'node:child_process';

function captureTail(stream, maxBytes) {
  const chunks = [];
  let length = 0;
  stream.on('data', (chunk) => {
    if (maxBytes === 0) return;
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
  return () => Buffer.concat(chunks, length).toString('utf8');
}

/** Run a command in its own process group and terminate the group on timeout. */
export function runGrouped(cmd, args, { cwd, env, timeoutMs, maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('maxBytes must be a non-negative integer');
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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

    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        escalation = setTimeout(() => killGroup('SIGKILL'), 5000);
        escalation.unref?.();
      }, timeoutMs)
      : undefined;

    child.on('error', (err) => { error ??= err; });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(escalation);
      resolve({ code, signal, timedOut, stdout: stdout(), stderr: stderr(), error });
    });
  });
}
