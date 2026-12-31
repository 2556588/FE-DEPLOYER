import path from 'node:path';
import type { DeploymentConfig } from '../../shared/config-types';
import { assertSafeRelativePath } from '../../shared/path-utils';

const RELEASE_MARKER = '.fe-deployer-release-sha256';

/** listReleases 脚本的输出标记；remote-deploy-service 的解析器必须与这里保持一致。 */
export const RELEASE_LIST_MARKERS = {
  mode: 'FE_DEPLOYER_MODE',
  active: 'FE_DEPLOYER_ACTIVE',
  currentBegin: 'FE_DEPLOYER_CURRENT_BEGIN',
  currentEnd: 'FE_DEPLOYER_CURRENT_END',
  manifestBegin: 'FE_DEPLOYER_MANIFEST_BEGIN',
  manifestEnd: 'FE_DEPLOYER_MANIFEST_END',
  rowsBegin: 'FE_DEPLOYER_RELEASES_BEGIN',
  rowsEnd: 'FE_DEPLOYER_RELEASES_END',
  noControl: 'FE_DEPLOYER_NO_CONTROL',
} as const;

export function buildPreflightScript(options: {
  targetPath: string;
  controlRootPath: string;
  incomingDirectory: string;
  packageRootPath?: string;
  releaseRootPath?: string;
  releasePath?: string;
  lockPath: string;
  lockOwner: string;
  artifactSha256: string;
  requiredFile: string;
  requiredFiles?: string[];
  strategy: DeploymentConfig['strategy'];
  /** 上传 + 解压所需的最低可用空间（字节）；脚本按 KB 取整注入。0/缺省时不检查。 */
  requiredFreeBytes?: number;
}): string {
  if (!/^[a-zA-Z0-9._-]+$/u.test(options.lockOwner)) {
    throw new Error('远程锁所有者只能包含字母、数字、点、下划线和短横线');
  }
  const target = shellQuote(options.targetPath);
  const targetParent = shellQuote(path.posix.dirname(options.targetPath));
  const controlRoot = shellQuote(options.controlRootPath);
  const incoming = shellQuote(options.incomingDirectory);
  const packageRoot = options.packageRootPath ? shellQuote(options.packageRootPath) : '';
  const releaseRoot = options.releaseRootPath ? shellQuote(options.releaseRootPath) : '';
  const lock = shellQuote(options.lockPath);
  const owner = shellQuote(options.lockOwner);
  const required = options.releasePath ? buildRequiredChecks(options.releasePath, options.requiredFile, options.requiredFiles) : '';
  const marker = options.releasePath ? shellQuote(`${options.releasePath}/${RELEASE_MARKER}`) : '';
  const directories = [incoming, shellQuote(`${options.controlRootPath}/stages`), shellQuote(`${options.controlRootPath}/backups`), shellQuote(`${options.controlRootPath}/manifests`), releaseRoot, packageRoot]
    .filter(Boolean)
    .join(' ');
  const targetCheck = options.strategy === 'inplace'
    ? `
if [ -L "$target" ]; then printf '%s\\n' 'REMOTE_TARGET_IS_SYMLINK' >&2; exit 2; fi
test -d "$target"`
    : '';
  const releaseCheck = options.releasePath
    ? `
if [ -f ${marker} ] && [ "$(cat ${marker})" = ${shellQuote(options.artifactSha256)} ] && ${required}; then
  release_reused=1
  printf 'FE_DEPLOYER_RELEASE_EXISTS\\n'
fi`
    : '';
  const requiredFreeKb = Number.isFinite(options.requiredFreeBytes) && (options.requiredFreeBytes ?? 0) > 0
    ? Math.ceil((options.requiredFreeBytes as number) / 1024)
    : 0;
  // 磁盘预检：df -P 为 POSIX 固定列输出，busybox 兼容；df 缺失/失败时输出 UNKNOWN
  // 继续（fail-open），不因探测能力阻断既有服务器。远端复用已有版本时跳过检查。
  const diskCheck = `
if [ "$release_reused" -ne 1 ] && [ "$required_free_kb" -gt 0 ]; then
  avail_kb=$(df -Pk "$target_parent" 2>/dev/null | awk 'NR==2{print $4}') || avail_kb=''
  if [ -z "$avail_kb" ]; then
    printf '%s\\n' 'FE_DEPLOYER_DISK_FREE_UNKNOWN'
  elif [ "$avail_kb" -lt "$required_free_kb" ]; then
    printf 'FE_DEPLOYER_DISK_INSUFFICIENT %s %s\\n' "$avail_kb" "$required_free_kb" >&2
    exit 78
  else
    printf 'FE_DEPLOYER_DISK_FREE %s\\n' "$avail_kb"
  fi
fi`;
  return `set -eu
target=${target}
target_parent=${targetParent}
control_root=${controlRoot}
lock=${lock}
owner=${owner}
required_free_kb=${requiredFreeKb}
release_reused=0
missing=0
for capability in sh tar cut mkdir mv rm rmdir cp ln readlink ls cat; do
  if ! command -v "$capability" >/dev/null 2>&1; then
    printf '%s\n' "FE_DEPLOYER_MISSING $capability" >&2
    missing=1
  fi
done
if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; then
  :
else
  printf '%s\n' 'FE_DEPLOYER_MISSING checksum' >&2
  missing=1
fi
if [ "$missing" -ne 0 ]; then exit 69; fi
probe="$target_parent/.fe-deployer-preflight-$owner"
probe_moved="$probe.moved"
if [ -e "$probe" ] || [ -L "$probe" ] || [ -e "$probe_moved" ] || [ -L "$probe_moved" ]; then
  printf '%s\n' 'REMOTE_PREFLIGHT_PROBE_EXISTS' >&2
  exit 73
fi
cleanup_probe() { rmdir -- "$probe" "$probe_moved" 2>/dev/null || true; }
trap cleanup_probe 0 1 2 15
mkdir -- "$probe"
mv -- "$probe" "$probe_moved"
rmdir -- "$probe_moved"
trap - 0 1 2 15
if [ -L "$control_root" ]; then printf '%s\\n' 'REMOTE_TARGET_IS_SYMLINK' >&2; exit 2; fi
mkdir -p -- "$control_root"
mkdir -p -- ${directories}
if [ -L "$lock" ]; then printf '%s\\n' 'REMOTE_LOCK_HELD' >&2; exit 75; fi
if ! mkdir -- "$lock" 2>/dev/null; then
  if [ -f "$lock/owner" ]; then
    printf 'FE_DEPLOYER_LOCK_OWNER %s\\n' "$(cat "$lock/owner" 2>/dev/null)" >&2
  fi
  if lock_mtime=$(stat -c %Y "$lock" 2>/dev/null) || lock_mtime=$(date -r "$lock" +%s 2>/dev/null); then
    printf 'FE_DEPLOYER_LOCK_AGE %s\\n' "$(( $(date +%s) - lock_mtime ))" >&2
  fi
  printf '%s\\n' 'REMOTE_LOCK_HELD' >&2
  exit 75
fi
printf '%s\\n' "$owner" > "$lock/owner"
printf '%s\\n' 'FE_DEPLOYER_LOCK_ACQUIRED'
${targetCheck}${releaseCheck}${diskCheck}
if [ -e "$target" ] || [ -L "$target" ]; then printf '%s\\n' 'FE_DEPLOYER_TARGET_EXISTS'; fi
  printf 'FE_DEPLOYER_PREFLIGHT_OK\\n'`;
}

