/**
 * electron-builder 钩子：所有产物（dmg/zip 等）落盘后触发。
 *
 * 此时调用清理脚本的 --auto 模式，只删除打包中间产物里的 .app（及其注册），
 * 保留刚生成的 dmg/zip/blockmap 等交付物。这样每次打包完自动清理，
 * 不会再让构建目录里的 .app 残留在 LaunchServices / Launchpad 里。
 *
 * 挂在 electron-builder.yml 的 afterAllArtifactBuild。
 */

const { spawnSync } = require('child_process');
const path = require('path');

module.exports = async function afterAllArtifactBuild() {
  const root = path.resolve(__dirname, '..');
  const script = path.join(root, 'scripts', 'clean-build-artifacts.sh');

  const result = spawnSync('bash', [script, '--auto', '--apply', '--yes'], {
    cwd: root,
    stdio: 'inherit',
  });

  if (result.error) {
    console.warn('[auto-clean] 清理脚本调用失败:', result.error.message);
  } else if (result.status !== 0) {
    console.warn(`[auto-clean] 清理脚本退出码 ${result.status}`);
  }

  // 钩子约定返回追加的产物路径数组，这里没有新增产物
  return [];
};
