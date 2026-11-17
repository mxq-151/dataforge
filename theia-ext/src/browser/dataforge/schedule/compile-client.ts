/**
 * 浏览器侧调用 Node 编译服务（127.0.0.1:4097 的 /compile/java-scala）。
 * 渲染进程不能 spawn，编译必须走 Theia 后端；返回的 stdout/stderr 原样透传。
 */
export interface CompileRequestPayload {
    codeContent: string;
    codeType: 'java' | 'scala';
    entryPath?: string;
    projectRoot?: string;
    sourceRoots?: string[];
    packageName?: string;
    fileName?: string;
    projectCode?: string;
    mavenHome?: string;
    /** spark-app / flink-app 决定 pom 中 provided 依赖；缺省由后端按路径/源码判断 */
    framework?: 'spark' | 'flink';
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
}

export const COMPILE_ENDPOINT = 'http://127.0.0.1:4097/compile/java-scala';

export async function compileJavaScala(req: CompileRequestPayload): Promise<NodeCompileResult> {
    const res = await fetch(COMPILE_ENDPOINT, {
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
