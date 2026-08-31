import path from 'node:path';
import type { ArtifactInfo, DeploymentConfig, HealthCheckConfig, ServerConfig } from '../../shared/config-types';
import { UserFacingError } from '../../shared/errors';
import { assertSafeRemotePath } from '../../shared/path-utils';
import type { SshConnection } from './ssh-service';

const RELEASE_MARKER = '.fe-deployer-release-id';

export interface RemoteDeploymentState {
  targetPath: string;
  backupPath?: string;
  packagePath: string;
  checksumPath: string;
  packageRootPath?: string;
  stagePath?: string;
  releaseRootPath?: string;
  releasePath?: string;
  versioned?: boolean;
  releaseReused?: boolean;
  keepReleases?: number;
  strategy?: DeploymentConfig['strategy'];
  requiredFile?: string;
  targetMutationStarted?: boolean;
  activated?: boolean;
  releaseId: string;
}

export interface RemoteDeployOptions {
  connection: SshConnection;
  server: ServerConfig;
  deployment: DeploymentConfig;
  artifact: ArtifactInfo;
  releaseId: string;
  requiredFile?: string;
  onProgress?: (transferred: number, total: number) => void;
  onMessage?: (message: string) => void;
  signal?: AbortSignal;
}

export class RemoteDeploymentCancelledError extends UserFacingError {
  constructor(readonly remoteState: RemoteDeploymentState) {
    super('cancelled', '操作已取消');
  }
}

export class RemoteInplaceDeploymentError extends UserFacingError {
  constructor(readonly remoteState: RemoteDeploymentState, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super('inplace-deploy-partial', `原地解压已开始，远程发布目录可能包含新旧文件混合状态：${detail}`);
  }
}

export class RemoteDeployService {
  async deploy(options: RemoteDeployOptions): Promise<RemoteDeploymentState> {
    const prepared = await this.prepare(options);
    return this.activate(options.connection, prepared, options.signal, options.onMessage);
  }

