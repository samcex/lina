// Build stable releases off to the side. The launcher and systemd keep their
// original path, and a single rename switches which bundle they start.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { paths } from '../server/paths.js';
import { LINA_VERSION } from '../shared/types.js';
import { clientFor, discoverDaemon, selfEntry, startDaemon, stopDaemon } from './daemon-control.js';

const repo = 'samcex/lina';
const exec = promisify(execFile);
const semver = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
type Release = { version: string; commit: string; apk?: string };

export function newer(version: string, current: string): boolean {
  if (!semver.test(version) || !semver.test(current)) throw new Error('Invalid LINA version.');
  const a = version.split('.').map(Number), b = current.split('.').map(Number);
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

async function download(url: string) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'lina/' + LINA_VERSION }, signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw new Error('Cannot reach GitHub. Check your internet connection and try again.'); });
  if (!response.ok) throw new Error('GitHub returned HTTP ' + response.status + '. Check your connection and retry later.');
  return response;
}

export async function latestRelease(): Promise<Release> {
  const response = await download('https://api.github.com/repos/' + repo + '/releases/latest');
  const data = await response.json() as {
    tag_name: string; target_commitish: string; prerelease: boolean; draft: boolean;
    assets?: Array<{ name: string; digest?: string }>;
  };
  const version = data.tag_name?.slice(1);
  if (data.draft || data.prerelease || data.tag_name?.[0] !== 'v' || !semver.test(version)
    || !/^[a-f0-9]{40}$/.test(data.target_commitish)) {
    throw new Error('GitHub did not return a stable LINA release pinned to a commit.');
  }
  return { version, commit: data.target_commitish, apk: data.assets?.find((a) => a.name === 'lina.apk')?.digest };
}

async function run(cwd: string, file: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  // This command may be called from inside an unrelated Git worktree or hook.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  return (await exec(file, args, { cwd, env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
}

async function buildRelease(dir: string, release: Release) {
  const tag = 'v' + release.version;
  const source = join(dir, 'source');
  console.log('Fetching LINA ' + tag + ' from GitHub…');
  await run(dir, 'git', ['clone', '--quiet', '--no-checkout', '--single-branch', '--branch', tag, 'https://github.com/' + repo + '.git', source]);
  if (await run(source, 'git', ['rev-parse', 'HEAD']) !== release.commit) {
    throw new Error('The Git tag does not match the published release commit. Update cancelled.');
  }
  await run(source, 'git', ['checkout', '--quiet', '--detach']);
  const patch = join(dirname(dir), 'local.patch');
  if (existsSync(patch)) {
    console.log('Applying local customizations…');
    try { await run(source, 'git', ['apply', '--3way', patch]); }
    catch { throw new Error('Local customizations could not be applied. Review dist/releases/local.patch. The installed version is unchanged.'); }
  }
  if (release.apk) {
    const apk = await download('https://github.com/' + repo + '/releases/download/' + tag + '/lina.apk');
    const bytes = Buffer.from(await apk.arrayBuffer());
    if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== release.apk) {
      throw new Error('The Android download failed its checksum. Update cancelled.');
    }
    writeFileSync(join(source, 'web/public/lina.apk'), bytes);
  }
  console.log('Installing locked dependencies and building the CLI and web app…');
  const flags = ['--ignore-scripts', '--no-audit', '--no-fund'];
  await run(source, 'npm', ['ci', '--include=dev', ...flags]);
  await run(source, 'npm', ['run', 'build']);
  await run(source, 'npm', ['prune', '--omit=dev', ...flags]);
  for (const part of ['package.json', 'node_modules', 'dist']) renameSync(join(source, part), join(dir, part));
  rmSync(source, { recursive: true, force: true });
}

async function idleDaemon(): Promise<boolean> {
  const d = await discoverDaemon();
  if (d.state === 'absent' || (d.state === 'stale' && d.reason === 'dead_pid')) return false;
  if (d.state !== 'running') throw new Error('LINA is unresponsive. Check `lina daemon status` before updating.');
  if (d.busy || (await clientFor(d.info).sessions()).some((s) => s.status === 'running')) {
    throw new Error('Agents are working. Run `lina update` again when they finish or pause.');
  }
  return true;
}