export function buildRequiredChecks(root: string, requiredFile: string, requiredFiles?: string[]): string {
  const files = requiredFiles?.length ? requiredFiles : [requiredFile];
  return files.map((file) => {
    const safeFile = assertSafeRelativePath(file, '远程必需文件');
    return `test -f ${shellQuote(`${root}/${safeFile}`)}`;
  }).join(' && ');
}

/**
 * 远端保留文件脚本片段：发布包排除了这些文件（如 settings.json 这类环境相关配置），
 * 解压后从旧版本目录复制回来，避免 replace/atomic 整目录替换后丢失服务器上的配置。
 * 旧文件缺失（首次发布）时输出 FE_DEPLOYER_PRESERVE_MISSING 提示并继续，不阻断发布。
 */
export function buildPreserveFilesScript(options: {
  sourcePath: string;
  destinationPath: string;
  files: string[];
}): string {
  return options.files.map((file) => {
    const safeFile = assertSafeRelativePath(file, '发布排除文件');
    const sourceFile = shellQuote(`${options.sourcePath}/${safeFile}`);
    const destinationFile = shellQuote(`${options.destinationPath}/${safeFile}`);
    const directory = path.posix.dirname(safeFile);
    const mkdirPart = directory !== '.' ? `mkdir -p -- ${shellQuote(`${options.destinationPath}/${directory}`)}\n` : '';
    return `if [ -f ${sourceFile} ]; then\n${mkdirPart}cp -a -- ${sourceFile} ${destinationFile}\nelse\nprintf '%s\\n' ${shellQuote(`FE_DEPLOYER_PRESERVE_MISSING ${safeFile}`)}\nfi`;
  }).join('\n');
}