  async prepare(options: RemoteDeployOptions): Promise<RemoteDeploymentState> {
    throwIfCancelled(options.signal);
    const targetPath = assertSafeRemotePath(options.server.remotePath);
    const parent = path.posix.dirname(targetPath);
    const baseName = path.posix.basename(targetPath);
    const safeRelease = options.releaseId.replace(/[^a-zA-Z0-9._-]/g, '-');
    const inplace = options.deployment.strategy === 'inplace';
    const incomingDirectory = `${parent}/.fe-deployer-incoming-${baseName}`;
    const packageRootPath = inplace ? `${targetPath}/.fe-deployer/packages` : undefined;
    const packageId = inplace ? `${safeRelease}-${Date.now()}` : safeRelease;
    const packagePath = inplace
      ? `${packageRootPath}/fe-deployer-${packageId}.tar.gz`
      : `${incomingDirectory}/${safeRelease}.tar.gz`;
    const checksumPath = `${packagePath}.sha256`;
    const uploadPackagePath = inplace ? `${packagePath}.part` : packagePath;
    const uploadChecksumPath = inplace ? `${checksumPath}.part` : checksumPath;
    const versioned = !inplace && options.deployment.keepReleases > 0 && options.deployment.strategy !== 'merge';
    const releaseRootPath = versioned ? `${parent}/.${baseName}.fe-deployer-releases` : undefined;
    const releasePath = versioned ? `${releaseRootPath}/${safeRelease}` : undefined;
    const stagePath = inplace ? undefined : `${parent}/.${baseName}.fe-deployer-stage-${safeRelease}`;
    const backupPath = `${parent}/.${baseName}.fe-deployer-backup-${safeRelease}`;
    const requiredFile = options.requiredFile || 'index.html';

    options.onMessage?.(inplace ? '上传发布包到发布目录，叠加解压并保留压缩包' : '创建远程临时目录');
    const state: RemoteDeploymentState = {
      targetPath,
      backupPath: inplace || options.deployment.strategy === 'merge' ? undefined : backupPath,
      packagePath,
      checksumPath,
      packageRootPath,
      // The legacy activation path moves this directory into targetPath;
      // versioned releases move it into releasePath before activation.
      stagePath,
      releaseRootPath,
      releasePath,
      versioned,
      keepReleases: inplace ? Math.max(2, options.deployment.keepReleases) : versioned ? options.deployment.keepReleases : undefined,
      strategy: options.deployment.strategy,
      requiredFile,
      releaseId: safeRelease,
    };
    let releaseReused = false;
    let targetMutationStarted = false;
    try {
      if (inplace) {
        const preflight = await options.connection.exec(buildInplacePreflightScript(targetPath, packageRootPath || ''), options.signal);
        if (preflight.code !== 0) {
          if (`${preflight.stdout}\n${preflight.stderr}`.includes('REMOTE_TARGET_IS_SYMLINK')) {
            throw new UserFacingError('remote-target-symlink', '远程发布目录是符号链接；原地解压策略要求真实目录，请先完成一次性迁移后重试');
          }
          throw new Error(`远程发布目录检查失败：${preflight.stderr || preflight.stdout}`);
        }
      } else if (versioned && releaseRootPath && releasePath) {
        const releaseMarkerPath = `${releasePath}/${RELEASE_MARKER}`;
        const preflight = await options.connection.exec(
          `set -eu\nmkdir -p -- ${shellQuote(incomingDirectory)} ${shellQuote(releaseRootPath)}\nif [ -f ${shellQuote(releaseMarkerPath)} ] && [ "$(cat ${shellQuote(releaseMarkerPath)})" = ${shellQuote(safeRelease)} ] && [ -f ${shellQuote(`${releasePath}/${requiredFile}`)} ]; then printf 'FE_DEPLOYER_RELEASE_EXISTS\\n'; fi`,
          options.signal,
        );
        if (preflight.code !== 0) throw new Error(`远程临时目录检查失败：${preflight.stderr || preflight.stdout}`);
        releaseReused = preflight.stdout.includes('FE_DEPLOYER_RELEASE_EXISTS');
      } else {
        await execOk(options.connection, `mkdir -p -- ${shellQuote(incomingDirectory)}`, options.signal);
      }
      throwIfCancelled(options.signal);
      if (!releaseReused) {
        await options.connection.upload(options.artifact.archivePath, uploadPackagePath, options.onProgress, options.signal);
        throwIfCancelled(options.signal);
        await options.connection.writeFile(uploadChecksumPath, `${options.artifact.sha256}  ${uploadPackagePath}\n`, options.signal);
      }
      options.onMessage?.(releaseReused ? '远端已有相同版本，跳过上传并准备切换' : '上传完成，校验远程产物');

      if (inplace) {
        const finalized = await options.connection.exec(buildInplaceFinalizeScript({
          uploadPackagePath,
          uploadChecksumPath,
          packagePath,
          checksumPath,
        }), options.signal);
        if (finalized.code !== 0) throw new Error(`远程发布包校验失败：${finalized.stderr || finalized.stdout}`);

        options.onMessage?.('校验完成，正在叠加解压到发布目录');
        targetMutationStarted = true;
        const extracted = await options.connection.exec(buildInplaceExtractScript({ packagePath, targetPath, requiredFile }), options.signal);
        if (extracted.code !== 0) throw new Error(`远程解压失败：${extracted.stderr || extracted.stdout}`);
        return { ...state, releaseReused, targetMutationStarted };
      }

      const script = versioned && releaseRootPath && releasePath
          ? buildVersionedPrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', releasePath, releaseId: safeRelease, requiredFile, releaseReused })
          : buildPrepareScript({ packagePath, checksumPath, stagePath: stagePath || '', requiredFile });
      const result = await options.connection.exec(script, options.signal);
      if (result.code !== 0) throw new Error(`远程校验或解压失败：${result.stderr || result.stdout}`);
      return { ...state, releaseReused };
    } catch (error) {
      const cleanupPaths = inplace
        ? targetMutationStarted
          ? [uploadPackagePath, uploadChecksumPath]
          : [uploadPackagePath, uploadChecksumPath, packagePath, checksumPath]
        : [packagePath, checksumPath];
      if (stagePath) cleanupPaths.push(stagePath);
      if (versioned && releasePath && !releaseReused) cleanupPaths.push(releasePath);
      await cleanupIncoming(options.connection, cleanupPaths).catch(() => undefined);
      const failedState = { ...state, releaseReused, targetMutationStarted };
      if (options.signal?.aborted) throw new RemoteDeploymentCancelledError(failedState);
      if (inplace && targetMutationStarted) throw new RemoteInplaceDeploymentError(failedState, error);
      throw error;
    }
  }