// A dead updater leaves a dangling link which neither blocks work nor owns the lock.
function lock(path: string) {
  const target = '/proc/' + process.pid;
  try { symlinkSync(target, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (existsSync(path) || !/^\/proc\/\d+$/.test(readlinkSync(path))) throw new Error('Another LINA update is in progress.');
    unlinkSync(path);
    symlinkSync(target, path);
  }
  return () => { if (readlinkSync(path) === target) unlinkSync(path); };
}

const defaults = {
  latest: latestRelease, build: buildRelease, idle: idleDaemon, stop: () => stopDaemon(),
  start: async () => (await startDaemon({ timeoutMs: 20_000 })).version,
  guard: () => paths.updateGuard,
};

async function verify(entry: string, version: string) {
  if (await run(dirname(entry), process.execPath, [entry, '--version']) !== 'lina ' + version) {
    throw new Error('Unexpected installed version. Run the update again from the installed LINA command.');
  }
}

async function activate(entry: string, dir: string, version: string, deps: typeof defaults) {
  const previous = join(dir, 'previous.js');
  const next = join(dir, 'next.js');
  copyFileSync(entry, previous);
  writeFileSync(next, "import './releases/" + basename(dir) + "/dist/lina.js';\n");
  const restart = await deps.idle();
  // Finish activation/rollback even if the SSH terminal disconnects.
  const defer = () => {};
  const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const;
  for (const signal of signals) process.on(signal, defer);
  try {
    let switched = false;
    try {
      if (restart) await deps.stop();
      renameSync(next, entry);
      switched = true;
      await verify(entry, version);
      if (restart && (await deps.start()) !== version) throw new Error('Unexpected daemon version after restart.');
    } catch (error) {
      if (switched) {
        renameSync(previous, entry);
        if (restart) await deps.stop();
      }
      if (restart) {
        try { await deps.start(); }
        catch { throw new Error('Restored the previous CLI but the daemon failed to restart. Check `lina daemon logs`.'); }
      }
      throw new Error('Update failed. Restored the previous version. ' + (error as Error).message);
    }
  } finally {
    for (const signal of signals) process.off(signal, defer);
  }
  return restart;
}

export async function updateInstallation(entry: string, current: string, check: boolean, deps = defaults) {
  const release = await deps.latest();
  if (!newer(release.version, current)) {
    console.log('LINA ' + current + ' is up to date.');
    return;
  }
  console.log('LINA ' + current + ' → ' + release.version);
  if (check) { console.log('Run `lina update` to install.'); return; }
  if (process.platform !== 'linux' || !entry.endsWith('/dist/lina.js')) throw new Error('Run the installed LINA command on Linux.');
  const releases = join(dirname(entry), 'releases');
  mkdirSync(releases, { recursive: true, mode: 0o700 });
  const unlock = lock(join(releases, 'lock'));
  try {
    await verify(entry, current);
    await deps.idle();
    const dir = mkdtempSync(join(releases, 'release-'));
    try {
      await deps.build(dir, release);
      if (!existsSync(join(dir, 'dist/web/index.html'))) throw new Error('Web build is missing.');
      await verify(join(dir, 'dist/lina.js'), release.version);
      mkdirSync(dirname(deps.guard()), { recursive: true, mode: 0o700 });
      const resume = lock(deps.guard());
      try {
        const restarted = await activate(entry, dir, release.version, deps);
        console.log('Updated LINA to ' + release.version + (restarted ? ' and restarted the daemon.' : '.'));
      } finally { resume(); }
    } catch (error) {
      // Never delete a bundle if activation succeeded but cleanup failed.
      if (!readFileSync(entry, 'utf8').includes('./releases/' + basename(dir) + '/')) rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    // Keep the current and immediately preceding runtime, including its dependencies.
    const previous = readFileSync(join(dir, 'previous.js'), 'utf8');
    for (const name of readdirSync(releases)) {
      if (!/^release-[a-zA-Z0-9]{6}$/.test(name) || name === basename(dir) || previous.includes('./releases/' + name + '/')) continue;
      const old = join(releases, name);
      if (existsSync(join(old, 'previous.js'))) rmSync(old, { recursive: true, force: true });
    }
  } finally { unlock(); }
}

export async function cmdUpdate(check: boolean) {
  await updateInstallation(selfEntry().script, LINA_VERSION, check);
}