export function buildPrepareScript(options: {
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  requiredFile: string;
  requiredFiles?: string[];
  /** replace 策略：准备阶段旧 target 还在，从它复制被排除的文件到新 stage。 */
  preserve?: { sourcePath: string; files: string[] };
}): string {
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const required = buildRequiredChecks(options.stagePath, options.requiredFile, options.requiredFiles);
  const preserve = options.preserve?.files.length && options.preserve.sourcePath
    ? `\n${buildPreserveFilesScript({ sourcePath: options.preserve.sourcePath, destinationPath: options.stagePath, files: options.preserve.files })}`
    : '';
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
if [ -e "$stage" ] || [ -L "$stage" ]; then printf '%s\\n' 'REMOTE_STAGE_EXISTS' >&2; exit 73; fi
mkdir -p -- "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
tar -xzf "$package" -C "$stage"
${required}${preserve}
printf 'FE_DEPLOYER_PREPARED\\n'`;
}

export function buildFinalizeScript(options: {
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

export function buildInplaceExtractScript(options: {
  packagePath: string;
  targetPath: string;
  requiredFile: string;
  requiredFiles?: string[];
}): string {
  const packagePath = shellQuote(options.packagePath);
  const target = shellQuote(options.targetPath);
  const required = buildRequiredChecks(options.targetPath, options.requiredFile, options.requiredFiles);
  return `set -eu
package=${packagePath}
target=${target}
test -f "$package"
test -d "$target"
tar -xzf "$package" -C "$target"
${required}
printf 'FE_DEPLOYER_PREPARED\\n'`;
}

export function buildMergePrepareScript(options: {
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  targetPath: string;
  requiredFile: string;
  requiredFiles?: string[];
}): string {
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const target = shellQuote(options.targetPath);
  const required = buildRequiredChecks(options.stagePath, options.requiredFile, options.requiredFiles);
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
target=${target}
if [ -e "$stage" ] || [ -L "$stage" ]; then printf '%s\\n' 'REMOTE_STAGE_EXISTS' >&2; exit 73; fi
mkdir -p -- "$stage"
if [ -L "$target" ]; then printf '%s\\n' 'REMOTE_TARGET_IS_SYMLINK' >&2; exit 2; fi
if [ -e "$target" ]; then
  test -d "$target"
  cp -a -- "$target"/. "$stage"/
fi
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
tar -xzf "$package" -C "$stage"
${required}
printf 'FE_DEPLOYER_PREPARED\\n'`;
}

