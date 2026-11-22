/**
 * macOS 打包后钩子：给 DataForge.app 做 ad-hoc 代码签名。
 *
 * 背景：electron-builder 在没有签名身份时（CSC_IDENTITY_AUTO_DISCOVERY=false，仓库里没有
 * 开发者证书）会整体跳过签名，而 Electron 自带的二进制只带 linker-signed 的 ad-hoc 签名。
 * 打包过程中 Info.plist / Resources 又被改写过，bundle 签名就此失效：
 *   codesign --verify 报 "code has no resources but signature indicates they must be present"
 *   codesign -dv 显示 Sealed Resources=none
 * 这种包拷到别的 Mac（Apple Silicon 必须 ad-hoc 签名才允许运行）会被 Gatekeeper
 * 判为「已损坏，无法打开」。
 *
 * ad-hoc 签名（`codesign --sign -`）不需要任何证书，作用是把整个 bundle 的资源密封起来，
 * 让 macOS 允许执行。它不等于 Developer ID：拷到别的机器首次打开仍会被 Gatekeeper 提示，
 * 需右键打开 / 系统设置里放行 / `xattr -cr` 清 quarantine。
 */

const { execFileSync } = require('child_process');
const { readdirSync } = require('fs');
const path = require('path');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }
  // 配置了真实签名身份（Developer ID）时，交给 electron-builder 自己签
  if (process.env.CSC_NAME || process.env.CSC_LINK) {
    console.log('[afterPack] 检测到 CSC_NAME/CSC_LINK，跳过 ad-hoc 签名');
    return;
  }

  const appEntry = readdirSync(context.appOutDir).find(entry => entry.endsWith('.app'));
  if (!appEntry) {
    throw new Error(`[afterPack] ${context.appOutDir} 下没有找到 .app 产物`);
  }
  const appPath = path.join(context.appOutDir, appEntry);

  console.log(`[afterPack] ad-hoc 签名（密封资源，无证书也可执行）：${appPath}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });

  // 自检：密封资源必须校验通过，否则包带出去同样是「已损坏」
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
  console.log('[afterPack] ad-hoc 签名校验通过');
};