  async activate(
    connection: SshConnection,
    state: RemoteDeploymentState,
    signal?: AbortSignal,
    onMessage?: (message: string) => void,
  ): Promise<RemoteDeploymentState> {
    throwIfCancelled(signal);
    if (state.strategy === 'inplace') {
      // In-place mode already extracted directly into the publish directory during prepare; nothing to switch.
      onMessage?.('远程产物已解压到发布目录');
      return { ...state, activated: true };
    }
    const script = state.versioned && state.releaseRootPath && state.releasePath
      ? buildVersionedActivateScript({ targetPath: state.targetPath, backupPath: state.backupPath || '', releasePath: state.releasePath })
      : buildActivateScript({ targetPath: state.targetPath, stagePath: state.stagePath || '', backupPath: state.backupPath, strategy: state.strategy || 'replace' });
    try {
      const result = await connection.exec(script, signal);
      if (result.code !== 0) throw new Error(`远程目录切换失败：${result.stderr || result.stdout}`);
      onMessage?.('远程目录已切换到新版本');
      return { ...state, activated: true };
    } catch (error) {
      if (signal?.aborted) throw new RemoteDeploymentCancelledError({ ...state, activated: false });
      throw error;
    }
  }

  async rollback(connection: SshConnection, state: RemoteDeploymentState): Promise<void> {
    if (state.strategy === 'inplace') {
      throw new UserFacingError('inplace-rollback-unsupported', '原地解压策略不支持自动回滚；请确认目录状态后手工重新解压保留的发布包');
    }
    const script = buildRollbackScript(state.targetPath, state.backupPath, state.packagePath, state.checksumPath, state.releasePath && !state.releaseReused ? state.releasePath : undefined);
    const result = await connection.exec(script);
    if (result.code !== 0) throw new Error(`远程回滚失败：${result.stderr || result.stdout}`);
  }

  async cleanup(connection: SshConnection, state: RemoteDeploymentState): Promise<void> {
    const paths: string[] = [];
    if (state.strategy !== 'inplace') paths.push(state.packagePath, state.checksumPath);
    if (state.stagePath) paths.push(state.stagePath);
    if (state.backupPath) paths.push(state.backupPath);
    if (state.releasePath && state.versioned && !state.activated && !state.releaseReused) paths.push(state.releasePath);
    const cleanup = paths.length > 0 ? `for p in ${paths.map(shellQuote).join(' ')}; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p"; fi; done` : '';
    const retention = state.strategy === 'inplace' && state.activated && state.packageRootPath && state.keepReleases !== undefined
      ? buildInplaceRetentionScript(state.packageRootPath, state.keepReleases)
      : state.versioned && state.releaseRootPath && state.keepReleases !== undefined
        ? buildRetentionScript(state.targetPath, state.releaseRootPath, state.keepReleases)
        : '';
    const command = `${cleanup}${retention}`;
    if (!command.trim()) return;
    const result = await connection.exec(command);
    if (result.code !== 0) throw new Error(`远程临时文件清理失败：${result.stderr || result.stdout}`);
  }

  async healthCheck(config: HealthCheckConfig, signal?: AbortSignal): Promise<void> {
    throwIfCancelled(signal);
    if (!config.enabled || !config.url) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
    const abort = (): void => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetch(config.url, { signal: controller.signal, redirect: 'manual' });
      throwIfCancelled(signal);
      if (response.status !== config.expectedStatus) {
        throw new Error(`健康检查返回 HTTP ${response.status}，预期 ${config.expectedStatus}`);
      }
    } catch (error) {
      if (signal?.aborted) throwIfCancelled(signal);
      if (error instanceof Error && error.name === 'AbortError') throw new Error(`健康检查超时（${config.timeoutMs}ms）`);
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }
}

