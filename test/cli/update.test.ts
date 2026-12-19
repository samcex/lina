import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs, validateCommand } from '../../src/cli/args.js';
import { latestRelease, newer, updateInstallation } from '../../src/cli/update.js';

const temp: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('lina update', () => {
  it('recognizes the command, rejects prompts and keeps --check local', () => {
    expect(parseArgs(['update'])).toMatchObject({ command: 'update', flags: {} });
    expect(parseArgs(['update', '--check']).flags.check).toBe(true);
    for (const args of [['update', 'something'], ['update', '--mock'], ['update', '--live'], ['doctor', '--check']]) {
      expect(() => validateCommand(parseArgs(args))).toThrow();
    }
  });
  it('compares releases numerically, never downgrading', () => {
    expect(newer('0.10.0', '0.9.99')).toBe(true);
    expect(newer('0.1.9', '0.1.10')).toBe(false);
    expect(newer('1.0.0', '1.0.0')).toBe(false);
  });
  it('requires a published stable tag pinned to a commit', async () => {
    const release = { tag_name: 'v0.1.22', target_commitish: 'a'.repeat(40) };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    fetch.mockResolvedValueOnce(Response.json(release));
    expect((await latestRelease()).version).toBe('0.1.22');
    for (const change of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.0.1-rc1' }, { target_commitish: 'main' }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...release, ...change }));
      await expect(latestRelease()).rejects.toThrow(/stable/);
    }
    fetch.mockResolvedValueOnce(new Response('', { status: 429 }));
    await expect(latestRelease()).rejects.toThrow(/429/);
    fetch.mockRejectedValueOnce(new Error('fetch failed'));
    await expect(latestRelease()).rejects.toThrow(/Cannot reach GitHub/);
  });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lina-updater '));
  temp.push(root);
  const entry = join(root, 'dist/lina.js'), releases = join(root, 'dist/releases');
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const bundle = (v: string) => 'console.log("lina ' + v + '");\n';
  writeFileSync(entry, bundle('1.0.0'));
  const guard = () => join(root, 'data/update-in-progress');
  const latest = vi.fn(async () => ({ version: '1.0.1', commit: 'a'.repeat(40) }));
  const deps = {
    latest, guard, idle: vi.fn(async () => false),
    stop: vi.fn(async () => 'stopped' as const),
    start: vi.fn(async () => '1.0.1'),
    build: vi.fn(async (dir: string, release: { version: string }) => {
      mkdirSync(join(dir, 'dist/web'), { recursive: true });
      writeFileSync(join(dir, 'dist/web/index.html'), 'web');
      writeFileSync(join(dir, 'dist/lina.js'), bundle(release.version));
    }),
  };
  const update = (check = false, current = '1.0.0') => updateInstallation(entry, current, check, deps);
  const version = () => execFileSync(process.execPath, [entry, '--version'], { encoding: 'utf8' }).trim();
  return { deps, update, version, releases, entry };
}

describe.runIf(process.platform === 'linux')('Linux runtime swap', () => {
  it('does nothing on check, same version or older release', async () => {
    const { deps, update, releases } = fixture();
    await update(true);
    await update(false, '1.0.1');
    await update(false, '2.0.0');
    expect(deps.idle).not.toHaveBeenCalled();
    expect(deps.build).not.toHaveBeenCalled();
    expect(existsSync(releases)).toBe(false);
  });
  it('activates repeated updates, keeps one previous build and leaves a stopped daemon alone', async () => {
    const { deps, update, releases, version } = fixture();
    for (let n = 1; n <= 3; n++) {
      deps.latest.mockResolvedValue({ version: '1.0.' + n, commit: 'a'.repeat(40) });
      await update(false, '1.0.' + (n - 1));
      expect(version()).toBe('lina 1.0.' + n);
    }
    expect(readdirSync(releases)).toHaveLength(2);
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.stop).not.toHaveBeenCalled();
    expect(existsSync(deps.guard())).toBe(false);
  });
  it('checks for work again under the guard, including work started during the build', async () => {
    const { deps, update, version } = fixture();
    deps.idle.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      expect(existsSync(deps.guard())).toBe(true);
      throw new Error('busy');
    });
    await expect(update()).rejects.toThrow('busy');
    expect(version()).toBe('lina 1.0.0');
    expect(deps.stop).not.toHaveBeenCalled();
    expect(existsSync(deps.guard())).toBe(false);
  });
  it('fails before stopping if a build failed or reported the wrong version', async () => {
    const { deps, update, version, releases } = fixture();
    deps.idle.mockResolvedValue(true);
    deps.build.mockRejectedValueOnce(new Error('failed build'));
    await expect(update()).rejects.toThrow('failed build');
    const build = deps.build.getMockImplementation()!;
    deps.build.mockImplementationOnce((dir) => build(dir, { version: '0.9.0' }));
    await expect(update()).rejects.toThrow(/Unexpected/);
    expect(version()).toBe('lina 1.0.0');
    expect(deps.stop).not.toHaveBeenCalled();
    expect(readdirSync(releases)).toHaveLength(0);
  });
  it('restarts a healthy daemon and restores the entry after a failed restart', async () => {
    const { deps, update, version, entry } = fixture();
    deps.idle.mockResolvedValue(true);
    await update();
    expect(deps.start).toHaveBeenCalledTimes(1);
    const old = readFileSync(entry, 'utf8');
    deps.latest.mockResolvedValue({ version: '1.0.2', commit: 'a'.repeat(40) });
    deps.start.mockRejectedValueOnce(new Error('bad startup'));
    await expect(update(false, '1.0.1')).rejects.toThrow(/Restored.*bad startup/);
    expect(readFileSync(entry, 'utf8')).toBe(old);
    expect(version()).toBe('lina 1.0.1');
    expect(deps.start).toHaveBeenCalledTimes(3);
    expect(existsSync(deps.guard())).toBe(false);
  });
  it('rejects overlapping updates and recovers from a dead updater', async () => {
    const { deps, update, releases } = fixture();
    mkdirSync(releases);
    symlinkSync('/proc/999999999', join(releases, 'lock'));
    deps.idle.mockImplementationOnce(async () => {
      await expect(update()).rejects.toThrow(/in progress/);
      return false;
    });
    await update();
    expect(deps.build).toHaveBeenCalledTimes(1);
  });
});
