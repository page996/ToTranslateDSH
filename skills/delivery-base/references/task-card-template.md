# Delivery Task Card

交付给 Worker 时保留这十个部分。无关内容写“无/不涉及”；关键契约、写集和完成标准不能只写“参见设计文档”。

# {{BATCH_ID}}：{{ONE_OBSERVABLE_OUTCOME}}

本次角色：`${{delivery-build | delivery-verify | delivery-revise}}`。
只加载该角色 skill 和本卡列出的材料，不加载其它角色或无关历史。

## 1. 身份、基线与目标

- 批次 / owner / 当前角色：{{BATCH_ID_OWNER_ROLE}}
- 目标：{{USER_OBSERVABLE_OUTCOME}}
- 完成标准：{{DONE_CRITERIA}}
- 非目标：{{NON_GOALS}}
- 分支 / HEAD：{{BASELINE}}
- 已有 dirty 与归属：{{DIRTY_OWNERSHIP}}
- 独立验证上下文：{{VERIFIER_CONTEXT_OR_NONE}}

## 2. 授权与边界

- 已授权操作：{{AUTHORIZED_LOCAL_ACTIONS}}
- 网络 / provider / 浏览器 / 凭据 / 费用：{{EXTERNAL_AUTHORITY}}
- 生产写入 / 迁移 / 删除 / 恢复：{{IRREVERSIBLE_AUTHORITY}}
- 资源或费用上限：{{BUDGET}}
- 真正待决的产品选择：{{PRODUCT_DECISIONS_OR_NONE}}
- Git 操作：{{COMMIT_PUSH_POLICY}}

## 3. 必读材料与事实优先级

- 根 `AGENTS.md` 和当前角色 skill。
- 当前状态入口：{{CURRENT_QUEUE_PATH}}
- 相关 owner / 公开契约：{{OWNER_AND_CONTRACT_PATHS}}
- 目标源码与直接调用方/被调用方：{{SOURCE_PATHS}}
- 已有缺陷或失败事实：{{FAILURES_OR_NONE}}

当前源码、diff 和实际命令结果优先。只补读受影响章节，不复制全仓或通读历史审计。

## 4. 写入权

- 唯一写入者：{{WRITER}}
- 允许写集：{{WRITE_SET}}
- 禁止修改：{{FORBIDDEN_PATHS}}
- 可与本批修订一起修改：{{REVISION_WRITE_SET}}
- 并行写集：{{PARALLEL_WRITERS_OR_NONE}}

同一文件同一时刻只有一个写入者。验证角色默认不写产品、测试或 policy 文件。

## 5. 主片实现

{{IMPLEMENTATION_SCOPE}}

说明必须满足的输入输出、公开字段、错误/状态传播、兼容语义，以及哪些内部实现选择可由 Worker 自主决定。不要按每个函数拆任务。

## 6. owner、接线与关键不变量

{{OWNER_AND_WIRING}}

如相关，写明：

- 调用方 -> 公开 port -> owner -> 存储/副作用；
- revision、scope、lease、digest、approval 或其它 authority 来源；
- 原子性、幂等、CAS、取消、unknown、重试/不重放和资源释放；
- 不允许绕过 owner 的文件、SQL、API 或 UI 旁路。

不涉及就写“不涉及”，不得凭模板新增第二套事实源或公共 API。

## 7. 验证矩阵

| 需要证明的行为 | 入口 / 独立输入 | 期望结果 | 证据层级与限制 |
|---|---|---|---|
| {{正常闭环}} | {{EXISTING_REAL_ENTRY}} | {{OBSERVABLE_RESULT}} | {{EVIDENCE_LEVEL}} |
| {{本批关键拒绝或恢复边界}} | {{NEGATIVE_INPUT}} | {{ERROR_AND_SIDE_EFFECT_BOUNDARY}} | {{EVIDENCE_LEVEL}} |

按风险增删行。文档任务用内容/链接/diff 即可；公共契约、权限、并发、存储应使用真实 public port 的正向闭环和相关负向输入。直接调用纯实现只能证明离线局部行为。

## 8. 测试、文档与生成物

- 现有受影响入口：{{EXISTING_ENTRIES}}
- 需要新增的长期真实链路测试：{{LONG_LIVED_TESTS_OR_NONE}}
- 一次性验证方式：{{ONE_OFF_VERIFICATION}}
- 受影响模块文档：{{CONTRACT_DOCS_TO_UPDATE}}
- 状态入口 / 生成物：{{STATE_OR_GENERATED_OUTPUTS}}

只保留真实产品链路、必要 fixture 和不可替代的关键回归。临时探针和日志放临时目录或直接输出到聊天。

## 9. 受控命令与交付摘要

```text
{{BUILD_COMMANDS}}
{{AFFECTED_TEST_COMMANDS}}
git diff --check
```

交付摘要写明：

- 修改文件与职责；
- 实际命令和退出码；
- 独立方法（验证角色）；
- 证据层级、未运行边界和剩余风险；
- 如果还有缺陷，给 issue ID、文件/行、输入、预期/实际、影响和最小修复方向。

## 10. 停止条件与交接

{{STOP_CONDITIONS}}

普通失败在本批内进入修订，不另开微片。只有以下情况暂停受影响部分：

- 必须新增或改变公共产品决策；
- 需要未授权的外部副作用、凭据、费用或不可逆操作；
- 发现相同文件的冲突写入；
- 缺少无法在批内解决的前置。

完成后停写相关文件并交独立验证。未经明确授权不 commit、push、清理或覆盖他人 dirty。
