import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const marker = 'FE_DEPLOYER_SMOKE_OK';
const outputLimit = 64 * 1024;
const treeTerminationTimeoutMs = 5000;
const directTerminationGraceMs = 2000;

function parseOptions(args) {
  const options = { executable: undefined, timeoutMs: 30000, args: [] };
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    if (key === '--executable') options.executable = path.resolve(value);
    else if (key === '--timeout-ms' || key === '--observe-ms') options.timeoutMs = Number(value);
    else if (key === '--argument') options.args.push(value);
    else throw new Error(`Unknown option: ${key}`);
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 120000) {
    throw new Error('--timeout-ms must be an integer between 1 and 120000');
  }
  return options;
}

async function terminateTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    // Use the system binary even when the parent has a reduced PATH.
    const taskkill = process.env.FE_DEPLOYER_TASKKILL_PATH
      || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise((resolve, reject) => {
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      let diagnostic = '';
      killer.stdout?.resume();
      killer.stderr.on('data', (chunk) => { diagnostic = (diagnostic + chunk).slice(-outputLimit); });
      const timer = setTimeout(() => {
        killer.kill();
        reject(new Error('Timed out terminating smoke process tree'));
      }, treeTerminationTimeoutMs);
      killer.once('error', (error) => { clearTimeout(timer); reject(error); });
      killer.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0 || child.exitCode !== null) resolve();
        else reject(new Error(`Cannot terminate smoke process tree: ${diagnostic}`));
      });
    });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForClose(child, timeoutMs) {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (closed) => {
      clearTimeout(timer);
      child.off('close', onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('close', onClose);
  });
}

async function terminateDirectChild(child) {
  if (hasExited(child)) return true;
  try { child.kill('SIGKILL'); }
  catch { return false; }
  return waitForClose(child, directTerminationGraceMs);
}

function releaseChildHandles(child) {
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
}

/** @returns {Promise<Error | undefined>} */
async function terminateAfterTimeout(child) {
  /** @type {Error | undefined} */
  let treeFailure;
  try {
    await terminateTree(child);
  } catch (error) {
    treeFailure = error instanceof Error ? error : new Error(String(error));
  }

  if (!hasExited(child) && !await terminateDirectChild(child)) releaseChildHandles(child);
  return treeFailure;
}

async function smoke(options, userData) {
  const executable = options.executable || path.join(root, 'out/fe-deployer-win32-x64/fe-deployer.exe');
  if (!options.executable && process.platform !== 'win32') throw new Error('Packaged application smoke requires Windows');
  await access(executable);
  const args = options.executable ? options.args : [
    `--user-data-dir=${userData}`, '--disable-gpu', '--smoke-test', ...options.args,
  ];
  const child = spawn(executable, args, {
    cwd: root, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let stdoutLine = '';
  let stdoutLineTooLong = false;
  let sawMarker = false;
  let timedOut = false;
  /** @type {Promise<Error | undefined>} */
  let termination = Promise.resolve(undefined);
  let notifyTimeout;
  const timeoutReached = new Promise((resolve) => { notifyTimeout = resolve; });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  // A timeout may settle the smoke promise before the child emits a late
  // spawn/close error. Consume that late rejection so the CLI reports the
  // bounded timeout outcome instead of an unhandled promise rejection.
  closed.catch(() => undefined);
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    stdout = (stdout + text).slice(-outputLimit);
    const lines = ((stdoutLineTooLong ? '\0' : stdoutLine) + text).split(/\r\n|\n|\r/u);
    stdoutLine = lines.pop();
    stdoutLineTooLong = stdoutLine.length > marker.length;
    if (stdoutLineTooLong) stdoutLine = '';
    if (lines.includes(marker)) sawMarker = true;
  });
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-outputLimit); });
  const timer = setTimeout(() => {
    timedOut = true;
    termination = terminateAfterTimeout(child);
    notifyTimeout();
  }, options.timeoutMs);
  try {
    const result = await Promise.race([closed, timeoutReached]);
    if (timedOut) {
      const terminationError = await termination;
      const diagnostic = terminationError instanceof Error ? `\nTermination warning: ${terminationError.message}` : '';
      throw new Error(`Packaged application timed out after ${options.timeoutMs} ms${diagnostic}\n${stderr}`);
    }
    if (result.code !== 0) throw new Error(`Packaged application exit code ${result.code}, signal ${result.signal}\n${stderr}`);
    if (stdoutLine === marker) sawMarker = true;
    if (!sawMarker) throw new Error(`Packaged application missing ${marker}\n${stdout}\n${stderr}`);
    console.log('Packaged application smoke passed: renderer loaded and process exited successfully.');
  } finally {
    clearTimeout(timer);
  }
}

let userData;
try {
  const options = parseOptions(process.argv.slice(2));
  userData = await mkdtemp(path.join(os.tmpdir(), 'fe-deployer-smoke-'));
  await smoke(options, userData);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (userData) {
    try { await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    catch (error) { console.error(`Cannot remove smoke user data ${userData}: ${error}`); process.exitCode = 1; }
  }
}
