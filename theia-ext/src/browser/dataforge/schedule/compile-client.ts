/**
 * 浏览器侧调用 Node 编译服务（127.0.0.1:4097 的 /compile/java-scala）。
 * 渲染进程不能 spawn，编译必须走 Theia 后端；返回的 stdout/stderr 原样透传。
 * 控制端口需要一次性 token，统一走 controlFetch。
 */
import { controlFetch } from '../services/control-client';

export interface CompileRequestPayload {
  codeContent: string;
  /** 单文件语言；批量时按每个入口的扩展名判断，可不传 */
  codeType?: 'java' | 'scala';
  entryPath?: string;
  /** 批量入口：多个程序一次构建、只产出一个 jar */
  entryPaths?: string[];
  /** 批量入口源码（键=绝对路径）；不传则编译服务读磁盘 */
  entryContents?: Record<string, string>;
  projectRoot?: string;
  sourceRoots?: string[];
  packageName?: string;
  fileName?: string;
  projectCode?: string;
  mavenHome?: string;
  /** spark-app / flink-app 决定 pom 中 provided 依赖；缺省由后端按路径/源码判断 */
  framework?: 'spark' | 'flink';
  /** thin（默认）/ fat：fat 会把 app pom 的第三方依赖一起打进 jar */
  packageType?: 'thin' | 'fat';
  /** app 的 pom.xml；缺省由后端按框架查找 */
  appPomPath?: string;
}

/** 单个入口的编译元信息（批量时每个任务节点按 entryPath 取自己的 mainClass） */
export interface CompileEntryResult {
  entryPath: string;
  fileName: string;
  codeType: 'java' | 'scala';
  packageName: string;
  className: string;
  mainClass: string;
}

export interface NodeCompileResult {
  success: boolean;
  jarPath: string;
  output: string;
  error: string;
  packageName: string;
  className: string;
  mainClass: string;
  buildDir: string;
  command: string;
  sourceFiles: string[];
  missing: string[];
  /** 每个入口的 package / class / mainClass（单入口时长度为 1） */
  entries?: CompileEntryResult[];
}

/** 从源码提取 package（与原项目 compileService 的正则一致） */
export function extractSourcePackage(code: string): string {
  const match = code.match(/^package\s+([\w.]+)\s*;?\s*$/m);
  return match ? match[1] : '';
}

export const COMPILE_ENDPOINT = 'http://127.0.0.1:4097/compile/java-scala';
/** 流式编译：与 COMPILE_ENDPOINT 同一份实现，边编译边推送输出（NDJSON） */
export const COMPILE_STREAM_ENDPOINT = 'http://127.0.0.1:4097/compile/java-scala/stream';

export async function compileJavaScala(req: CompileRequestPayload): Promise<NodeCompileResult> {
  const res = await controlFetch(COMPILE_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req)
  });
  let data: { ok?: boolean; result?: NodeCompileResult; error?: string };
  try {
    data = await res.json();
  } catch {
    throw new Error(`编译服务返回非 JSON 响应（HTTP ${res.status}）`);
  }
  if (!data.result) {
    throw new Error(data.error || `编译服务调用失败（HTTP ${res.status}）`);
  }
  return data.result;
}

interface CompileStreamEvent {
  type?: 'log' | 'result' | 'error';
  text?: string;
  result?: NodeCompileResult;
  error?: string;
}

/**
 * 流式编译：每收到一段 stdout/stderr 就回调 onLog，编译结束后返回完整结果。
 * 输出走 NDJSON（一行一个事件），避免把 Maven 日志一次性憋到结束才给界面。
 */
export async function compileJavaScalaStream(
  req: CompileRequestPayload,
  handlers: { onLog?: (text: string) => void; signal?: AbortSignal; endpoint?: string } = {}
): Promise<NodeCompileResult> {
  const res = await controlFetch(handlers.endpoint ?? COMPILE_STREAM_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
    signal: handlers.signal
  });
  if (!res.ok) {
    // 参数错误等直接返回 JSON（不进入流式输出）
    const text = await res.text().catch(() => '');
    let message = `编译服务调用失败（HTTP ${res.status}）`;
    try {
      const data = JSON.parse(text) as { error?: string };
      if (data?.error) {
        message = data.error;
      }
    } catch {
      if (text.trim()) {
        message = text.trim().slice(0, 300);
      }
    }
    throw new Error(message);
  }
  if (!res.body) {
    throw new Error(`编译服务未返回输出流（HTTP ${res.status}）`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: NodeCompileResult | undefined;
  let failure: string | undefined;

  const handleLine = (raw: string): void => {
    const line = raw.trim();
    if (!line) {
      return;
    }
    let event: CompileStreamEvent;
    try {
      event = JSON.parse(line) as CompileStreamEvent;
    } catch {
      // 非 JSON 行（理论上不会出现）：按普通日志处理，不打断编译
      handlers.onLog?.(`${line}\n`);
      return;
    }
    if (event.type === 'log' && typeof event.text === 'string') {
      handlers.onLog?.(event.text);
      return;
    }
    if (event.type === 'result' && event.result) {
      result = event.result;
      return;
    }
    if (event.type === 'error') {
      failure = event.error || '编译服务调用失败';
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    handleLine(buffer);
  }
  if (!result) {
    throw new Error(failure || `编译服务未返回结果（HTTP ${res.status}）`);
  }
  return result;
}
