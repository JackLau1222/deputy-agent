import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_LABEL, defaultServicePaths, renderLaunchdPlist, sanitizeProxyEnv, manageService } from '../scripts/service.mjs';
import { restartService } from '../scripts/apply-update.mjs';

test('[REQ-034] launchd plist escapes dynamic strings, keeps logs outside Documents and only copies credential-free proxy env', () => {
  const paths = defaultServicePaths({ home: '/Users/a', repoDir: '/Users/a/Documents/R&<1>', nodePath: '/opt/nvm/a"b/node' });
  assert.equal(paths.outLog, '/Users/a/Library/Logs/deputy-agent/out.log');
  assert.equal(paths.errLog, '/Users/a/Library/Logs/deputy-agent/err.log');
  assert.equal(paths.plistPath, `/Users/a/Library/LaunchAgents/${DEFAULT_LABEL}.plist`);
  const { extraEnv, skipped } = sanitizeProxyEnv({ ALL_PROXY: 'http://user:pass@proxy', no_proxy: 'localhost',
    HTTP_PROXY: 'http://proxy', ANTHROPIC_API_KEY: 'never-copy' });
  assert.deepEqual(extraEnv, { HTTP_PROXY: 'http://proxy', no_proxy: 'localhost' });
  assert.deepEqual(skipped, ['ALL_PROXY']);
  const xml = renderLaunchdPlist({ ...paths, extraEnv });
  assert.match(xml, /R&amp;&lt;1&gt;\/src\/index\.js/);
  assert.match(xml, /a&quot;b\/node/);
  assert.match(xml, /\/Users\/a\/\.local\/bin:\/opt\/homebrew\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin/);
  for (const key of ['RunAtLoad', 'KeepAlive', 'AbandonProcessGroup']) assert.ok(xml.includes(`<key>${key}</key><true/>`));
  assert.doesNotMatch(xml, /never-copy|user:pass|ALL_PROXY/);
  if (process.platform === 'darwin') {
    const lint = spawnSync('/usr/bin/plutil', ['-lint', '--', '-'], { input: xml, encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  }
});

test('[REQ-034] login service install/start/stop/restart/uninstall dispatch without a live launchctl', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-service-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const paths = defaultServicePaths({ home, nodePath: '/test/bin/node', repoDir: '/test/repo' });
  const calls = [];
  let loaded = false;
  const run = (bin, args) => {
    calls.push([bin, ...args]);
    return { status: args[0] === 'print' && !loaded ? 113 : 0, stdout: '' };
  };
  const action = (name) => manageService(name, { paths, platform: 'darwin', uid: 502, env: {}, run, print: () => {} });
  const target = `gui/502/${DEFAULT_LABEL}`;
  action('install');
  assert.deepEqual(calls.splice(0), [['plutil', '-lint', paths.plistPath], ['launchctl', 'bootout', target],
    ['launchctl', 'enable', target], ['launchctl', 'bootstrap', 'gui/502', paths.plistPath]]);
  assert.ok(fs.existsSync(paths.logDir));
  assert.equal(fs.statSync(paths.plistPath).mode & 0o777, 0o644);
  action('start'); loaded = true; action('start'); action('restart'); action('status'); action('stop'); action('uninstall');
  assert.deepEqual(calls.map((args) => args.slice(1)), [['print', target], ['bootstrap', 'gui/502', paths.plistPath],
    ['print', target], ['kickstart', target], ['kickstart', '-k', target], ['print', target], ['bootout', target], ['bootout', target]]);
  assert.equal(fs.existsSync(paths.plistPath), false);
});

test('[REQ-034] updater restarts the launchd label or Linux user service', () => {
  const calls = [];
  const run = (bin, args) => { calls.push([bin, ...args]); return { status: 0 }; };
  assert.equal(restartService({ platform: 'darwin', uid: 502, label: 'custom.label', run }).ok, true);
  assert.equal(restartService({ platform: 'linux', uid: 502, run }).ok, true);
  assert.deepEqual(calls, [['launchctl', 'kickstart', '-k', 'gui/502/custom.label'], ['systemctl', '--user', 'restart', 'deputy-agent']]);
});
