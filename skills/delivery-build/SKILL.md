---
name: delivery-build
description: Implement one approved software delivery batch inside an explicit write set, including related wiring, error/state handling, and risk-based self-testing. Use for net-new features or fixes without a confirmed defect list; use delivery-revise for confirmed defects and delivery-verify for read-only review.
---

# Delivery Build

一次完成一批相关实现、公开接线和必要自测。自测通过不等于最终接受。

## 输入

- 读根 `AGENTS.md`、本次任务卡、`git status --short`、目标文件现有 diff 和未跟踪内容。
- 读目标源码、直接调用方/被调用方、owner 契约和相关高风险不变量段。
- 小任务没有独立任务卡时，从用户请求确认目标、owner、写集和完成条件后直接开始，不为格式另写计划。
- 缺失信息先查当前实现和实际入口。只有会改变公共产品选择、权限或不可逆副作用时才询问。

## 实现业务闭环

1. 确认数据 owner、唯一事实源和公开调用入口。在现有职责内实现，不先造通用框架、抽象层或第二套流程。
2. 按依赖顺序完成值/逻辑、公开接线、消费者、错误和状态呈现。普通前置修正直接纳入本批。
3. 保持项目边界：跨模块协作走公开 port；调用方不通过文件、SQL、API 或 UI 直接写 owner 事实。
4. 涉及 UI 时先核对现有组件、props、状态归属和空/忙/失败交互，再实现；不照旧模板凭空建立另一套状态。
5. 涉及外部工具、插件或适配器时从当前公开 registry/组合层查入口。业务由领域 owner 执行，provider 差异留在 adapter/profile。
6. 发现写集外的无关问题只报告，不顺手重构。发现冻结行为冲突、需要新权限或同一文件已有其他写入者时，暂停受影响部分并给出具体差异和最小解决方案。
7. 不使用删除断言、吞错、隐藏失败、放宽权限或降低数据完整性来换取“通过”。

## 验证

- 先跑任务卡列出的现有受影响入口，再根据新增风险和失败扩大范围。
- 文档检查内容、链接、状态和 diff；局部逻辑跑直接入口；公共 port/权限/并发/存储使用真实调用链的正向闭环和相关负向输入。
- UI 只在获授权时运行浏览器场景；lint/build 成功不等于视觉或业务验收。
- 永久测试只加入真实产品链路、必要 fixture 和不可替代的关键回归。一次性输入和反例优先使用 stdin 或临时目录，完成后只清自己的文件。
- 可信结果和输入未变化时可以复用，不因每次编辑全量复跑。
- wrapper、runtime、外部服务、凭据、费用和生产操作只按项目规则和本次已有授权使用。未授权路径明确写“未运行”，不用历史许可补齐。

## 交接

- 只在公开契约、测试入口或职责确实变化时更新对应模块文档。
- 全局队列、接受状态和跨模块摘要由 Base 收口；只有任务卡明确分配时才修改状态入口或 policy。
- 需要独立验证的批次完成后停写相关文件，交 `delivery-verify`。
- 摘要包含：修改文件/职责、实际命令和退出码、通过范围、证据层级、未跑链路及剩余问题。

可以交付 `offline_verified_pending_acceptance` 的明确子范围，但不得写成本地未覆盖的浏览器、provider、生产或真实用户业务完成。

## 上下文交接

接近压缩边界或关键状态可能丢失时，列出当前 dirty/diff、活动命令或进程、已执行验证、未完成项和下一动作，交给新的 Builder 或 Base。交接后停止写被交接的同一文件；接手者复用未变化证据。