export function buildInplaceRetentionScript(packageRootPath: string, keepPackages: number): string {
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

export function buildVersionedPrepareScript(options: {
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  releasePath: string;
  releaseId: string;
  artifactSha256?: string;
  requiredFile: string;
  requiredFiles?: string[];
  releaseReused: boolean;
  /** atomic 策略：准备阶段旧 target（符号链接指向旧版本）还在，从它复制被排除的文件到新 stage。 */
  preserve?: { sourcePath: string; files: string[] };
}): string {
  if (options.releaseReused) {
    const marker = shellQuote(`${options.releasePath}/${RELEASE_MARKER}`);
    return `set -eu\ntest -f ${marker}\ntest "$(cat ${marker})" = ${shellQuote(options.artifactSha256 || options.releaseId)}\n${buildRequiredChecks(options.releasePath, options.requiredFile, options.requiredFiles)}\nprintf 'FE_DEPLOYER_PREPARED\\n'`;
  }
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const release = shellQuote(options.releasePath);
  const marker = shellQuote(`${options.stagePath}/${RELEASE_MARKER}`);
  const required = buildRequiredChecks(options.stagePath, options.requiredFile, options.requiredFiles);
  const preserve = options.preserve?.files.length && options.preserve.sourcePath
    ? `\n${buildPreserveFilesScript({ sourcePath: options.preserve.sourcePath, destinationPath: options.stagePath, files: options.preserve.files })}`
    : '';
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
release=${release}
if [ -e "$stage" ] || [ -L "$stage" ]; then printf '%s\\n' 'REMOTE_STAGE_EXISTS' >&2; exit 73; fi
mkdir -p -- "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
  tar -xzf "$package" -C "$stage"
${required}${preserve}
  printf '%s\\n' ${shellQuote(options.artifactSha256 || options.releaseId)} > ${marker}
if [ -e "$release" ] || [ -L "$release" ]; then rm -rf -- "$release"; fi
mv -- "$stage" "$release"
printf 'FE_DEPLOYER_PREPARED\\n'`;
}

export function buildActivateScript(options: {
  targetPath: string;
  stagePath: string;
  backupPath?: string;
  strategy: DeploymentConfig['strategy'];
}): string {
  const target = shellQuote(options.targetPath);
  const stage = shellQuote(options.stagePath);
  const cleanupOld = options.strategy === 'merge' || !options.backupPath
    ? ''
    : `\nbackup=${shellQuote(options.backupPath)}\nif [ -e "$backup" ] || [ -L "$backup" ]; then printf '%s\\n' 'REMOTE_BACKUP_EXISTS' >&2; exit 73; fi\nif [ -e ${target} ] || [ -L ${target} ]; then mv -- ${target} "$backup"; fi`;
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

export function buildMergeActivateScript(options: {
  targetPath: string;
  stagePath: string;
  backupPath: string;
}): string {
  const target = shellQuote(options.targetPath);
  const stage = shellQuote(options.stagePath);
  const backup = shellQuote(options.backupPath);
  return `set -eu
stage=${stage}
target=${target}
backup=${backup}
test -d "$stage"
if [ -e "$backup" ] || [ -L "$backup" ]; then
  printf '%s\\n' 'REMOTE_BACKUP_EXISTS' >&2
  exit 73
fi
if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$backup"; fi
if mv -- "$stage" "$target"; then
  printf 'FE_DEPLOYER_DEPLOYED\\n'
else
  status=$?
  if [ ! -e "$target" ] && [ ! -L "$target" ] && { [ -e "$backup" ] || [ -L "$backup" ]; }; then
    mv -- "$backup" "$target" || true
  fi
  exit "$status"
fi`;
}

export function buildVersionedActivateScript(options: {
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
if [ -e "$backup" ] || [ -L "$backup" ]; then printf '%s\\n' 'REMOTE_BACKUP_EXISTS' >&2; exit 73; fi
if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$backup"; fi
if [ -e "$link" ] || [ -L "$link" ]; then rm -rf -- "$link"; fi
ln -s "$release" "$link"
mv -- "$link" "$target"
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

export function buildDeployScript(options: {
  targetPath: string;
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  backupPath: string;
  requiredFile: string;
  requiredFiles?: string[];
  strategy: DeploymentConfig['strategy'];
}): string {
  if (options.strategy === 'merge') {
    return `${buildMergePrepareScript({
      packagePath: options.packagePath,
      checksumPath: options.checksumPath,
      stagePath: options.stagePath,
      targetPath: options.targetPath,
      requiredFile: options.requiredFile,
      requiredFiles: options.requiredFiles,
    })}
${buildMergeActivateScript({ targetPath: options.targetPath, stagePath: options.stagePath, backupPath: options.backupPath })}`;
  }
  const target = shellQuote(options.targetPath);
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(options.checksumPath);
  const stage = shellQuote(options.stagePath);
  const backup = shellQuote(options.backupPath);
  const required = buildRequiredChecks(options.stagePath, options.requiredFile, options.requiredFiles);
  const cleanupOld = `\nif [ -e ${target} ] || [ -L ${target} ]; then mv -- ${target} ${backup}; fi`;
  const moveNew = `\nmv -- ${stage} ${target}`;
  return `set -eu
package=${packagePath}
checksum=${checksum}
stage=${stage}
target=${target}
if [ -e "$stage" ] || [ -L "$stage" ]; then printf '%s\\n' 'REMOTE_STAGE_EXISTS' >&2; exit 73; fi
mkdir -p -- "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 "$checksum")
test "$actual" = "$expected"
tar -xzf "$package" -C "$stage"
${required}
${cleanupOld}${moveNew}
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

export function buildVersionedDeployScript(options: {
  targetPath: string;
  packagePath: string;
  checksumPath: string;
  stagePath: string;
  backupPath: string;
  releaseRootPath: string;
  releasePath: string;
  requiredFile: string;
  requiredFiles?: string[];
  releaseReused: boolean;
  artifactSha256?: string;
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
  const required = buildRequiredChecks(requiredPath, options.requiredFile, options.requiredFiles);
  const link = shellQuote(`${options.targetPath}.fe-deployer-link-${path.posix.basename(options.releasePath)}`);
  const prepare = options.releaseReused
    ? `test -f ${releaseMarker}
test "$(cat ${releaseMarker})" = ${shellQuote(options.artifactSha256 || path.posix.basename(options.releasePath))}
${required}`
    : `if [ -e ${stage} ] || [ -L ${stage} ]; then printf '%s\\n' 'REMOTE_STAGE_EXISTS' >&2; exit 73; fi
mkdir -p -- ${stage}
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum ${packagePath} | cut -d ' ' -f1); else actual=$(shasum -a 256 ${packagePath} | cut -d ' ' -f1); fi
expected=$(cut -d ' ' -f1 ${checksum})
test "$actual" = "$expected"
tar -xzf ${packagePath} -C ${stage}
${buildRequiredChecks(options.stagePath, options.requiredFile, options.requiredFiles)}
printf '%s\\n' ${shellQuote(options.artifactSha256 || path.posix.basename(options.releasePath))} > ${stageMarker}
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
if [ -e "$backup" ] || [ -L "$backup" ]; then printf '%s\\n' 'REMOTE_BACKUP_EXISTS' >&2; exit 73; fi
if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$backup"; fi
if [ -e "$link" ] || [ -L "$link" ]; then rm -rf -- "$link"; fi
ln -s "$release" "$link"
mv -- "$link" "$target"
printf 'FE_DEPLOYER_DEPLOYED\\n'`;
}

export function buildRollbackScript(
  targetPath: string,
  backupPath: string | undefined,
  packagePath: string,
  checksumPath: string,
  releasePath?: string,
  stagePath?: string,
  targetExisted?: boolean,
): string {
  const target = shellQuote(targetPath);
  const backup = backupPath ? shellQuote(backupPath) : '';
  const packageFile = shellQuote(packagePath);
  const checksumFile = shellQuote(checksumPath);
  const cleanup = `if [ -e ${packageFile} ] || [ -L ${packageFile} ]; then rm -f -- ${packageFile}; fi\nif [ -e ${checksumFile} ] || [ -L ${checksumFile} ]; then rm -f -- ${checksumFile}; fi${releasePath ? `\nif [ -e ${shellQuote(releasePath)} ] || [ -L ${shellQuote(releasePath)} ]; then rm -rf -- ${shellQuote(releasePath)}; fi` : ''}${stagePath ? `\nif [ -e ${shellQuote(stagePath)} ] || [ -L ${shellQuote(stagePath)} ]; then rm -rf -- ${shellQuote(stagePath)}; fi` : ''}`;
  if (!backupPath) return `set -eu\n${cleanup}\nprintf 'FE_DEPLOYER_ROLLED_BACK\\n'`;
  const missingBackupAction = targetExisted === true
    ? `
if [ ! -e "$backup" ] && [ ! -L "$backup" ]; then
  printf '%s\\n' 'REMOTE_BACKUP_MISSING' >&2
  exit 74
fi`
    : targetExisted === false
      ? `
if [ ! -e "$backup" ] && [ ! -L "$backup" ]; then
  if [ -e "$target" ] || [ -L "$target" ]; then rm -rf -- "$target"; fi
fi`
      : '';
  return `set -eu
target=${target}
backup=${backup}
failed="$target.fe-deployer-failed-$(date +%s)"
${missingBackupAction}
if [ -e "$backup" ] || [ -L "$backup" ]; then
  if [ -e "$target" ] || [ -L "$target" ]; then mv -- "$target" "$failed"; fi
  mv -- "$backup" "$target"
  test -d "$target"
  if [ -e "$failed" ] || [ -L "$failed" ]; then rm -rf -- "$failed"; fi
fi
${cleanup}
printf 'FE_DEPLOYER_ROLLED_BACK\\n'`;
}

export function buildRetentionScript(targetPath: string, releaseRootPath: string, keepReleases: number): string {
  const target = shellQuote(targetPath);
  const releaseRoot = shellQuote(releaseRootPath);
  // 以 NUL/换行安全的方式遍历目录（不依赖 GNU find -printf），路径含空格也能正确保留与删除。
  return `
release_root=${releaseRoot}
if [ -d "$release_root" ]; then
  active=''
  if [ -L ${target} ]; then active=$(readlink ${target} || true); fi
  for entry in "$release_root"/*; do
    if [ ! -d "$entry" ]; then continue; fi
    mtime=$(stat -c %Y "$entry" 2>/dev/null || date -r "$entry" +%s 2>/dev/null || printf '0')
    printf '%s\\t%s\\n' "$mtime" "$entry"
  done | sort -nr | awk -F '\\t' -v keep=${keepReleases} -v active="$active" 'NR > keep && $2 != active { print $2 }' | while IFS= read -r stale; do
    rm -rf -- "$stale"
  done
fi`;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const RELEASES_MODE = RELEASE_LIST_MARKERS.mode;
const RELEASES_ACTIVE_MARKER = RELEASE_LIST_MARKERS.active;
const RELEASES_CURRENT_BEGIN = RELEASE_LIST_MARKERS.currentBegin;
const RELEASES_CURRENT_END = RELEASE_LIST_MARKERS.currentEnd;
const RELEASES_MANIFEST_BEGIN = RELEASE_LIST_MARKERS.manifestBegin;
const RELEASES_MANIFEST_END = RELEASE_LIST_MARKERS.manifestEnd;
const RELEASES_ROWS_BEGIN = RELEASE_LIST_MARKERS.rowsBegin;
const RELEASES_ROWS_END = RELEASE_LIST_MARKERS.rowsEnd;
const RELEASES_NO_CONTROL = RELEASE_LIST_MARKERS.noControl;

/** 一次性输出历史版本信息：模式、激活版本、current 指针、各版本 manifest、版本/历史包清单。 */
export function buildListReleasesScript(options: {
  targetPath: string;
  controlRootPath: string;
}): string {
  const target = shellQuote(options.targetPath);
  const manifests = shellQuote(`${options.controlRootPath}/manifests`);
  const releaseRoot = shellQuote(`${options.controlRootPath}/releases`);
  const packageRoot = shellQuote(`${options.controlRootPath}/packages`);
  const current = shellQuote(`${options.controlRootPath}/manifests/current.json`);
  return `set -eu
target=${target}
manifests=${manifests}
release_root=${releaseRoot}
package_root=${packageRoot}
current=${current}
if [ ! -d "$manifests" ]; then
  printf '%s\\n' '${RELEASES_NO_CONTROL}'
  exit 0
fi
if [ -d "$release_root" ] && [ -L "$target" ]; then
  printf '%s %s\\n' '${RELEASES_MODE}' 'versioned'
  if [ -L "$target" ]; then
    printf '%s %s\\n' '${RELEASES_ACTIVE_MARKER}' "$(basename "$(readlink "$target")")"
  fi
  printf '%s\\n' '${RELEASES_ROWS_BEGIN}'
  for release in "$release_root"/*; do
    if [ ! -d "$release" ]; then continue; fi
    name=$(basename "$release")
    mtime=$(stat -c %Y "$release" 2>/dev/null || date -r "$release" +%s 2>/dev/null || printf '0')
    sha=''
    if [ -f "$release/${RELEASE_MARKER}" ]; then sha=$(cat "$release/${RELEASE_MARKER}"); fi
    printf '%s\\t%s\\t%s\\n' "$name" "$mtime" "$sha"
  done
  printf '%s\\n' '${RELEASES_ROWS_END}'
elif [ -d "$package_root" ]; then
  printf '%s %s\\n' '${RELEASES_MODE}' 'inplace'
  printf '%s\\n' '${RELEASES_ROWS_BEGIN}'
  for package in "$package_root"/fe-deployer-*.tar.gz; do
    if [ ! -f "$package" ]; then continue; fi
    name=$(basename "$package" .tar.gz)
    mtime=$(stat -c %Y "$package" 2>/dev/null || date -r "$package" +%s 2>/dev/null || printf '0')
    sha=''
    if [ -f "$package.sha256" ]; then sha=$(cut -d ' ' -f1 "$package.sha256" 2>/dev/null || printf ''); fi
    printf '%s\\t%s\\t%s\\n' "$name" "$mtime" "$sha"
  done
  printf '%s\\n' '${RELEASES_ROWS_END}'
else
  printf '%s %s\\n' '${RELEASES_MODE}' 'none'
fi
printf '%s\\n' '${RELEASES_CURRENT_BEGIN}'
if [ -f "$current" ]; then cat -- "$current"; fi
printf '\\n%s\\n' '${RELEASES_CURRENT_END}'
for manifest in "$manifests"/*.json; do
  [ -f "$manifest" ] || continue
  name=$(basename "$manifest" .json)
  [ "$name" = 'current' ] && continue
  printf '%s %s\\n' '${RELEASES_MANIFEST_BEGIN}' "$name"
  cat -- "$manifest"
  printf '\\n%s\\n' '${RELEASES_MANIFEST_END}'
done`;
}

/**
 * 一键回滚切换脚本：持锁 → 校验目标版本目录与必需文件 → ln -s + mv 原子切换 target 符号链接。
 * current 指针由主进程在切换成功后另行写入。
 */
export function buildRollbackToReleaseScript(options: {
  targetPath: string;
  releasePath: string;
  lockPath: string;
  lockOwner: string;
  requiredFile: string;
  requiredFiles?: string[];
}): string {
  if (!/^[a-zA-Z0-9._-]+$/u.test(options.lockOwner)) {
    throw new Error('远程锁所有者只能包含字母、数字、点、下划线和短横线');
  }
  const target = shellQuote(options.targetPath);
  const release = shellQuote(options.releasePath);
  const lock = shellQuote(options.lockPath);
  const owner = shellQuote(options.lockOwner);
  const required = buildRequiredChecks(options.releasePath, options.requiredFile, options.requiredFiles);
  return `set -eu
target=${target}
release=${release}
lock=${lock}
owner=${owner}
link="$target.fe-deployer-link-rollback-$$"
if ! mkdir -- "$lock" 2>/dev/null; then
  printf '%s\\n' 'REMOTE_LOCK_HELD' >&2
  exit 75
fi
  cleanup() { rm -rf -- "$link"; rm -rf -- "$lock"; }
trap cleanup 0 1 2 15
printf '%s\\n' "$owner" > "$lock/owner"
test -d "$release"
if [ ! -L "$target" ]; then printf '%s\\n' 'REMOTE_TARGET_NOT_SYMLINK' >&2; exit 76; fi
if [ "$(readlink "$target")" = "$release" ]; then printf '%s\\n' 'REMOTE_ALREADY_ACTIVE' >&2; exit 77; fi
${required}
ln -s "$release" "$link"
mv -- "$link" "$target"
printf 'FE_DEPLOYER_ROLLBACK_SWITCHED\\n'`;
}

/**
 * 原地解压策略的回滚脚本：校验历史包 SHA-256 后叠加解压回发布目录，
 * 与原地解压发布相同的覆盖语义（同名覆盖、旧文件保留）。无快照，失败可能出现混合状态。
 */
export function buildInplaceRollbackScript(options: {
  targetPath: string;
  packagePath: string;
  lockPath: string;
  lockOwner: string;
  requiredFile: string;
  requiredFiles?: string[];
}): string {
  if (!/^[a-zA-Z0-9._-]+$/u.test(options.lockOwner)) {
    throw new Error('远程锁所有者只能包含字母、数字、点、下划线和短横线');
  }
  const target = shellQuote(options.targetPath);
  const packagePath = shellQuote(options.packagePath);
  const checksum = shellQuote(`${options.packagePath}.sha256`);
  const lock = shellQuote(options.lockPath);
  const owner = shellQuote(options.lockOwner);
  const required = buildRequiredChecks(options.targetPath, options.requiredFile, options.requiredFiles);
  return `set -eu
target=${target}
package=${packagePath}
checksum=${checksum}
lock=${lock}
owner=${owner}
if ! mkdir -- "$lock" 2>/dev/null; then
  printf '%s\\n' 'REMOTE_LOCK_HELD' >&2
  exit 75
fi
cleanup() { rm -rf -- "$lock"; }
trap cleanup 0 1 2 15
printf '%s\\n' "$owner" > "$lock/owner"
test -f "$package"
test -d "$target"
if [ -f "$checksum" ]; then
  if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$package" | cut -d ' ' -f1); else actual=$(shasum -a 256 "$package" | cut -d ' ' -f1); fi
  expected=$(cut -d ' ' -f1 "$checksum")
  test "$actual" = "$expected"
fi
tar -xzf "$package" -C "$target"
${required}
printf 'FE_DEPLOYER_ROLLBACK_SWITCHED\\n'`;
}