async function cleanupIncoming(connection: SshConnection, paths: string[]): Promise<void> {
  const command = `for p in ${paths.map(shellQuote).join(' ')}; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p"; fi; done`;
  const result = await connection.exec(command);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || 'remote cleanup failed');
}

function buildPrepareScript(options: {
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  requiredFile: string;
}): string {
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const required = shellQuote(`${options.stagePath}/${options.requiredFile}`);
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
test ! -e "$stage" && test ! -L "$stage"
mkdir -p -- "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
tar -xzf "$package" -C "$stage"
test -f ${required}
printf 'FE_DEPLOYER_PREPARED\\n'`;
}

function buildInplacePreflightScript(targetPath: string, packageRootPath: string): string {
  const target = shellQuote(targetPath);
  const packageRoot = shellQuote(packageRootPath);
  return `set -eu
target=${target}
package_root=${packageRoot}
if [ -L "$target" ]; then printf '%s\\n' 'REMOTE_TARGET_IS_SYMLINK' >&2; exit 2; fi
mkdir -p -- "$target" "$package_root"
if [ -L "$package_root" ]; then printf '%s\\n' 'REMOTE_TARGET_IS_SYMLINK' >&2; exit 2; fi
test -d "$target"
test -d "$package_root"
printf 'FE_DEPLOYER_INPLACE_READY\\n'`;
}

function buildInplaceFinalizeScript(options: {
  uploadPackagePath: string;
  uploadChecksumPath: string;
  packagePath: string;
  checksumPath: string;
}): string {
  const packagePart = shellQuote(options.uploadPackagePath);
  const checksumPart = shellQuote(options.uploadChecksumPath);
  const packagePath = shellQuote(options.packagePath);
  const checksumPath = shellQuote(options.checksumPath);
  return `set -eu
package_part=${packagePart}
checksum_part=${checksumPart}
package=${packagePath}
checksum=${checksumPath}
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package_part" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package_part" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum_part")
test "$actual" = "$expected"
tar -tzf "$package_part" >/dev/null
mv -- "$checksum_part" "$checksum"
mv -- "$package_part" "$package"
printf 'FE_DEPLOYER_PACKAGE_READY\\n'`;
}

function buildInplaceExtractScript(options: {
  packagePath: string;
  targetPath: string;
  requiredFile: string;
}): string {
  const packagePath = shellQuote(options.packagePath);
  const target = shellQuote(options.targetPath);
  const required = shellQuote(`${options.targetPath}/${options.requiredFile}`);
  return `set -eu
package=${packagePath}
target=${target}
test -f "$package"
test -d "$target"
tar -xzf "$package" -C "$target"
test -f ${required}
printf 'FE_DEPLOYER_PREPARED\\n'`;
}

function buildInplaceRetentionScript(packageRootPath: string, keepPackages: number): string {
  const packageRoot = shellQuote(packageRootPath);
  return `set -eu
package_root=${packageRoot}
if [ -d "$package_root" ]; then
  cd "$package_root"
  count=0
  for name in $(LC_ALL=C ls -1t fe-deployer-*.tar.gz 2>/dev/null || true); do
    if [ ! -f "$name.sha256" ]; then continue; fi
    count=$((count + 1))
    if [ "$count" -gt ${keepPackages} ]; then rm -f -- "$name" "$name.sha256"; fi
  done
fi
printf 'FE_DEPLOYER_PACKAGES_PRUNED\\n'`;
}

function buildVersionedPrepareScript(options: {
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  releasePath: string;
  releaseId: string;
  requiredFile: string;
  releaseReused: boolean;
}): string {
  if (options.releaseReused) {
    const marker = shellQuote(`${options.releasePath}/${RELEASE_MARKER}`);
    return `set -eu\ntest -f ${marker}\ntest "$(cat ${marker})" = ${shellQuote(options.releaseId)}\ntest -f ${shellQuote(`${options.releasePath}/${options.requiredFile}`)}\nprintf 'FE_DEPLOYER_PREPARED\\n'`;
  }
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const release = shellQuote(options.releasePath);
  const marker = shellQuote(`${options.stagePath}/${RELEASE_MARKER}`);
  const required = shellQuote(`${options.stagePath}/${options.requiredFile}`);
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
release=${release}
test ! -e "$stage" && test ! -L "$stage"
mkdir -p -- "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
  tar -xzf "$package" -C "$stage"
test -f ${required}
printf '%s\\n' ${shellQuote(options.releaseId)} > ${marker}
if [ -e "$release" ] || [ -L "$release" ]; then rm -rf -- "$release"; fi
mv -- "$stage" "$release"
printf 'FE_DEPLOYER_PREPARED\\n'`;
}

