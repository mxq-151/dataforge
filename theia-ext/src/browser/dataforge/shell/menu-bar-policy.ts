/**
 * Electron 桌面端应用菜单栏显示策略。
 *
 * Theia 在自定义标题栏（`window.titleBarStyle=custom`）下会把应用主菜单
 * （File / Edit / Selection / View ...）渲染进顶部标题区。macOS 使用系统菜单栏、
 * 窗口内不显示；Windows / Linux 则会一直挂在标题栏旁边。
 *
 * 这里把判定与写入逻辑收成纯函数：仅 Electron 桌面端且非 macOS 时，以会话级偏好
 * `window.menuBarVisibility=hidden` 隐藏菜单栏（不落盘、优先级最高）；
 * 浏览器端与 macOS 不触碰偏好，保持原有行为。
 */

export const MENU_BAR_VISIBILITY_PREFERENCE = 'window.menuBarVisibility';

export interface MenuBarPreferenceSetter<TScope> {
  set(name: string, value: string, scope: TScope): Promise<unknown>;
}

/** 是否需要隐藏窗口内菜单栏：Electron 桥存在且不是 macOS。 */
export function shouldHideElectronMenuBar(hasElectronBridge: boolean, userAgent: string): boolean {
  return hasElectronBridge && !/Macintosh/i.test(userAgent);
}

/** 按环境策略隐藏菜单栏，返回是否执行了写入。 */
export async function applyElectronMenuBarPolicy<TScope>(
  preferenceService: MenuBarPreferenceSetter<TScope>,
  scope: TScope,
  hasElectronBridge: boolean,
  userAgent: string
): Promise<boolean> {
  if (!shouldHideElectronMenuBar(hasElectronBridge, userAgent)) {
    return false;
  }
  await preferenceService.set(MENU_BAR_VISIBILITY_PREFERENCE, 'hidden', scope);
  return true;
}
