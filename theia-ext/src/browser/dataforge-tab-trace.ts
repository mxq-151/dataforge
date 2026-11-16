/**
 * 临时诊断埋点：定位「模块切换后主区/侧栏 tab 与当前模块不一致」的问题。
 *
 * 开关（便于后续整体移除）：
 *   - URL 查询参数 `?dfTabTrace=0` 强制关闭；
 *   - `?dfTabTrace=1` 强制开启；
 *   - 否则读 localStorage 的 `dataforge.debug.tabTrace`（'1' 开启，默认关闭）。
 *
 * 每条记录以 `[DFTAB]` 前缀输出到 console，并保留在 `window.__dfTabTrace` 中，
 * 便于用脚本一次性导出、按 seq 排序复盘时序。
 */
import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';

const TRACE_KEY = 'dataforge.debug.tabTrace';
const MAX_BUFFER = 1000;

export interface TraceRecord {
    seq: number;
    /** performance.now()，毫秒，保留 1 位小数 */
    t: number;
    /** Date.now()，便于和网络请求日志对齐 */
    ts: number;
    event: string;
    [key: string]: unknown;
}

function resolveEnabled(): boolean {
    try {
        const flag = new URLSearchParams(window.location.search).get('dfTabTrace');
        if (flag === '0') {
            return false;
        }
        if (flag === '1') {
            return true;
        }
        return window.localStorage.getItem(TRACE_KEY) === '1';
    } catch {
        return false;
    }
}

export const TAB_TRACE_ENABLED = resolveEnabled();

let seq = 0;
const buffer: TraceRecord[] = [];

export function trace(event: string, payload?: Record<string, unknown>): void {
    if (!TAB_TRACE_ENABLED) {
        return;
    }
    const record: TraceRecord = {
        seq: ++seq,
        t: Math.round(performance.now() * 10) / 10,
        ts: Date.now(),
        event,
        ...payload
    };
    buffer.push(record);
    if (buffer.length > MAX_BUFFER) {
        buffer.shift();
    }
    // eslint-disable-next-line no-console
    console.log('[DFTAB]', JSON.stringify(record));
}

export function traceDump(): TraceRecord[] {
    return buffer.slice();
}

/** 当前 DOM 中各区域 tab 条的真实渲染状态（诊断用，不参与业务逻辑） */
function domTabBars(root: string): unknown[] {
    return Array.from(document.querySelectorAll<HTMLElement>(`${root} .lm-TabBar`)).map(bar => {
        const style = window.getComputedStyle(bar);
        return {
            className: bar.className,
            display: style.display,
            visible: style.display !== 'none' && bar.offsetParent !== null,
            current: (bar.querySelector('.lm-TabBar-tab.lm-mod-current .lm-TabBar-tabLabel') as HTMLElement | null)?.textContent ?? null,
            tabs: Array.from(bar.querySelectorAll<HTMLElement>('.lm-TabBar-tab')).map(tab => ({
                label: (tab.querySelector('.lm-TabBar-tabLabel') as HTMLElement | null)?.textContent ?? '',
                current: tab.classList.contains('lm-mod-current'),
                hidden: tab.classList.contains('lm-mod-hidden'),
                title: tab.getAttribute('title') ?? ''
            }))
        };
    });
}

/** 区域里各个 widget 节点是否真的可见（tab 与内容不一致时最直接的证据） */
function domWidgetNodes(panelSelector: string): unknown[] {
    const panel = document.querySelector(panelSelector);
    if (!panel) {
        return [];
    }
    return Array.from(panel.querySelectorAll<HTMLElement>('.lm-DockPanel-widget')).map(node => ({
        id: node.id,
        className: node.className,
        display: window.getComputedStyle(node).display,
        hidden: node.classList.contains('lm-mod-hidden'),
        height: Math.round(node.getBoundingClientRect().height),
        text: (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
    }));
}

/** shell + DOM 的一次完整快照：主区/左栏/底部的 tab 列表、当前项、可见性 */
export function shellSnapshot(shell: ApplicationShell, extra?: Record<string, unknown>): Record<string, unknown> {
    const left = shell.leftPanelHandler;
    const mainWidgets = shell.getWidgets('main');
    const current = shell.currentWidget;
    return {
        ...extra,
        activeWidgetId: shell.activeWidget?.id,
        currentWidgetId: current?.id,
        mainWidgets: mainWidgets.map(widget => ({
            id: widget.id,
            label: widget.title.label,
            current: widget === current,
            attached: widget.isAttached,
            disposed: widget.isDisposed
        })),
        leftTitles: Array.from(left.tabBar.titles).map(title => title.owner.id),
        leftCurrentTitle: left.tabBar.currentTitle ? left.tabBar.currentTitle.owner.id : null,
        leftDockCurrent: (left.dockPanel as unknown as { currentWidget?: { id?: string } }).currentWidget?.id ?? null,
        leftExpansion: String(left.state.expansion),
        bottomExpansion: String((shell as unknown as { bottomPanelState: { expansion: unknown } }).bottomPanelState.expansion),
        dom: {
            mainTabs: domTabBars('#theia-main-content-panel'),
            leftTabs: domTabBars('#theia-left-content-panel'),
            bottomTabs: domTabBars('#theia-bottom-content-panel'),
            mainWidgetNodes: domWidgetNodes('#theia-main-content-panel'),
            leftWidgetNodes: domWidgetNodes('#theia-left-content-panel')
        }
    };
}

interface TraceWindow extends Window {
    __dfTabTrace?: {
        enabled: boolean;
        dump: () => TraceRecord[];
    };
}

if (TAB_TRACE_ENABLED) {
    (window as unknown as TraceWindow).__dfTabTrace = {
        enabled: true,
        dump: traceDump
    };
}
