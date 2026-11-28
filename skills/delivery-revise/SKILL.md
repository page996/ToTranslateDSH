---
name: delivery-revise
description: Fix a confirmed batch of defects by root cause inside the original task scope, preserve assertions and authority boundaries, run focused regression, and return the increment for independent verification. Use for a defect list or review findings; use delivery-build when no confirmed defects exist.
---

# Delivery Revise

在原批次目标和授权内闭合一组缺陷。修订不是重新设计全部模块，也不重启一轮微切片流程。

## 输入

- 读根 `AGENTS.md`、缺陷清单、原任务卡的目标/契约/写集/权限、具体失败输入和相关代码。
- 读当前 `git status` 与已有 diff，区分本批修订和原实现，不覆盖他人 dirty。
- 用户直接报 bug 时，先定位事实和最小复现路径；不为缺陷清单格式另开准备片。
- 只有一个清晰、低风险的小缺陷时可直接修，不为流程制造多角色轮次。

## 修订

1. 按共同根因、owner 和文件合并处理，保留每个 issue ID 的对应关系。已有失败事实足够时直接定位，不为“留痕”重复制造失败或复制源码前像。
2. 通过公开调用路径确认契约，修根因、错误传播和副作用边界。只改变本批允许的行为；内部实现选择由 Worker 自主完成。
3. 不删除仍有效断言、不吞错、不隐藏状态、不放宽 scope/authority/owner、原子性或重放/unknown 规则来通过验收。
4. 意见与实际代码不符时，用输入和代码依据标为不适用或待澄清，不盲改。
5. 新公共决策、无关问题、未授权外部副作用或冲突写入交 Base；其它可独立修复的部分继续。
6. 同一批相关缺陷一次修完再交回验证。优先把必须长期保护的场景加入已有真实链路入口。

## 验证

- 复验原失败和相邻正常路径，只重跑受影响检查。
- 公共边界变化时补相关负向、权限拒绝、并发/恢复输入；没有新风险时不重演整片全部测试。
- fixture、临时数据库、loopback、browser、provider 和生产是不同证据层。缺外部前置时保留 `gated`。
- 临时反例优先使用 stdin 或临时目录，不新建 R1/R2 对拍脚本或每测回执。

## 交付

按 issue 给出：

- `已修复` / `未修复` / `不适用`；
- 根因和最小修复方向；
- 修改文件；
- 实际命令与退出码；
- 证据层级；
- 剩余风险。

完成后停写相关文件，交 `delivery-verify` 复核增量；全局接受状态和队列由 Base 更新。

接近压缩边界时，交接当前缺陷批次、HEAD/dirty、活动命令、已验证结果、未解决项和下一动作。接手者复用未变化证据，不重复整片调查。
