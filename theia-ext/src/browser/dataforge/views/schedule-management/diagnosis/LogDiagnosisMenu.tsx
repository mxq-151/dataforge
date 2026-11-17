/**
 * 日志区域共享右键菜单。
 *
 * 三处日志渲染（任务实例详情「运行日志」页签、列表行内眼睛按钮的 LogModal、
 * 工作流 DAG 节点弹窗）统一使用本组件，避免各写一份右键逻辑。
 *
 * 行为约定：
 * - 只在日志展示区域生效；菜单显示时拦截浏览器默认右键菜单；
 * - 缺少任务实例标识 / 日志加载中 / 空日志：不弹菜单，把默认菜单交还浏览器；
 * - 有日志但解析不到 applicationId：菜单可弹，两个分析项置灰并展示原因。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DSTaskInstance } from '../../../types/dolphinscheduler';
import { countLogLines, DIAGNOSIS_MODE_LABEL, resolveLogMenuState, type ApplicationIdSource, type DiagnosisMode } from './taskDiagnosis';
import { useDiagnosisLauncher } from './DiagnosisProvider';
import './diagnosis.css';

const MENU_WIDTH = 200;
const MENU_HEIGHT = 116;

interface MenuState {
  x: number;
  y: number;
  applicationId?: string;
  applicationIdSource?: ApplicationIdSource;
  disabledReason?: string;
  note?: string;
}

export interface LogDiagnosisMenuProps {
  /** 为空表示缺少任务实例标识，此时不提供分析入口 */
  task?: DSTaskInstance | null;
  log: string;
  loading: boolean;
  className?: string;
  children: React.ReactNode;
}

export function LogDiagnosisMenu({ task, log, loading, className, children }: LogDiagnosisMenuProps) {
  const launcher = useDiagnosisLauncher();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // 点击外部 / Esc / 滚动时关闭（菜单是 fixed 定位，不跟随滚动）
  useEffect(() => {
    if (!menu) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    const onScroll = () => setMenu(null);
    document.addEventListener('mousedown', onDocMouseDown, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menu]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      // 没有 launcher（不在 DiagnosisProvider 内）时不接管右键
      if (!launcher) return;
      const state = resolveLogMenuState({
        taskInstanceId: task?.id,
        loading,
        log,
        appIds: task?.appIds
      });
      if (!state.show) return;

      e.preventDefault();
      e.stopPropagation();

      // 视口边缘收敛，避免菜单被裁掉
      const x = Math.max(4, Math.min(e.clientX, window.innerWidth - MENU_WIDTH - 4));
      const y = Math.max(4, Math.min(e.clientY, window.innerHeight - MENU_HEIGHT - 4));

      setMenu({
        x,
        y,
        applicationId: state.applicationId,
        applicationIdSource: state.applicationIdSource,
        note: state.note,
        disabledReason: launcher.available ? state.disabledReason : 'AI 服务配置未就绪，无法发起诊断'
      });
    },
    [launcher, task, loading, log]
  );

  const choose = useCallback(
    (mode: DiagnosisMode) => {
      if (!launcher || menu?.disabledReason) return;
      if (!task) return;
      launcher.open({
        task,
        mode,
        applicationId: menu?.applicationId,
        applicationIdSource: menu?.applicationIdSource,
        logLineCount: countLogLines(log)
      });
      setMenu(null);
    },
    [launcher, menu, task, log]
  );

  return (
    <div className={`log-diagnosis-surface${className ? ` ${className}` : ''}`} onContextMenu={handleContextMenu}>
      {children}
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            className="log-diagnosis-menu"
            style={{ left: menu.x, top: menu.y }}
            role="menu"
            data-testid="log-diagnosis-menu"
            onContextMenu={e => e.preventDefault()}
          >
            {(Object.keys(DIAGNOSIS_MODE_LABEL) as DiagnosisMode[]).map(mode => (
              <button
                key={mode}
                type="button"
                role="menuitem"
                className="log-diagnosis-menu__item"
                data-testid={`log-diagnosis-${mode}`}
                disabled={Boolean(menu.disabledReason)}
                title={menu.disabledReason}
                onClick={() => choose(mode)}
              >
                {DIAGNOSIS_MODE_LABEL[mode]}
              </button>
            ))}
            {menu.disabledReason ? (
              <div className="log-diagnosis-menu__hint" role="note">
                {menu.disabledReason}
              </div>
            ) : menu.note ? (
              <div className="log-diagnosis-menu__hint" role="note">
                {menu.note}
              </div>
            ) : null}
          </div>,
          document.body
        )}
    </div>
  );
}
