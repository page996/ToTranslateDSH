# Test Selection, Retention, and Evidence

测试是否必要由真实调用链和风险决定，不由 `test_`、`contract`、`offline` 等文件名决定。

## 永久保留

- **真实链路测试**：通过当前实现公开使用的 port、临时真实存储、HTTP/loopback、浏览器、native adapter 或 provider 验证可观察结果。
- **必要支持**：这些入口实际使用的 fixture、运行环境检查、产品架构 gate，以及暂时没有等效真实入口替代的关键权限、CAS/幂等、数据丢失或恢复回归。
- **优先扩展现有业务入口**：不要为每个 issue、Base 复核或 Worker 角色新增脚本。
- **新脚本需有独立价值**：说明所测真实入口、风险和被替换环节。只有重复断言、mock 调用计数、静态文件 hash 或一次性诊断时，不常驻。

## 临时执行

以下内容默认直接通过 stdin、脚本解释器或临时目录执行：

- 纯值探索；
- mock/fake 小测；
- 一次性新输入；
- 对拍和诊断；
- hash 复算；
- 源码审查辅助。

```sh
{{PROJECT_TEST_WRAPPER}} - <<'EOF'
# 本次所需的最小验证；不生成永久脚本或日志包
EOF
```

必须用文件时放在 wrapper 管理的临时目录，用结束清理机制只清自己的文件，不复制整个项目。命令输出留在本次聊天即可；失败保留最小输入、错误和结果说明。

不要默认保存 stdout/stderr 全集、首次失败全量副本、每测 receipt、staged 目录或固定点包；项目协议要求的产品 audit/receipt 除外。

## 清理既有测试

1. 查看 `git status` 与目标内容，确认 owner。已有 dirty/未跟踪施工脚本不能凭名字判作垃圾。
2. 用搜索检查 import、执行引用、package scripts、活跃文档或 CI 入口。真实验收脚本可能 import 契约测试的 fixture；必要时先迁移共享支持。
3. 优先移除废弃计划检查、重复源码/hash 断言、一次性探针和各角色重复回执。删除旧缺陷档案时只解除该档案的冻结检查，不解除产品契约。
4. tracked 文件删除可审查恢复；ignored 临时脚本不在 Git 历史中，只在授权覆盖且确认无活动使用时删除，不声称 Git 可恢复。
5. 删除后跑受影响入口即可；纯静态历史脚本通常只需依赖/链接检查。

## 风险到最小验证

| 改动 | 最小有效验证 |
|---|---|
| 文档、skill、提示词 | diff、引用、事实/行为检查、skill 格式校验 |
| 局部产品逻辑 | 对应现有入口；必要时用新输入临时运行 |
| 公共 port / 权限 / scope / 并发 / 存储 | 实际调用链正向、相关负向/恢复输入、独立验证 |
| UI / 跨模块闭环 | lint/build + 受影响业务入口；需证明 UI 行为时运行授权浏览器场景 |
| 共享 runtime / 治理工具 | 局部回归先行；影响面不明或出现失败再扩大 |

## 证据维度

至少区分：

- fixture / mock；
- 真实临时存储；
- 真实 public port；
- loopback HTTP；
- native adapter；
- browser；
- 外部 provider；
- 生产环境或真实 trusted interaction。

一个维度通过不等于另一个维度通过。临时数据库不是生产验收，fake provider 不证明真实 provider 能力，预注入 signer 不证明审批来源。

## 结果边界

命令摘要至少说明入口、退出码、通过范围和证据层级。缺环境、未授权或跳过项不计通过。

可以接受有真实入口、独立输入和清楚边界的离线子范围，并标记 `offline_verified_pending_acceptance`；局部通过不等于整个模块接受。P0 authority 根、真实 actor、owner、审批来源、原子性、数据完整性和 unknown/重放边界不得降低。

源输入和风险未变时复用可信结果，不反复重跑相同测试；生成输入或实现变化后，旧结果失效。
