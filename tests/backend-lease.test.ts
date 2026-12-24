import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {claimDataDirectory} from '../packages/backend/src/data-directory-lease.ts';
import {AppError} from '../packages/contracts/src/core.ts';
import {run} from '../packages/packs/src/process.ts';

async function waitFor(description: string, ready: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 5_000;
  while (!await ready()) {
    assert.ok(performance.now() < deadline, `Timed out waiting for ${description}`);
    await delay(10);
  }
}

test('a crashed backend leaves the directory leased until its publisher exits', {skip: process.platform !== 'darwin'}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cc-backend-lease-'));
  try {
    // Use the real claim and pack process runner; only the work being published is a fixture.
    const publisher = `
      import {existsSync, renameSync, writeFileSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      const directory = process.argv[1];
      const deadline = performance.now() + 15_000;
      writeFileSync('publisher-ready', '');
      while (!existsSync('publish')) {
        if (!existsSync(directory) || performance.now() >= deadline) process.exit(1);
        await delay(10);
      }
      writeFileSync('artifact.tmp', 'published');
      renameSync('artifact.tmp', 'artifact');
    `;
    const backend = spawn(process.execPath, ['--input-type=module', '-e', `
      import {claimDataDirectory} from ${JSON.stringify(new URL('../packages/backend/src/data-directory-lease.ts', import.meta.url).href)};
      import {run} from ${JSON.stringify(new URL('../packages/packs/src/process.ts', import.meta.url).href)};
      const directory = process.argv[1];
      const lease = await claimDataDirectory(directory);
      try {
        await run(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(publisher)}, '--', directory], {cwd: directory, leaseFd: lease.fd});
      } finally { await lease.close(); }
    `, '--', directory], {stdio: ['ignore', 'ignore', 'pipe']});
    let stderr = '';
    backend.stderr.on('data', chunk => { stderr += chunk; });
    let launchError: Error | undefined;
    backend.on('error', error => { launchError = error; });
    const closed = new Promise(resolve => backend.once('close', (code, signal) => resolve([code, signal])));

    const canClaim = async () => {
      try { await (await claimDataDirectory(directory)).close(); }
      catch (error) {
        if (error instanceof AppError && error.code === 'data_directory_busy') return false;
        throw error;
      }
      return true;
    };

    try {
      await waitFor('publisher to reach the gate', () => {
        if (launchError) throw launchError;
        assert.equal(backend.exitCode ?? backend.signalCode, null, stderr);
        return existsSync(path.join(directory, 'publisher-ready'));
      });
      assert.ok(backend.kill('SIGKILL'));
      assert.deepEqual(await closed, [null, 'SIGKILL'], stderr);
      assert.equal(await canClaim(), false, 'the publisher must still hold the lease after the backend dies');

      await writeFile(path.join(directory, 'publish'), '');
      await waitFor('lease reacquisition after publisher exit', canClaim);
      assert.equal(await readFile(path.join(directory, 'artifact'), 'utf8'), 'published');
    } finally {
      backend.kill('SIGKILL');
      await closed;
    }
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('a timed-out pack publisher exits even if a subprocess still holds its output pipes', {skip: process.platform !== 'darwin'}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cc-pack-deadline-'));
  try {
    const lease = await claimDataDirectory(directory);
    const deadline = new AbortController();
    const helper = `
      import {existsSync, writeFileSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      const deadline = performance.now() + 9_000;
      writeFileSync('helper-ready', String(process.pid));
      while (existsSync('helper-ready') && !existsSync('stop') && performance.now() < deadline) await delay(10);
    `;
    const publisher = `
      import {spawn} from 'node:child_process';
      import {writeFileSync} from 'node:fs';
      spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(helper)}], {stdio: 'inherit'});
      writeFileSync('publisher-ready', String(process.pid));
      setInterval(() => {}, 1000);
    `;
    try {
      const build = run(process.execPath, ['--input-type=module', '-e', publisher], {cwd: directory, timeout: 2_000, leaseFd: lease.fd});
      const failed = assert.rejects(build, /Pack operation exceeded its deadline/);
      const hung = delay(6_000, undefined, {signal: deadline.signal}).then(() => {throw new Error('Output pipes kept the timed-out build pending');});
      await Promise.race([failed, hung]);
      const publisherPid = Number(await readFile(path.join(directory, 'publisher-ready'), 'utf8'));
      const helperPid = Number(await readFile(path.join(directory, 'helper-ready'), 'utf8'));
      assert.throws(() => process.kill(publisherPid, 0), {code: 'ESRCH'});
      assert.doesNotThrow(() => process.kill(helperPid, 0));
    } finally {
      deadline.abort();
      try { await writeFile(path.join(directory, 'stop'), ''); }
      finally { await lease.close(); }
    }
    await (await claimDataDirectory(directory)).close();
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});
