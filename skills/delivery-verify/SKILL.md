---
name: delivery-verify
description: Independently review an implementation or revision against its actual diff, public contracts, real execution path, and evidence boundary. Use for acceptance, cross-check, or code review; verification is read-only and does not repair product code.
---

# Delivery Verify

用独立输入和实际实现判断交付是否满足要求。验证默认不修改产品、测试、policy 或全局状态；修复交 `delivery-revise`。

## 输入与边界

- 读根 `AGENTS.md`、任务卡、实际 diff、本批新增文件、直接调用路径和相关规格段。
- 施工摘要只用于定位命令和声称范围，不能替代 diff、源码或实际结果。
- 开始前确认被验文件暂停写入，记录分支/HEAD 和本批 dirty 边界；不复制整个工作树，不建立 checkpoint。
- 不读取全部历史回执。只有当前源码、测试和契约不能解释某项行为时，才追溯相关历史。

## 按风险检查

1. 对照任务卡的写集审查本批全部 diff，追查直接调用方/被调用方，而不是重审整个仓库。
2. 检查正常路径、错误传播、状态转换和关键不变量。涉及权限、owner、审批、并发/CAS、取消/unknown、存储生命周期或数据泄漏时，重点核实拒绝后的副作用边界。
3. 使用 [测试策略](references/test-policy.md) 选择现有真实入口和独立方法：
   - 新输入或边界值；
   - 对抗性反例；
   - 从公开结果对照 owner 持久的真实事实；
   - 必要的登记/生成物重算。

   不要求每种方法全部执行，也不以复跑施工者同一组断言替代独立性。
4. 文档用事实、链接、状态和 diff 对照；UI 用现有 lint/build 和获授权浏览器场景；公共契约/权限/存储使用真实 public port 的正向闭环和相关负向输入。
5. 直接调用纯实现或 mock 只证明离线局部行为。fixture、临时数据库、loopback、native adapter、browser 和真实 provider 是不同证据层。
6. 临时验证优先 stdin 或临时目录，结果留在聊天。发现必须长期防护的真实链路缺口时，交 Revise 加入现有入口。
7. 只重跑本批变化或疑点所需入口。输入未变的旧结果可以复用；旧 registry、旧 gate 或旧 hash 不能证明新实现。
8. 没有权限或环境时明确未运行及影响，不把跳过项计为通过。

## 必须严查的范围

以下规则不得用“局部通过”或效率理由放宽：

- 真实 actor、authority 和审批来源；
- 模块 owner 与唯一事实源；
- scope、revision、digest、lease 和 stale/revoked 拒绝；
- 原子性、幂等、CAS 和已派发未决副作用的 unknown/不重放语义；
- 数据完整性、恢复和隔离边界；
- 凭据、用户私密内容或隐藏推理的暴露；
- 未授权的外部副作用、费用和生产影响。

测试 signer、预注入权限、fake approval 或 fixture 不能描述成真实 trusted interaction。

## 输出

先给可执行结论：哪些目标有证据，哪些被阻塞，是否建议接受。缺陷包含：

- 严重程度；
- 文件与行；
- 最小触发输入；
- 预期与实际；
- 影响；
- 最小修复方向。

同时列出：

- 使用的独立方法和关键命令/退出码；
- 实际通过范围；
- 证据层级；
- 未运行或 gated 的边界；
- 是否存在只影响偏好、而非契约的观察。

没有缺陷也要写验证范围，不使用空泛的“全部通过”。正式接受状态由 Base 写入；验证结论只对所验 diff 和输入成立。

## 增量复核

修订后只复核：

- 原缺陷是否闭合；
- 新增 diff 是否引入相同根因或新风险；
- 受影响回归是否仍通过。

没有新风险时不重新开启全片审计。接近压缩边界时，把当前验证片、diff/dirty 边界、已执行命令与结论、剩余检查和下一动作交接给新的 verifier 或 Base。
