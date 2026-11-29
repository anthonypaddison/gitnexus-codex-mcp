import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { loadContextConfig, saveContextConfig, validateRepositoryRoot, type ContextConfig } from '../../../src/core/contexts/config.js';

const app = process.env.GITNEXUS_CONTEXT_TEST_APP;
const acceptance = app ? it : it.skip;
const hosted = process.env.GITNEXUS_HOSTED_ACCEPTANCE === '1';
const tools = ['query', 'context', 'detect_changes', 'impact', 'route_map', 'tool_map', 'shape_check', 'api_impact'];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000 }).trim();

function children(pid: number): number[] {
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
  } catch {
    return [];
  }
}

async function exited(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function snapshot(root: string) {
  const index = path.join(root, '.gitnexus');
  const files = (await fs.readdir(index, { recursive: true })).sort();
  return Promise.all(files.map(async (file) => {
    const name = path.join(index, file);
    const stat = await fs.lstat(name);
    return [file, stat.mode, stat.isFile() ? createHash('sha256').update(await fs.readFile(name)).digest('hex') : 'directory'];
  }));
}

acceptance('isolates independent real indexes and preserves the hardened launcher lifecycle', async () => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-context-test-')));
  const parent = path.join(temp, 'repositories');
  const policy = path.join(temp, 'contexts.yaml');
  const launcher = path.join(app!, 'scripts/gitnexus-codex-mcp.mjs');
  const cli = path.join(app!, 'dist/cli/index.js');
  const active = new Set<Client>();
  let raw: ReturnType<typeof spawn> | undefined;
  let rawServer: number | undefined;
  const analysisEnv = {
    ...process.env,
    GITNEXUS_HOME: path.join(temp, 'registry'),
    GITNEXUS_LBUG_EXTENSION_INSTALL: 'load-only',
    PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
  };
  const root = (folder: string) => path.join(parent, folder, 'same-name');
  const call = async (client: Client, name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 12000 });
    const content = reply.content as Array<{text: string}>;
    return { error: reply.isError, text: content[0].text };
  };
  async function connect(env: Record<string, string>) {
    const client = new Client({ name: 'context-acceptance', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [launcher],
      env: { HOME: process.env.HOME!, PATH: analysisEnv.PATH, ...env },
      stderr: 'pipe',
    });
    active.add(client);
    await client.connect(transport);
    expect(transport.pid).toBeTruthy();
    const [server] = children(transport.pid!);
    expect(server).toBeTruthy();
    return { client, launcherPid: transport.pid!, server };
  }
  async function close(connection: Awaited<ReturnType<typeof connect>>) {
    await connection.client.close();
    active.delete(connection.client);
    expect(await exited(connection.launcherPid)).toBe(true);
    expect(await exited(connection.server)).toBe(true);
  }

  try {
    for (const [folder, file] of [['left', 'left.ts'], ['right', 'right.ts'], ['unapproved', 'excluded.ts']]) {
      const repo = root(folder);
      await fs.mkdir(repo, { recursive: true, mode: 0o700 });
      git(repo, 'init', '-q');
      const caller = folder === 'left' ? 'LeftFixtureCaller' : 'RightFixtureCaller';
      await fs.writeFile(path.join(repo, file), [
        'export function ContextNeedle() { return 42; }',
        'export function ' + caller + '() { return ContextNeedle(); }',
        '',
      ].join('\n'));
      git(repo, 'add', '.');
      git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
      if (folder === 'unapproved') continue;
      execFileSync(process.execPath, [cli, 'analyze', '--index-only', repo], {
        cwd: repo, env: analysisEnv, timeout: 25_000, stdio: 'pipe',
      });
      await fs.chmod(path.join(repo, '.gitnexus'), 0o700);
      for (const file of ['meta.json', 'lbug']) await fs.chmod(path.join(repo, '.gitnexus', file), 0o600);
    }
    const before = await Promise.all(['left', 'right'].map((repo) => snapshot(root(repo))));
    const liveRight = path.join(temp, 'live-right');
    git(temp, 'clone', '--quiet', '--no-hardlinks', root('right'), liveRight);
    const committed = 'export function RefreshedNeedle() { return 43; }\n';
    await fs.writeFile(path.join(liveRight, 'right.ts'), committed);
    await fs.writeFile(path.join(liveRight, 'AGENTS.md'), 'Fixture instructions.\n');
    git(liveRight, 'add', 'right.ts', 'AGENTS.md');
    git(liveRight, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'live update');
    const liveHead = git(liveRight, 'rev-parse', 'HEAD');
    const config: ContextConfig = {
      version: 1, parent, activeContext: 'both',
      repositories: {
        left: { root: root('left'), liveRoot: root('left'), identity: await validateRepositoryRoot(root('left'), parent) },
        right: { root: root('right'), liveRoot: liveRight, identity: await validateRepositoryRoot(root('right'), parent) },
      },
      contexts: { both: ['left', 'right'], one: ['right'] },
    };
    await saveContextConfig(config, policy);
    const status = execFileSync(process.execPath, [cli, 'contexts', '--config', policy, 'status'], {
      env: analysisEnv, encoding: 'utf8', timeout: 10_000,
    });
    const leftHead = git(root('left'), 'rev-parse', 'HEAD');
    expect(status).toContain(`left: ready | freshness current | indexed=${leftHead} live=${leftHead}`);
    const indexedRight = git(root('right'), 'rev-parse', 'HEAD');
    expect(status).toContain(`right: ready | freshness behind (by 1) | indexed=${indexedRight} live=${liveHead}`);
    const env = { GITNEXUS_SAFE_CONTEXT_CONFIG: policy };
    const first = await connect(env);
    expect((await first.client.listTools()).tools.map((tool) => tool.name)).toEqual(tools);
    const start = performance.now();
    const reply = await call(first.client, 'query', { query: 'ContextNeedle' });
    const duration = performance.now() - start;
    expect(reply.error).not.toBe(true);
    const report = JSON.parse(reply.text.split('\n\n---')[0]);
    expect(report.repositories.map((item: { repository: string; state: string }) => [item.repository, item.state]))
      .toEqual([['left', 'ready'], ['right', 'ready']]);
    expect(report.repositories[0].freshness).toEqual({
      status: 'current', liveHead: report.repositories[0].indexedRevision,
    });
    expect(report.repositories[1].indexedRevision).toBe(indexedRight);
    expect(report.repositories[1].freshness).toEqual({ status: 'behind', liveHead, commitsBehind: 1 });
    expect(JSON.stringify(report.repositories[0].result)).toContain('left.ts');
    expect(JSON.stringify(report.repositories[0].result)).not.toContain('right.ts');
    expect(JSON.stringify(report.repositories[1].result)).toContain('right.ts');
    expect(JSON.stringify(report.repositories[1].result)).not.toContain('left.ts');
    const rss = execFileSync('ps', ['-o', 'rss=', '-p', String(first.server)], { encoding: 'utf8' }).trim();
    console.log(`Context query: ${Math.round(duration)} ms, ${Buffer.byteLength(reply.text)} bytes, sampled server RSS ${rss} KiB`);
    if (process.platform === 'darwin') {
      for (const pid of [first.launcherPid, first.server]) {
        const network = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-i'], { encoding: 'utf8' });
        expect(network.status).toBe(1);
        expect(network.stderr).toBe('');
      }
    }

    for (let i = 0; i < 5; i++) {
      const repeated = await call(first.client, 'query', { query: 'ContextNeedle' });
      expect(repeated.error).not.toBe(true);
      expect(repeated.text).toContain('left.ts');
      expect(repeated.text).toContain('right.ts');
      if (process.platform === 'darwin') {
        // Assert resource ownership rather than a machine-dependent RSS limit.
        const openFiles = spawnSync('/usr/sbin/lsof', ['-nP', '-p', String(first.server), '-Ffn'], {
          encoding: 'utf8',
        });
        expect(openFiles.status).toBe(0);
        expect(openFiles.stdout).not.toContain('/.gitnexus/lbug');
      }
    }

    if (hosted) {
      const workload = (['left', 'right'] as const).flatMap((repository) => [
        { name: 'query', args: { repository, query: 'ContextNeedle' } },
        { name: 'context', args: { repository, name: 'ContextNeedle' } },
        { name: 'impact', args: { repository, target: 'ContextNeedle', direction: 'upstream' } },
        { name: 'impact', args: { repository, target: repository === 'left' ? 'LeftFixtureCaller' : 'RightFixtureCaller', direction: 'downstream' } },
      ]);
      const times: number[] = [];
      const rssKiB: number[] = [];
      async function runCase(entry: (typeof workload)[number]) {
        const start = performance.now();
        const reply = await call(first.client, entry.name, entry.args);
        const elapsed = performance.now() - start;
        expect(reply.error).not.toBe(true);
        const data = JSON.parse(reply.text.split('\n\n---')[0]);
        expect(data.context).toBe('both');
        expect(data.repositories).toHaveLength(1);
        const row = data.repositories[0];
        const isLeft = entry.args.repository === 'left';
        expect(row.repository).toBe(entry.args.repository);
        expect(row.indexedRevision).toBe(isLeft ? leftHead : indexedRight);
        expect(row.state).toBe('ready');
        expect(row.result?.warning).toBeUndefined();
        const serialized = JSON.stringify(row.result);
        expect(serialized).toContain(isLeft ? 'left.ts' : 'right.ts');
        expect(serialized).not.toContain(isLeft ? 'right.ts' : 'left.ts');
        const caller = isLeft ? 'LeftFixtureCaller' : 'RightFixtureCaller';
        if (entry.name === 'query') {
          expect(serialized).toContain('ContextNeedle');
        } else if (entry.name === 'context') {
          expect(row.result.incoming.calls.some((item: { name: string }) => item.name === caller)).toBe(true);
        } else {
          expect(row.result.byDepth['1'].some((item: { name: string }) =>
            item.name === ('direction' in entry.args && entry.args.direction === 'downstream' ? 'ContextNeedle' : caller),
          )).toBe(true);
        }
        return elapsed;
      }
      function sampleResources() {
        const pid = String(first.server);
        rssKiB.push(Number(execFileSync('ps', ['-o', 'rss=', '-p', pid], { encoding: 'utf8' }).trim()));
        const files = execFileSync('/usr/sbin/lsof', ['-nP', '-p', pid, '-Ffn'], { encoding: 'utf8' });
        expect(files).not.toContain('/.gitnexus/lbug');
        for (const owner of [first.launcherPid, first.server]) {
          const network = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(owner), '-i'], { encoding: 'utf8' });
          expect(network.status).toBe(1);
          expect(network.stderr).toBe('');
        }
      }
      for (const item of workload) await runCase(item);
      sampleResources();
      for (let i = 0; i < 200; i++) {
        times.push(await runCase(workload[i % workload.length]));
        if ((i + 1) % 20 === 0) sampleResources();
      }
      const sorted = [...times].sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
      console.log('Mixed MCP workload:', JSON.stringify({
        calls: sorted.length, medianMs: sorted[sorted.length / 2], p95Ms: p95,
        maxMs: sorted.at(-1), warmupAndEvery20CallsRSSKiB: rssKiB,
      }));
      expect(p95).toBeLessThan(1000);
      expect(await Promise.all(['left', 'right'].map((repo) => snapshot(root(repo))))).toEqual(before);
    }

    for (const args of [
      { context: 'one' }, { repository: 'unapproved' }, { repository: '../unapproved' },
      { repo: root('unapproved') }, { worktree: root('unapproved') }, { liveRoot: root('unapproved') }, { limit: '5' },
    ]) expect((await call(first.client, 'query', { query: 'ContextNeedle', ...args })).error).toBe(true);
    expect((await call(first.client, 'context', { name: 'ContextNeedle' })).error).toBe(true);
    expect((await call(first.client, 'context', { name: 'ContextNeedle', repository: 'right' })).text).toContain('right.ts');
    expect((await call(first.client, 'context', { name: 'ContextNeedle', repository: 'right', file_path: '../excluded.ts' })).error).toBe(true);

    config.activeContext = 'one';
    await saveContextConfig(config, policy);
    expect((await call(first.client, 'query', { query: 'ContextNeedle', context: 'one' })).error).toBe(true);
    await close(first);
    const second = await connect(env);
    expect((await call(second.client, 'query', { query: 'ContextNeedle', repository: 'left' })).error).toBe(true);
    const index = path.join(root('right'), '.gitnexus');
    const db = path.join(index, 'lbug');
    const spare = path.join(temp, 'spare-index');
    await fs.rename(db, spare);
    expect((await call(second.client, 'query', { query: 'ContextNeedle' })).text).toContain('"state": "missing"');
    await fs.symlink(spare, db);
    expect((await call(second.client, 'query', { query: 'ContextNeedle' })).text).toContain('"state": "unsafe"');
    await fs.unlink(db);
    await fs.rename(spare, db);
    await fs.writeFile(db + '.wal', 'synthetic recovery marker', { mode: 0o600 });
    expect((await call(second.client, 'query', { query: 'ContextNeedle' })).text).toContain('"state": "recovery_required"');
    expect(await fs.readFile(db + '.wal', 'utf8')).toBe('synthetic recovery marker');
    await fs.unlink(db + '.wal');
    git(root('right'), '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'stale');
    const stale = await call(second.client, 'query', { query: 'ContextNeedle' });
    expect(stale.text).toContain('"state": "stale"');
    expect(stale.text).toContain('"commitsBehind": 1');

    if (process.platform === 'darwin') {
      git(root('right'), 'update-ref', 'HEAD', indexedRight);
      const liveFile = path.join(liveRight, 'right.ts');
      const dirty = 'export function UncommittedNeedle() { return 44; }\n';
      await fs.writeFile(liveFile, dirty);
      const liveStatus = git(liveRight, '--no-optional-locks', 'status', '--porcelain');
      const registry = path.join(analysisEnv.GITNEXUS_HOME, 'registry.json');
      const registryBefore = await fs.readFile(registry);
      const policyBefore = await fs.readFile(policy);
      if (hosted) {
        const rejected = spawnSync(process.execPath, [cli, 'contexts', '--config', policy, 'refresh', 'right', '--expect-head', indexedRight], {
          env: analysisEnv, timeout: 10_000, encoding: 'utf8',
        });
        expect(rejected.error).toBeUndefined();
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr + rejected.stdout).toMatch(/HEAD|revision/i);
        expect(await fs.readFile(policy)).toEqual(policyBefore);
        expect(await snapshot(root('right'))).toEqual(before[1]);
      }
      const startRefresh = performance.now();
      execFileSync(process.execPath, [cli, 'contexts', '--config', policy, 'refresh', 'right', '--expect-head', liveHead], {
        env: analysisEnv, timeout: 30_000, stdio: 'pipe',
      });
      const refreshMilliseconds = Math.round(performance.now() - startRefresh);
      const updated = await loadContextConfig(policy);
      expect(updated.contexts).toEqual(config.contexts);
      expect(updated.activeContext).toBe('one');
      expect(updated.repositories.left).toEqual(config.repositories.left);
      expect(updated.repositories.right.root).not.toBe(root('right'));
      expect(updated.repositories.right.liveRoot).toBe(liveRight);
      expect(path.relative(parent, updated.repositories.right.root)).not.toMatch(/^\.\./);
      const candidate = updated.repositories.right.root;
      expect((await fs.stat(candidate)).mode & 0o777).toBe(0o700);
      const backup = path.join(path.dirname(candidate), 'previous-contexts.yaml');
      expect((await fs.stat(backup)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(backup)).toEqual(policyBefore);
      expect(await fs.readFile(path.join(candidate, 'right.ts'), 'utf8')).toBe(committed);
      expect(await fs.readFile(path.join(candidate, 'AGENTS.md'), 'utf8')).toBe('Fixture instructions.\n');
      expect(await fs.readdir(candidate)).not.toContain('CLAUDE.md');
      expect(await fs.readdir(candidate)).not.toContain('.claude');
      expect(await fs.readFile(registry)).toEqual(registryBefore);
      expect(await fs.readFile(liveFile, 'utf8')).toBe(dirty);
      expect(git(liveRight, '--no-optional-locks', 'status', '--porcelain')).toBe(liveStatus);
      expect(git(liveRight, 'rev-parse', 'HEAD')).toBe(liveHead);
      const statusAfter = execFileSync(process.execPath, [cli, 'contexts', '--config', policy, 'status'], {
        env: analysisEnv, encoding: 'utf8', timeout: 10_000,
      });
      expect(statusAfter).toContain(`right: ready | freshness current | indexed=${liveHead} live=${liveHead}`);
      expect((await call(second.client, 'query', { query: 'ContextNeedle' })).text).toContain(indexedRight);

      const fresh = await connect(env);
      const refreshed = await call(fresh.client, 'query', { query: 'RefreshedNeedle' });
      const [current] = JSON.parse(refreshed.text.split('\n\n---')[0]).repositories;
      expect(current.indexedRevision).toBe(liveHead);
      expect(current.freshness).toEqual({ status: 'current', liveHead });
      expect(JSON.stringify(current.result)).toContain('RefreshedNeedle');
      await close(fresh);
      if (hosted) {
        expect(await snapshot(root('right'))).toEqual(before[1]);
        const restoredPolicy = path.join(temp, 'restored-contexts.yaml');
        await fs.copyFile(backup, restoredPolicy);
        expect(await fs.readFile(restoredPolicy)).toEqual(policyBefore);
        expect((await fs.stat(restoredPolicy)).mode & 0o777).toBe(0o600);
        await fs.rename(restoredPolicy, policy);
        const restoredConnection = await connect(env);
        const restored = await call(restoredConnection.client, 'query', { repository: 'right', query: 'ContextNeedle' });
        expect(restored.error).not.toBe(true);
        const [original] = JSON.parse(restored.text.split('\n\n---')[0]).repositories;
        expect(original.repository).toBe('right');
        expect(original.state).toBe('ready');
        expect(original.indexedRevision).toBe(indexedRight);
        expect(original.freshness).toEqual({ status: 'behind', liveHead, commitsBehind: 1 });
        expect(JSON.stringify(original.result)).toContain('ContextNeedle');
        expect(JSON.stringify(original.result)).not.toContain('RefreshedNeedle');
        await close(restoredConnection);
        console.log('Snapshot rollback:', JSON.stringify({ refreshed: liveHead, restored: indexedRight, previousIndexUnchanged: true }));
      }
      const storage = (await fs.stat(path.join(candidate, '.gitnexus', 'lbug'))).size;
      console.log(`Synthetic refresh: ${refreshMilliseconds} ms, ${storage} byte graph, previous graph retained`);
    }
    await close(second);

    const single = await connect({ GITNEXUS_SAFE_REPOSITORY: root('left') });
    expect((await single.client.listTools()).tools.map((tool) => tool.name)).toEqual(tools);
    expect((await call(single.client, 'query', { query: 'ContextNeedle' })).text).toContain('left.ts');
    await close(single);

    raw = spawn(process.execPath, [launcher], { env: { ...analysisEnv, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    const initialized = new Promise<void>((resolve, reject) => {
      let stdout = '';
      const timeout = setTimeout(() => reject(new Error('No initialize response')), 8000);
      raw!.stdout!.on('data', (chunk) => {
        stdout += chunk.toString();
        if (!stdout.includes('\n')) return;
        clearTimeout(timeout);
        try {
          if (!JSON.parse(stdout.split('\n')[0]).result) throw new Error('Initialize failed');
          resolve();
        } catch (err) { reject(err); }
      });
    });
    raw.stdin!.on('error', () => {});
    raw.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    } }) + '\n');
    await initialized;
    [rawServer] = children(raw.pid!);
    expect(rawServer).toBeTruthy();
    raw.kill('SIGKILL');
    expect(await exited(rawServer!)).toBe(true);
    rawServer = undefined;
    expect(await Promise.all(['left', 'right'].map((repo) => snapshot(root(repo))))).toEqual(before);
  } finally {
    raw?.stdin?.destroy();
    if (raw?.exitCode === null && raw.signalCode === null) raw.kill('SIGKILL');
    if (rawServer && !(await exited(rawServer))) {
      // Kill only the test's own server, identified by the unique policy path.
      const command = execFileSync('ps', ['-p', String(rawServer), '-o', 'command='], { encoding: 'utf8' });
      if (command.includes(policy)) process.kill(rawServer, 'SIGKILL');
    }
    await Promise.allSettled([...active].map((client) => client.close()));
    await fs.rm(temp, { recursive: true, force: true });
  }
}, hosted ? 240_000 : 120_000);
