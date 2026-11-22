---
description: 任务智能诊断（自然语言入口，自动识别引擎与诊断类型）
agent: diag-orchestrator
subtask: false
---

# 任务

用户描述了某个数据任务的异常，需要定位原因。

现象描述：

$ARGUMENTS

# 执行

按 `diag-orchestrator` 的完整状态机执行（S0→S6、mode 判定与硬性要求均以该 agent 定义为准），不要跳步。

如果上面的「现象描述」不是在报障（是提问、寒暄或一条无关指令），不要启动状态机：按 `diag-orchestrator` 的「对话分诊」直接回答用户；只是缺任务引用时问一句即可。
