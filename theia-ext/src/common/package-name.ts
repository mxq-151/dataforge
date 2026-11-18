/**
 * Java/Scala 源码「package 声明」解析（纯函数，浏览器与 Node 共用）。
 *
 * Scala 允许**连续多个 package 子句**，语义是逐层嵌套：
 *
 *   package com.dataforge.ods.send
 *   package com.demo.producer
 *
 * 等价于 `com.dataforge.ods.send.com.demo.producer`，编译产物也确实落在这个包下
 * （`com/dataforge/ods/send/com/demo/producer/Xxx.class`）。只取第一条会得到错误的
 * 主类（mainClass 指向不存在的类，调度任务运行时报 ClassNotFoundException），
 * 因此把所有连续的 package 子句按出现顺序拼接。
 *
 * 注意两条口径的分工：
 * - `packageOfSource`（拼接）：编译 / mainClass 用——类真实所在包；
 * - `firstPackageOf`（第一条）：**命名中段**用——工作流名、任务名、资源中心目录
 *   与历史行为保持一致（`com.dataforge.ods.send` → `ods_send`），不能被误留的
 *   第二条 package 撑爆。
 */
export function packageOfSource(code: string): string {
  const lines = (code ?? '').split('\n');
  const firstIndex = lines.findIndex(line => /^\s*package\s+[\w.]+\s*;?\s*$/.test(line));
  if (firstIndex < 0) {
    return '';
  }

  const parts: string[] = [];
  let inBlockComment = false;
  for (let index = firstIndex; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (inBlockComment) {
      if (line.includes('*/')) {
        inBlockComment = false;
      }
      continue;
    }
    // package 链之间允许空行与注释，遇到第一条其它语句就结束
    if (!line || line.startsWith('//')) {
      continue;
    }
    if (line.startsWith('/*')) {
      inBlockComment = !line.includes('*/');
      continue;
    }
    const match = /^package\s+([\w.]+)\s*;?$/.exec(line);
    if (!match) {
      break;
    }
    parts.push(match[1]);
  }
  return parts.join('.');
}

/** 第一条 package 子句（命名中段口径，与拼接前的历史行为一致） */
export function firstPackageOf(code: string): string {
  const match = (code ?? '').match(/^\s*package\s+([\w.]+)\s*;?\s*$/m);
  return match ? match[1] : '';
}
