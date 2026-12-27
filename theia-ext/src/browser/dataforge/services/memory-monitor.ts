/**
 * 渲染进程内存监控（纯诊断，不参与业务逻辑）。
 *
 * 背景：桌面端长时间空闲后偶发「点击无反应」，崩溃报告显示 renderer V8 堆 OOM
 * （MarkCompactCollector: young object promotion failed）。常规操作无法稳定复现，
 * 因此常驻一个轻量采样器，把堆使用率、DOM 规模与各 widget 占用写入后端日志
 * （renderer 的 console 由 Theia 转发到后端 logger，最终出现在 npm start 终端里），
 * 便于下次复现时从日志还原堆增长曲线与内存集中位置。
 *
 * 采样策略：
 * - 常态：每 60s 打一条 INFO；
 * - 堆使用率 >= 60%：改为每 10s 打一条 WARN，并附带各 widget 节点数/文本长度；
 * - 堆使用率 >= 80%：改为 ERROR。
 */

interface HeapMemoryInfo {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

interface WidgetUsage {
  id: string;
  nodes: number;
  textLength: number;
}

const BASE_INTERVAL_MS = 60_000;
const PRESSURE_INTERVAL_MS = 10_000;
const WARN_RATIO = 0.6;
const ERROR_RATIO = 0.8;
const FIRST_SAMPLE_DELAY_MS = 5_000;
const TOP_WIDGET_COUNT = 6;

let installed = false;

function readMemory(): HeapMemoryInfo | undefined {
  const perf = performance as Performance & { memory?: HeapMemoryInfo };
  return perf.memory;
}

function toMb(bytes: number): string {
  return (bytes / 1048576).toFixed(1);
}

function collectWidgetUsage(): WidgetUsage[] {
  try {
    const widgets = Array.from(document.querySelectorAll<HTMLElement>('.lm-DockPanel-widget'));
    const usage: WidgetUsage[] = widgets.map(widget => ({
      id: widget.id || '?',
      nodes: widget.getElementsByTagName('*').length,
      textLength: widget.textContent?.length ?? 0
    }));
    usage.sort((a, b) => b.nodes - a.nodes || b.textLength - a.textLength);
    return usage.slice(0, TOP_WIDGET_COUNT);
  } catch {
    return [];
  }
}

function buildSnapshot(): Record<string, unknown> {
  const memory = readMemory();
  const widgets = collectWidgetUsage();
  return {
    at: new Date().toISOString(),
    visibility: document.visibilityState,
    domNodes: document.getElementsByTagName('*').length,
    heap: memory
      ? {
          usedMB: Number(toMb(memory.usedJSHeapSize)),
          totalMB: Number(toMb(memory.totalJSHeapSize)),
          limitMB: Number(toMb(memory.jsHeapSizeLimit)),
          ratio: memory.jsHeapSizeLimit > 0 ? Number((memory.usedJSHeapSize / memory.jsHeapSizeLimit).toFixed(4)) : null
        }
      : null,
    widgets
  };
}

function formatSnapshot(snapshot: Record<string, unknown>): string {
  const heap = snapshot.heap as
    | { usedMB: number; totalMB: number; limitMB: number; ratio: number | null }
    | null;
  const widgets = (snapshot.widgets as WidgetUsage[]) ?? [];
  const widgetText = widgets.map(w => `${w.id}:${w.nodes}n/${w.textLength}t`).join(',');
  const heapText = heap
    ? `used=${heap.usedMB}MB total=${heap.totalMB}MB limit=${heap.limitMB}MB ratio=${heap.ratio !== null ? (heap.ratio * 100).toFixed(1) + '%' : 'n/a'}`
    : 'heap=n/a';
  return `[DF-MEM] ${heapText} dom=${snapshot.domNodes} vis=${snapshot.visibility} widgets=[${widgetText}]`;
}

function sampleAndSchedule(): void {
  const memory = readMemory();
  if (!memory || !memory.jsHeapSizeLimit) {
    window.setTimeout(sampleAndSchedule, BASE_INTERVAL_MS);
    return;
  }
  const ratio = memory.usedJSHeapSize / memory.jsHeapSizeLimit;
  const line = formatSnapshot(buildSnapshot());
  if (ratio >= ERROR_RATIO) {
    console.error(line);
  } else if (ratio >= WARN_RATIO) {
    console.warn(line);
  } else {
    console.log(line);
  }
  window.setTimeout(sampleAndSchedule, ratio >= WARN_RATIO ? PRESSURE_INTERVAL_MS : BASE_INTERVAL_MS);
}

/** 幂等安装渲染进程内存监控；仅当前端启动时调用一次。 */
export function installMemoryMonitor(): void {
  if (installed) {
    return;
  }
  installed = true;
  if (!readMemory()) {
    console.warn('[DF-MEM] performance.memory 不可用，内存监控未启用');
    return;
  }
  (window as unknown as { __dfMemorySnapshot?: () => Record<string, unknown> }).__dfMemorySnapshot = buildSnapshot;
  window.setTimeout(sampleAndSchedule, FIRST_SAMPLE_DELAY_MS);
}