function buildActivateScript(options: {
  targetPath: string;
  stagePath: string;
  backupPath?: string;
  strategy: DeploymentConfig['strategy'];
}): string {
  const target = shellQuote(options.targetPath);
  const stage = shellQuote(options.stagePath);
  const cleanupOld = options.strategy === 'merge' || !options.backupPath
    ? ''
    : `\nif [ -e ${target} ] || [ -L ${target} ]; then mv -- ${target} ${shellQuote(options.backupPath)}; fi`;
  const moveNew = options.strategy === 'merge'
    ? `\nmkdir -p -- ${target}\ncp -a -- ${stage}/. ${target}/`
    : `\nmv -- ${stage} ${target}`;
  return `set -eu
stage=${stage}
target=${target}
test -d "$stage"
${cleanupOld}${moveNew}
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

function buildVersionedActivateScript(options: {
  targetPath: string;
  backupPath: string;
  releasePath: string;
}): string {
  const target = shellQuote(options.targetPath);
  const backup = shellQuote(options.backupPath);
  const release = shellQuote(options.releasePath);
  const link = shellQuote(`${options.targetPath}.fe-deployer-link-${path.posix.basename(options.releasePath)}`);
  return `set -eu
target=${target}
backup=${backup}
release=${release}
link=${link}
test -d "$release"
if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$backup"; fi
if [ -e "$link" ] || [ -L "$link" ]; then rm -rf -- "$link"; fi
ln -s "$release" "$link"
mv -- "$link" "$target"
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

function buildDeployScript(options: {
  targetPath: string;
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  backupPath: string;
  requiredFile: string;
  strategy: DeploymentConfig['strategy'];
}): string {
  const target = shellQuote(options.targetPath);
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const backup = shellQuote(options.backupPath);
  const required = shellQuote(`${options.stagePath}/${options.requiredFile}`);
  const cleanupOld = options.strategy === 'merge' ? '' : `\nif [ -e ${target} ] || [ -L ${target} ]; then mv -- ${target} ${backup}; fi`;
  const moveNew = options.strategy === 'merge'
    ? `\nmkdir -p -- ${target}\ncp -a -- ${stage}/. ${target}/`
    : `\nmv -- ${stage} ${target}`;
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
target=${target}
test ! -e "$stage" && test ! -L "$stage"
mkdir -p -- "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
tar -xzf "$package" -C "$stage"
test -f ${required}
${cleanupOld}${moveNew}
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

function buildVersionedDeployScript(options: {
  targetPath: string;
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  backupPath: string;
  releaseRootPath: string;
  releasePath: string;
  requiredFile: string;
  releaseReused: boolean;
}): string {
  const target = shellQuote(options.targetPath);
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const releaseRoot = shellQuote(options.releaseRootPath);
  const release = shellQuote(options.releasePath);
  const backup = shellQuote(options.backupPath);
  const stageMarker = shellQuote(`${options.stagePath}/${RELEASE_MARKER}`);
  const releaseMarker = shellQuote(`${options.releasePath}/${RELEASE_MARKER}`);
  const requiredPath = options.releaseReused ? options.releasePath : options.stagePath;
  const required = shellQuote(`${requiredPath}/${options.requiredFile}`);
  const link = shellQuote(`${options.targetPath}.fe-deployer-link-${path.posix.basename(options.releasePath)}`);
  const prepare = options.releaseReused
    ? `test -f ${releaseMarker}
test "$(cat ${releaseMarker})" = ${shellQuote(path.posix.basename(options.releasePath))}
test -f ${required}`
    : `test ! -e ${stage} && test ! -L ${stage}
mkdir -p -- ${stage}
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum ${packagePath} | cut -d ' ' -f1); else actual=$(shasum -a 256 ${packagePath} | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 ${checksum})
test "$actual" = "$expected"
tar -xzf ${packagePath} -C ${stage}
test -f ${shellQuote(`${options.stagePath}/${options.requiredFile}`)}
printf '%s\\n' ${shellQuote(path.posix.basename(options.releasePath))} > ${stageMarker}
if [ -e ${release} ] || [ -L ${release} ]; then rm -rf -- ${release}; fi
mv -- ${stage} ${release}`;
  return `set -eu
release_root=${releaseRoot}
target=${target}
release=${release}
backup=${backup}
link=${link}
mkdir -p -- "$release_root"
${prepare}
if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$backup"; fi
if [ -e "$link" ] || [ -L "$link" ]; then rm -rf -- "$link"; fi
ln -s "$release" "$link"
mv -- "$link" "$target"
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

function buildRollbackScript(targetPath: string, backupPath: string | undefined, packagePath: string, checksumPath: string, releasePath?: string): string {
  const target = shellQuote(targetPath);
  const backup = backupPath ? shellQuote(backupPath) : '';
  const cleanup = `if [ -e ${shellQuote(packagePath)} ] || [ -L ${shellQuote(packagePath)} ]; then rm -f -- ${shellQuote(packagePath)}; fi\nif [ -e ${shellQuote(checksumPath)} ] || [ -L ${shellQuote(checksumPath)} ]; then rm -f -- ${shellQuote(checksumPath)}; fi${releasePath ? `\nif [ -e ${shellQuote(releasePath)} ] || [ -L ${shellQuote(releasePath)} ]; then rm -rf -- ${shellQuote(releasePath)}; fi` : ''}`;
  if (!backupPath) return `set -eu\n${cleanup}\nprintf 'FE_DEPLOYER_ROLLED_BACK\\n'`;
  const noBackupAction = releasePath
    ? '\nelse\n  if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$failed"; fi'
    : '';
  return `set -eu
target=${target}
backup=${backup}
failed="$target.fe-deployer-failed-$(date +%s)"
if [ -e "$backup" ] || [ -L "$backup" ]; then
  if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$failed"; fi
  mv -- "$backup" "$target"
fi${noBackupAction}
${cleanup}
  printf 'FE_DEPLOYER_ROLLED_BACK\\n'`;
}

function buildRetentionScript(targetPath: string, releaseRootPath: string, keepReleases: number): string {
  const target = shellQuote(targetPath);
  const releaseRoot = shellQuote(releaseRootPath);
  return `
release_root=${releaseRoot}
if [ -d "$release_root" ]; then
  active=''
  if [ -L ${target} ]; then active=$(readlink ${target} || true); fi
  count=0
  for name in $(find "$release_root" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\\n' 2>/dev/null | sort -nr | cut -d ' ' -f2-); do
    count=$((count + 1))
    if [ "$count" -le ${keepReleases} ] || [ "$release_root/$name" = "$active" ]; then continue; fi
    rm -rf -- "$release_root/$name"
  done
fi`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function execOk(connection: SshConnection, command: string, signal?: AbortSignal): Promise<void> {
  const result = await connection.exec(command, signal);
  if (result.code !== 0) throw new Error(`远程命令执行失败：${result.stderr || result.stdout}`);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new UserFacingError('cancelled', '操作已取消');
}

export { buildDeployScript, buildRollbackScript, buildVersionedDeployScript, buildRetentionScript, shellQuote };
