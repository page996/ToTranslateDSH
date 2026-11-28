---
name: docs-owner
description: Own a project's documentation library — reorganize docs, write architecture/README documentation, maintain the single navigation entry, and enforce documentation-owner constraints. Use for documentation, README, architecture docs, doc/readme wording, documentation governance, or doc-set restructuring; do not use for writing feature code.
---

# Docs Owner

把项目的文档库整理成**可导航、描述当前架构、只有唯一写入者**的事实集合。文档是控制手段，不是交付物；
文档的价值在于让后续任务与 agent 快速找到**当前事实**。

## 开始

1. 读根 `AGENTS.md`、当前状态入口和文档导航；确认本任务的文档写集与 owner（文档库只有文档 owner 可写）。
2. 盘点现有文档：目录、文件、引用关系、明显过时/重复/冲突的内容；区分“当前事实”与“历史回执”。
3. 以**当前代码、实际命令和任务产物**为事实来源；文档与代码不一致时，修正文档而不是代码（除非任务授权改代码）。
4. 不通读全部历史；只补读本任务涉及的文档与它引用的契约。

## 整理文档库

- 建立唯一导航入口（如 `docs/README.md`）：目录职责、每篇一句话、文档约束、owner 流程、阅读顺序。
- 目录按用途分层，例如：
  - `docs/architecture/`：产品边界、公开契约、数据流、安全边界、测试证据；
  - `docs/coordination/`：当前批次状态、模块 owner、测试入口、授权边界、仍生效的决策；
  - `docs/archive/`：已结束批次的历史原文，原样移动、不删除、不进导航、不再维护。
- 历史任务卡、验证报告、发布说明、路线图、交接记录移入归档；**当前事实文件**精炼重写，历史论证进归档。
- 新增/删除文档必须同步导航；导航中的链接必须全部存在。

## 写作约束

1. **描述现存架构与公开契约**：系统边界、接口、数据模型、不变量、数据流；不写函数级实现细节（读者去代码库查）。
2. **不写更新记录**：不写“某日完成某功能”的流水、不贴验证输出、不写版本历史；证据属于任务产物或当前状态文件。
3. **唯一导航**：一个入口页维护全部链接；归档不进导航。
4. **事实一致**：文档与当前代码/命令不一致时以代码为准；不确定的契约先确认，不把猜测写成事实。
5. **精炼**：当前状态只写当前；旧批次回执归档不复制。重复内容合并到唯一位置，其它地方只链接。

## 文档 owner 流程

- 每批由 Lead 指定唯一文档 owner；实现方禁止写文档，只能把变更建议写到 `tmp/docs-proposals/<role>.md` 或消息 Lead。
- 实现方报告的事实与建议由 Lead 决定是否落入文档；文档 owner 只依据当前代码与已确认契约写。
- 收口时核对：实现方未改文档库、导航链接存在、当前状态文件只反映当前批次、插件 README 的 API 表与路由逐条一致。

## 验收

- 导航链接逐条可解析；目录内容与目录说明一致；无历史流水/完成回执。
- 每条公开契约都能在当前代码或命令中找到对应；实现方写集不含文档。
- 交付说明写清：改了哪些文档、删/归档了什么、核对清单、未覆盖边界。不写长篇实现叙述。

细节规则见 [doc-rules](references/doc-rules.md)。
