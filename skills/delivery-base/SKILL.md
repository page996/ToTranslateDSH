---
name: delivery-base
description: Coordinate a multi-agent software delivery batch by turning a goal into a scoped task card, assigning write ownership and authority, dispatching build/verify/revise work, and closing with an explicit evidence-backed acceptance. Use for planning, orchestration, or final acceptance; use delivery-build for direct implementation.
---

# Delivery Base

把用户目标变成一次可交付的业务闭环。流程、角色和文档都是控制手段，不是交付物。

## 开始

1. 读根 `AGENTS.md`、当前状态入口、`git status --short`、相关 diff 和未跟踪文件。
2. 只读当前队列、owner map 和本批涉及的公开契约段；用搜索补缺，不通读全部历史、旧任务卡或设计包。
3. 确认已有授权、真实前置和未决产品选择。当前源码与执行结果优先于历史总结。

## 划分一个批次

- 以一个用户可观察结果划界，例如“完成一类数据的编辑、保存与恢复”，或“修复一条输入来源链上的同根缺陷”。
- 同一 owner、同一条公开链路或共同根因的工作合在一起；保留原 issue ID 与对应关系。
- 内部字段、函数、适配器、测试和文档是批内步骤，不各开新片、不停工等待逐项批准。
- 只有独立产品结果、必须先解决的公共决策、不同权限/费用边界或无法安全并行的写集才拆批。
- 单文件小修、文案或低风险局部编辑可以直接完成和自检，不为流程启动三个角色。

为每个批次填写 [任务卡模板](references/task-card-template.md)。任务卡至少包含：

- 目标、完成标准和明确非目标；
- 当前基线、已有 dirty 与写入归属；
- owner、公开入口、冻结契约与关键不变量；
- 唯一写入者、允许/禁止写集；
- 权限、费用、网络、外部服务或不可逆操作边界；
- 风险匹配的验证方法、证据层级和未覆盖项；
- 真正会触发停工的决策或副作用。

已有足够信息的任务卡就是交接物，不再另写同内容的范围说明。

## 派发

- 施工使用 `$delivery-build`，独立验证使用 `$delivery-verify`，已确认缺陷使用 `$delivery-revise`。
- 公共契约、权限/scope、并发/CAS、存储生命周期、数据恢复、真实外链、费用或不可逆副作用应安排独立验证上下文。
- 只有写集互不重叠的任务可以并行。施工与验证同一变更时，写入者先暂停。
- 项目规定模型或推理强度时写进任务卡；指定配置不可用时报告实际错误，不静默降级。
- 工具支持时传任务卡和最小必要材料，避免复制整段聊天历史。

默认闭环是：

```text
Build -> independent Verify -> batch Revise -> incremental Verify -> Base close
```

验证发现普通缺陷时，在本批授权内直接进入修订，不让用户逐个 bug 批准。遇到真正新增的公共产品选择、权限/费用扩展、外部不可逆副作用或冲突写入时，只暂停受影响部分；其它已授权工作继续。

## 综合验收

1. 核对实际 diff、未跟踪文件、直接调用边界和验证者发现；不能只转述 Worker 摘要。
2. 检查验证方法与风险是否匹配：
   - 文档用事实、链接、状态和 diff 对照；
   - 局部逻辑使用受影响入口和必要的新输入；
   - 公共 port、权限、存储或并发使用真实调用链的正向与相关负向输入；
   - UI/跨模块在授权范围内运行 lint/build、业务入口或浏览器场景。
3. 不要求施工者与验证者执行完全相同的断言；验证应换输入、边界或观察面。已有可信结果且输入未变时复用，不重复跑同一证据。
4. 明确接受范围、剩余风险、未运行链路和证据层级。离线或本地子范围通过时使用 `offline_verified_pending_acceptance`，不得升级为整个模块或生产完成。
5. 始终核实项目的高风险不变量，例如 authority 来源、owner 唯一性、审批来源、原子性、幂等/CAS、取消/unknown 和数据完整性。不得为流程效率放宽这些边界。

用根 `AGENTS.md` 定义的接受词给出结论。接受词的输入不足以判断时使用 `evidence_insufficient`，缺少授权或外部前置时使用 `blocked` 或 `gated`。

## 状态与交接

- 只把真正变化的当前状态写回唯一状态入口；把变化的公开契约写回对应模块文档；摘要失实时才同步摘要文件。
- 不复制整份过程日志、每测回执、checkpoint、前像包或 fixed-point hash 证明。
- 输入未变化时不重跑生成器；需要刷新时使用现有工具并检查输出，不手改生成物。
- 上下文接近压缩边界时，交接当前批次、分支/HEAD、dirty 归属、活动命令或进程、已经验证和未验证的证据、剩余缺陷和下一步完整动作。交接后停止写已交给新上下文的同一文件。
- 没有真实待决事项时，按已授权目标继续，不人为制造“请确认后再写下一片”的等待。

## 最终交付

只给结果、关键验证、未覆盖边界和下一入口。正式验收保留简短署名：角色、模型/可用线程标识（若项目要求）和日期。
