/**
 * Standalone paper workbench window (UX-REBUILD-01 / B1).
 *
 * This page is served by the plugin host under /paper-translator/assets/ and is
 * opened by the Harness console in a system-browser window. It owns no state:
 * documents/jobs/reader data come from the plugin HTTP API, and window geometry
 * / reader toggles are persisted through /api/viewer-state (the Host is the only
 * cross-browser-engine store).
 *
 * Security: same-origin cookie / loopback authentication only, no token in the
 * URL, no HTML from untrusted sources (all text is written with textContent).
 */
(function () {
  'use strict';

  var API = '/paper-translator/api';
  var ASSETS = '/paper-translator/assets/';
  var params = new URLSearchParams(window.location.search);
  // PT-07 §C3: the URL doc/job is only a fallback for old hosts that have no
  // active-view API; when the API is available the host active view is the only
  // authority (`state.docId` / `state.jobId` are mutable from that point on).
  var urlDocParam = String(params.get('doc') || '').trim();
  var urlJobParam = String(params.get('job') || '').trim();
  var notesParam = params.get('notes') === '1';
  var graphParam = params.get('graph') === '1';
  var evidenceParam = params.get('evidence') === '1';
  var skillsParam = params.get('skills') === '1';
  var langParam = String(params.get('lang') || '').toLowerCase();
  var UI_LANG = langParam.indexOf('en') === 0 ? 'en' : 'zh-CN';

  // WORKBENCH-UX-03 shared UI state. The host stays the single source of truth:
  // these localStorage keys are preferences / invalidation hints only.
  var TRANSLATE_OPTS_KEY = 'pt.translateOpts';        // {targetLang,maxTerms} shared with the console
  var SIDEBAR_COLLAPSED_KEY = 'pt.wbSidebarCollapsed'; // '1' when the sidebar is collapsed
  // PT-17 §4.2: shared with reader.html; '1' = hover auto-alignment on.
  var AUTO_ALIGN_STORAGE_KEY = 'pt.readerAutoAlign';
  var SYNC_CHANNEL_NAME = 'paper-translator';          // cross-window invalidation channel
  var SYNC_KINDS = ['library', 'jobs', 'settings', 'skills', 'translate-prefs', 'view'];
  // PT-07 §C3: poll the host active view while this window is visible. It is a
  // single timeout chain (never stacked on top of the existing data poll); the
  // in-flight flag also collapses focus/visibility/broadcast triggers.
  var ACTIVE_VIEW_POLL_MS = 2000;
  // Sentinel value of the notes composer skill dropdown: switch to the Skills
  // tab and start a new-skill editor instead of selecting a skill.
  var NEW_SKILL_OPTION = '__pt_new_skill__';

  var DICT = {
    'zh-CN': {
      title: '论文工作台',
      loading: '正在加载论文…',
      missing: '未找到文档',
      missingText: 'URL 缺少可用的 doc 或 job 参数，或该文档已从素材库移除。',
      viewEmptyTitle: '论文视窗为空',
      viewEmptyText: '在 Harness 插件的论文视窗中打开论文后，这里会自动同步。',
      retry: '重试',
      compare: '对照',
      autoAlign: '自动对齐',
      autoAlignHint: '双击句子对齐两栏；开启后悬停句子也会自动对齐',
      refresh: '刷新',
      translate: '翻译这篇',
      translating: '翻译中…',
      translated: '已翻译',
      untranslated: '未翻译',
      failed: '翻译失败',
      running: '翻译中',
      source: '源文',
      notes: '随笔',
      collapse: '收起',
      sidebarHide: '收起侧栏',
      sidebarShow: '展开侧栏',
      translationDuplicate: '该论文已在翻译中',
      readerNotReady: '对照视窗尚未就绪，正在显示源文件。',
      translationDone: '翻译完成，视窗已更新。',
      translationStarted: '已开始翻译，完成后视窗会自动更新。',
      translationFailed: '翻译失败',
      authFailed: '认证失效：请从 Harness 插件重新打开工作台窗口。',
      forbidden: '同源校验拒绝：请从 Harness 插件打开。',
      fetchFailed: '无法连接本地服务：',
      readerTimeout: '对照视窗加载超时，可点刷新重试；源文件仍可查看。',
      noDocument: '该历史任务不在最近加载列表中，无法在此窗口打开。',
      windowReady: '就绪',
      zoomSrc: '源',
      zoomTgt: '译',
      files: '文件',
      file: '文件',
      backToPaper: '返回论文',
      filesUp: '上一级',
      filesRefresh: '刷新',
      upload: '上传',
      newFolder: '新建文件夹',
      emptyFiles: '这个文件夹是空的。',
      outputsTitle: '完整成稿',
      noWorkspace: '该文档还没有工作文件夹；打开素材库文档后会自动创建。',
      deleteEntry: '删除',
      openEntry: '打开',
      downloadEntry: '下载',
      confirmDeleteFile: '确定删除该文件？',
      confirmDeleteDir: '确定递归删除该文件夹及其全部内容？',
      deleted: '已删除',
      uploaded: '已上传',
      folderCreated: '文件夹已创建',
      fileOpenHint: '该文件类型不在窗口内渲染，已触发下载。',
      fileDeleted: '已删除',
      /* PT-11 §6: bookkeeping file gateway + approval dialog (zh). */
      bookkeepingBadge: '内部数据',
      bookkeepingHint: '修改需批准',
      approvalTitle: '需要批准',
      approvalOpLabel: '操作',
      approvalPathLabel: '目标路径',
      approvalImpactLabel: '影响',
      approvalOpWrite: '写入',
      approvalOpDelete: '删除',
      approvalOpMkdir: '新建目录',
      approvalOpUnknown: '未知操作',
      approvalApprove: '批准',
      approvalCancel: '取消',
      approvalImpactDeleteFile: '将删除该文件（{files} 个，共 {bytes}）',
      approvalImpactDeleteDir: '将递归删除该目录：{files} 个文件，共 {bytes}',
      approvalImpactDeleteDirShallow: '将删除该目录（顶层 {files} 个条目）',
      approvalImpactDeleteMissing: '目标不存在，删除不会产生变更',
      approvalImpactDeleteOther: '将删除该路径',
      approvalImpactWriteOverwrite: '将覆盖已有文件，写入 {bytes}',
      approvalImpactWriteNew: '将新建文件，写入 {bytes}',
      approvalImpactWriteDir: '同名目录已存在，写入会被拒绝',
      approvalImpactMkdirNew: '将新建目录',
      approvalImpactMkdirExists: '目录已存在，创建不会产生变更',
      approvalImpactTruncated: '影响统计已截断',
      approvalImpactDegraded: '影响未知',
      approvalApproved: '已批准，正在重放操作…',
      approvalDenied: '已取消，未做任何修改',
      approvalExpired: '批准已过期，请重试',
      approvalMintFailed: '无法申请批准：',
      approvalDecideFailed: '批准请求失败：',
      approvalDenyFailed: '取消批准失败：',
      jobOnlyNoFiles: '历史任务没有文档工作文件夹。',
      compareV2: '对照 v2',
      legacyReader: '旧版对照（回退）',
      compareLoading: '正在准备对照视图…',
      compareUnavailable: '对照视图暂不可用，已回退旧版阅读器。',
      compareUntranslated: '未翻译',
      compareSourceOnly: '仅原文',
      compareTranslationOnly: '仅译文',
      compareFormulaFailed: '公式渲染失败',
      compareFormulaBadge: '[公式]',
      compareSplitterTitle: '拖动调整宽度',
      compareSplitterReset: '恢复默认宽度',
      compareFlowNote: '1:N / N:M 近似对齐',
      compareLegendHot: '黄底',
      compareLegendHotText: '同句对',
      compareLegendFlow: '≈',
      compareLegendFlowText: '近似对齐（1:N / N:M，低置信）',
      translatingProgress: '翻译中…阶段：{phase} · 进度 {progress}%',
      translatingProgressShort: '翻译中…{phase} · {progress}%',
      translatingBlocks: '已翻译块 {blocks}',
      phaseQueued: '排队中',
      phaseExtract: '提取',
      phaseGlossary: '术语',
      phaseTranslate: '翻译',
      phaseInline: '行内公式',
      phaseEquation: '公式重建',
      phaseRender: '渲染',
      phaseQa: '质量检查',
      phaseDone: '完成',
      phaseFailed: '失败',
      qualityWarn: '质量提示',
      qualityBlocked: '质量未通过',
      sidebarResizeTitle: '拖动调整侧栏宽度',
      sidebarResizeReset: '双击恢复默认宽度',
      notesNeedDoc: '随笔需要一个素材库文档工作文件夹。',
      notesSessionError: '会话准备失败',
      notesNewTitle: '随笔',
      notesChildTitle: '选中节点',
      notesCount: '随笔根',
      notesEmpty: '还没有随笔；点「随笔」或右键论文创建。',
      /* PT-12 §2: graph-pane copy (selection hint + deleted-tombstone guard). */
      notesSelectNode: '选择一个随笔节点',
      notesNodeDeleted: '该节点已删除，可在图中恢复。',
      notesGraphFailed: '图谱加载失败：{msg}',
      notesUseSelection: '填入输入框',
      notesClearSelection: '清除选中',
      notesToolResult: '工具结果',
      notesTurnEnd: '回合结束',
      notesReady: '就绪',
      notesActive: '生成中',
      notesGenerating: '正在生成回复…',
      notesTools: '工具',
      notesFailed: '生成失败',
      notesMenuWrite: '写随笔',
      notesMenuQuickMark: '快速标记',
      notesQuickMarkTitle: '快速标记',
      notesMenuAsk: '问 AI',
      notesMenuAddToCurrent: '加入当前随笔',
      notesMenuStartWithSelection: '用选中开始随笔',
      graphTab: '图',
      graphRefresh: '刷新图',
      graphExport: '导出',
      graphEmpty: '还没有图数据；创建随笔后自动生成节点与边。',
      graphNodes: '节点',
      graphEdges: '边',
      graphWorkScene: 'workScene',
      graphSnapshots: '快照',
      graphWarnings: '图数据警告',
      graphEdgeDelta: '边传递数据',
      graphObjective: '目标',
      graphLastAssistant: '上轮结论',
      graphArtifacts: '产物',
      graphSelectNode: '选择一个节点查看 workScene / 边 / 快照。',
      graphNeedDoc: '图视图需要一个素材库文档。',
      graphUnavailable: '图可视化模块未加载（graph-view.js），请刷新页面。',
      evidenceTab: '证据',
      evidenceRefresh: '刷新证据',
      evidenceAdd: '从选中添加',
      evidenceExport: '导出',
      evidenceEmpty: '还没有证据；从选中文字或文件中添加。',
      evidenceSearch: '搜索 id / 标题 / 标签 / 来源',
      evidenceSelect: '选择证据查看原文 / 来源 / 引用。',
      evidenceSource: '来源',
      evidenceTags: '标签',
      evidenceBody: '内容',
      evidenceLinks: '引用/关联',
      evidenceAdded: '证据已添加',
      evidenceNeedSelection: '先选中文本再添加证据',
      evidenceNeedDoc: '证据视图需要一个素材库文档。',
      evidenceHash: 'sha256',
      evidenceBytes: '字节',
      notesModeLabel: '模式',
      notesModeChat: '对话',
      notesModeCode: '代码',
      notesModeHint: '代码模式注入 workflow 技能；base 技能两种模式都注入',
      notesSkillLabel: '技能',
      notesSkillAuto: '全部已启用（自动）',
      notesSkillHint: '代码模式：只注入选中的 workflow 技能（外加全部 base 技能），全文注入无上限',
      notesSkillUnavailable: '技能列表不可用；代码模式将自动注入全部已启用技能',
      notesSkillFallback: '所选技能已不可用，已回退为自动注入',
      notesSkillNewOption: '＋ 新建技能…',
      skillChipPrefix: '技能注入',
      skillChipNone: '无技能',
      skillChipExpand: '展开注入全文',
      skillChipCollapse: '收起注入全文',
      skillsTab: '技能',
      skillsNew: '新建技能',
      skillsRefresh: '刷新',
      skillsRestore: '恢复内置',
      skillsEmpty: '技能库为空；点「新建技能」或「恢复内置」。',
      skillsUnavailable: '技能 API 不可用（Host 可能尚未重载）。',
      skillsLoadFailed: '技能加载失败',
      skillsSelectHint: '选择一个技能进行编辑，或点「新建技能」。',
      skillsTitleLabel: '标题',
      skillsDescriptionLabel: '描述',
      skillsScopeLabel: '类型',
      skillsContentLabel: '技能正文',
      skillsEnabledLabel: '启用',
      skillsSave: '保存',
      skillsSaving: '保存中…',
      skillsSaved: '技能已保存',
      skillsDeleted: '技能已删除',
      skillsDelete: '删除',
      skillsConfirmDelete: '确定删除该技能？此操作不可恢复。',
      skillsRestored: '已恢复内置技能',
      skillsRestoreNone: '没有缺失的内置技能',
      skillsBuiltin: '内置',
      skillsIdLabel: 'id',
      skillsRequiredTitle: '请填写标题（1–120 字符）',
      skillsRequiredContent: '请填写技能正文（1–200000 字符）',
      skillsPreview: '注入预览',
      skillsPreviewModeChat: '对话模式',
      skillsPreviewModeCode: '代码模式',
      skillsPreviewRun: '预览注入',
      skillsPreviewEmpty: '该模式没有可注入技能。',
      skillsPreviewFailed: '预览失败',
      skillsPreviewInjected: '已注入',
      skillsPreviewChars: '字符',
      skillsPreviewUnlimited: '无上限',
      skillsCount: '技能',
      notesBusy: '该随笔正在生成回复，请等它完成或先点「停止」；选中内容未丢失。',
      notesMenuHint: '右键菜单：写随笔 / 快速标记 / 问 AI / 加入当前随笔 / 用选中开始随笔',
      /* PT-15 §4.4-§4.6: graph panel, attachments, reference chips, preview. */
      graphConsoleUnavailable: '图谱模块加载失败（graph-console.js 未加载），已降级为简化图谱。',
      graphToggle: '图谱',
      graphNewNode: '新建节点',
      graphNewEdge: '连接节点',
      graphCollapse: '收起',
      graphPopOut: '拉出',
      graphPopOutTitle: '在新窗口打开图谱',
      graphPopOutBlocked: '弹窗被浏览器拦截，请允许弹窗后重试。',
      graphWidthResizeTitle: '拖动调整图谱宽度',
      graphWidthResizeReset: '双击恢复默认宽度',
      graphCaptureHint: '从原文框选：在左侧对照视图中选中一段内容，Esc 取消',
      notesCaptureCancel: '取消',
      notesAttach: '附件',
      notesAttachAddTitle: '添加附件（可多选，也可拖拽文件到输入框）',
      notesAttachTooMany: '附件最多 {n} 个，已忽略多余的 {extra} 个。',
      notesAttachUploading: '正在上传 {n} 个附件…',
      notesAttachUploaded: '附件已就绪',
      notesAttachFailed: '附件「{name}」上传失败：{msg}',
      notesAttachUnavailable: '附件接口尚未就绪（Host 未启用），本轮不注入附件。',
      notesAttachRemove: '移除附件',
      notesAttachDeleted: '附件已移除',
      notesAttachList: '本轮附件',
      /* PT-19 §5.3: persistent per-note file memory (distinct from the per-turn
       * attachments above; child notes inherit memory entries automatically). */
      notesMemoryTitle: '文件记忆',
      notesMemoryCount: '{n} / {max}',
      notesMemoryUpload: '上传',
      notesMemoryUploadTitle: '上传文件到当前随笔的文件记忆（可多选；拖拽文件到输入框仍是本轮附件）',
      notesMemoryRefreshTitle: '刷新文件记忆',
      notesMemoryEmpty: '上传到当前随笔节点的文件记忆；子节点创建时自动继承。',
      notesMemoryNeedNote: '选择一个随笔节点后管理文件记忆。',
      notesMemoryUnavailable: '文件记忆接口尚未就绪（Host 未启用），不影响本轮发送。',
      notesMemoryLoading: '正在加载文件记忆…',
      notesMemoryLoadFailed: '加载文件记忆失败：{msg}',
      notesMemoryUploading: '正在上传 {n} 个文件到记忆…',
      notesMemoryUploaded: '已加入文件记忆',
      notesMemoryUploadFailed: '文件「{name}」上传到记忆失败：{msg}',
      notesMemoryEmptyFile: '文件「{name}」为空，未加入记忆。',
      notesMemoryLimit: '文件记忆最多 {max} 个文件。',
      notesMemoryDeleting: '正在移除文件记忆…',
      notesMemoryDeleted: '已从文件记忆移除',
      notesMemoryDelete: '从文件记忆移除',
      notesMemoryDeleteFailed: '移除「{name}」失败：{msg}',
      notesMemoryGraphRefreshFailed: '文件记忆已更新，但图谱刷新失败：{msg}',
      notesMemoryPreviewTruncated: '预览为文件开头的文本片段（完整内容可由随笔助手用文件工具读取）。',
      notesMemoryBinaryHint: '二进制文件不支持窗口内预览；可在随笔对话中让助手用文件工具按路径读取，或复制路径。',
      noteRefEvidence: '证据',
      noteRefBlock: '原文块',
      noteRefFile: '文件',
      noteRefNote: '随笔',
      noteRefBlockMissing: '原文中没有找到该块（{id}），已复制块 id。',
      noteRefNoArticle: '该文档还没有可跳转的对照视图，请先完成翻译。',
      notesClearSelectionTitle: '关闭选中',
      noteFilesOpen: '点击预览',
      noteFilesCopyFallback: '该路径不在文档工作区内，已复制路径。',
      notePreviewTitle: '文件预览',
      notePreviewOpenTab: '新标签打开',
      notePreviewDownload: '下载',
      notePreviewCopyPath: '复制路径',
      notePreviewClose: '关闭',
      notePreviewLoading: '正在读取…',
      notePreviewFailed: '预览失败',
      notePreviewBinary: '该类型不支持窗口内预览，可下载后查看。',
      noteUserFiles: '本轮附件',
      /* PT-08 §4.1-§4.3: DSH-style conversation stream + todo dock + status line. */
      noteStatusThinking: '正在思考…',
      noteStatusCalling: '正在调用 {name}…',
      noteStatusFinalizing: '正在整理结果…',
      noteStatusStreaming: '正在生成…',
      noteStatusElapsed: '用时 {d}',
      noteStatusInterrupted: '本轮在完成前中断',
      noteStatusDone: '已完成 · 用时 {d}',
      noteStatusDoneTools: '已完成 · 用时 {d} · {n} 次工具调用',
      noteStatusStopped: '已停止',
      noteStatusFailed: '处理失败',
      noteStatusTimeout: '生成超时',
      noteStatusMaxTokens: '输出达到上限，回答可能被截断',
      noteErrorPrefix: '生成失败：',
      noteThink: '思考',
      noteThinkRunning: '正在思考…',
      noteThinkExpand: '展开思考过程',
      noteThinkCollapse: '收起思考过程',
      noteThinkChars: '{n} 字',
      noteThinkLines: '{n} 行',
      noteProcessTitle: '工作步骤',
      noteProcessThinking: '正在思考',
      noteProcessRead: '正在读取文件',
      noteProcessWrite: '正在写入文件',
      noteProcessEdit: '正在编辑文件',
      noteProcessCommands: '正在运行命令',
      noteProcessSearch: '正在搜索文件内容',
      noteProcessWeb: '正在获取网页',
      noteProcessPlan: '正在更新计划',
      noteProcessDeliver: '正在交付文件',
      noteProcessGraph: '正在更新图',
      noteProcessEvidence: '正在整理证据',
      noteProcessTools: '正在调用工具',
      noteProcessDoneRead: '已读取文件',
      noteProcessDoneWrite: '已写入文件',
      noteProcessDoneEdit: '已编辑文件',
      noteProcessDoneCommands: '执行了命令',
      noteProcessDoneSearch: '搜索了文件内容',
      noteProcessDoneWeb: '获取了网页',
      noteProcessDonePlan: '更新了计划',
      noteProcessDoneDeliver: '交付了文件',
      noteProcessDoneGraph: '更新了图',
      noteProcessDoneEvidence: '整理了证据',
      noteProcessDoneTools: '调用了工具',
      noteProcessDone: '已完成',
      noteProcessSteps: '{n} 步',
      noteToolInput: '输入',
      noteToolOutput: '输出',
      noteToolExpand: '展开全文',
      noteToolCollapse: '收起全文',
      noteToolRunning: '运行中',
      noteToolDone: '已完成',
      noteToolFailed: '失败',
      noteToolStopped: '已停止',
      noteToolNoOutput: '无输出',
      noteToolGeneric: '工具调用',
      notePresentPreparing: '准备交付',
      notePresentDelivered: '已交付 {n} 个文件',
      noteTodoTitle: '任务',
      noteTodoDoneCount: '{n} 已完成',
      noteTodoActiveCount: '{n} 进行中',
      noteTodoPendingCount: '{n} 待处理',
      noteTodoStatusCompleted: '已完成',
      noteTodoStatusInProgress: '进行中',
      noteTodoStatusPending: '待处理',
      noteTodoExpand: '展开任务清单',
      noteTodoCollapse: '收起任务清单',
      noteTodoEmpty: '本轮无任务规划',
      noteTodoActivePrefix: '当前任务：{text}',
      noteSkillChipEmpty: '已注入技能：无技能',
      noteSkillChip: '已注入技能：{n} 个 · {chars} 字符 · {mode}',
      noteFilesTitle: '本轮文件',
      noteFilesMore: '全部 {n} 个文件',
      noteFilesLess: '收起',
      noteFilesCopied: '已复制路径',
      noteFilesHint: '点击复制路径',
      noteArtifactsTitle: '本轮产物 · {n} 个',
      notesSkillPickerLabel: '技能',
      notesSkillChipSummary: '技能注入',
      skillsPreviewSelection: '注入预览技能选择',
      skillsPreviewPickerLabel: '预览技能',
      /* PT-10 §6: task briefing + collapsed process event list. */
      noteBriefTitle: '任务简报',
      noteBriefCurrent: '当前：{text}',
      noteBriefNext: '下一步：{text}',
      noteBriefIdea: '思路：{text}',
      noteBriefEvents: '过程 {n}',
      noteBriefExpanded: '收起过程事件',
      noteBriefCollapsed: '展开过程事件',
      noteBriefRunning: '进行中',
      noteBriefDone: '已完成',
      noteBriefStopped: '已停止',
      noteBriefFailed: '执行失败',
      noteBriefInterrupted: '已中断',
      noteBriefTimeout: '生成超时',
      noteBriefMaxTokens: '输出达到上限',
      noteBriefThinking: '正在思考',
      noteBriefCalling: '正在调用 {name}',
      noteBriefCallingWith: '正在调用 {name}：{summary}',
      noteBriefGenerating: '正在生成回复',
      noteBriefWaiting: '等待模型返回',
      noteBriefPlanDone: '计划已完成',
      noteBriefPlanEvent: '计划更新 · {done}/{total} 完成',
      noteBriefStepCount: '{n} 步',
      noteBriefElapsed: '用时 {d}',
      noteBriefToolFail: '失败 · {text}',
    },
    en: {
      title: 'Paper workbench',
      loading: 'Loading paper…',
      missing: 'Document not found',
      missingText: 'The URL has no usable doc/job parameter, or the document was removed from the library.',
      viewEmptyTitle: 'The paper view is empty',
      viewEmptyText: 'Open a paper in the Harness plugin paper view; this window syncs automatically.',
      retry: 'Retry',
      compare: 'Compare',
      autoAlign: 'Auto-align',
      autoAlignHint: 'Double-click a sentence to align both panes; when on, hovering also aligns automatically',
      refresh: 'Refresh',
      translate: 'Translate',
      translating: 'Translating…',
      translated: 'Translated',
      untranslated: 'Untranslated',
      failed: 'Failed',
      running: 'Running',
      source: 'Source',
      notes: 'Notes',
      collapse: 'Collapse',
      sidebarHide: 'Hide sidebar',
      sidebarShow: 'Show sidebar',
      translationDuplicate: 'This paper is already being translated',
      readerNotReady: 'The bilingual reader is not ready yet; showing the source PDF.',
      translationDone: 'Translation finished; the viewer was updated.',
      translationStarted: 'Translation started; the viewer updates when it finishes.',
      translationFailed: 'Translation failed',
      authFailed: 'Authentication failed: reopen the workbench from the Harness plugin.',
      forbidden: 'Cross-origin request refused: open it from the Harness plugin.',
      fetchFailed: 'Cannot reach the local service: ',
      readerTimeout: 'The reader took too long to load; use Refresh. The source PDF is still available.',
      noDocument: 'That historical job is not in the recently loaded list.',
      windowReady: 'Ready',
      zoomSrc: 'Src',
      zoomTgt: 'Tgt',
      files: 'Files',
      file: 'File',
      backToPaper: 'Back to paper',
      filesUp: 'Up',
      filesRefresh: 'Refresh',
      upload: 'Upload',
      newFolder: 'New folder',
      emptyFiles: 'This folder is empty.',
      outputsTitle: 'Complete outputs',
      noWorkspace: 'This document has no workspace folder yet; opening a library document creates it.',
      deleteEntry: 'Delete',
      openEntry: 'Open',
      downloadEntry: 'Download',
      confirmDeleteFile: 'Delete this file?',
      confirmDeleteDir: 'Recursively delete this folder and everything inside?',
      deleted: 'Deleted',
      uploaded: 'Uploaded',
      folderCreated: 'Folder created',
      fileOpenHint: 'This file type is not rendered inside the window; a download was triggered.',
      fileDeleted: 'Deleted',
      /* PT-11 §6: bookkeeping file gateway + approval dialog (en). */
      bookkeepingBadge: 'Internal data',
      bookkeepingHint: 'Edits require approval',
      approvalTitle: 'Approval required',
      approvalOpLabel: 'Operation',
      approvalPathLabel: 'Target path',
      approvalImpactLabel: 'Impact',
      approvalOpWrite: 'Write',
      approvalOpDelete: 'Delete',
      approvalOpMkdir: 'Create folder',
      approvalOpUnknown: 'Unknown operation',
      approvalApprove: 'Approve',
      approvalCancel: 'Cancel',
      approvalImpactDeleteFile: 'Will delete this file ({files} file(s), {bytes} total)',
      approvalImpactDeleteDir: 'Will recursively delete this folder: {files} file(s), {bytes} total',
      approvalImpactDeleteDirShallow: 'Will delete this folder ({files} top-level entries)',
      approvalImpactDeleteMissing: 'The target does not exist; deleting it changes nothing',
      approvalImpactDeleteOther: 'Will delete this path',
      approvalImpactWriteOverwrite: 'Will overwrite the existing file, writing {bytes}',
      approvalImpactWriteNew: 'Will create a new file, writing {bytes}',
      approvalImpactWriteDir: 'A folder with the same name exists; the write will be refused',
      approvalImpactMkdirNew: 'Will create a new folder',
      approvalImpactMkdirExists: 'The folder already exists; creating it changes nothing',
      approvalImpactTruncated: 'Impact statistics were truncated',
      approvalImpactDegraded: 'Impact unknown',
      approvalApproved: 'Approved; replaying the operation…',
      approvalDenied: 'Cancelled; nothing was changed',
      approvalExpired: 'The approval expired; please retry',
      approvalMintFailed: 'Could not request approval: ',
      approvalDecideFailed: 'Approval request failed: ',
      approvalDenyFailed: 'Could not cancel the approval: ',
      jobOnlyNoFiles: 'Historical jobs have no document workspace folder.',
      compareV2: 'Compare v2',
      legacyReader: 'Legacy reader (fallback)',
      compareLoading: 'Preparing the comparison view…',
      compareUnavailable: 'The comparison view is unavailable; using the legacy reader.',
      compareUntranslated: 'Untranslated',
      compareSourceOnly: 'Source only',
      compareTranslationOnly: 'Translation only',
      compareFormulaFailed: 'Formula could not be rendered',
      compareFormulaBadge: '[formula]',
      compareSplitterTitle: 'Drag to resize',
      compareSplitterReset: 'Restore default width',
      compareFlowNote: '1:N / N:M approximate alignment',
      compareLegendHot: 'Yellow',
      compareLegendHotText: 'same sentence pair',
      compareLegendFlow: '≈',
      compareLegendFlowText: 'approximate alignment (1:N / N:M, low confidence)',
      translatingProgress: 'Translating… phase: {phase} · progress {progress}%',
      translatingProgressShort: 'Translating… {phase} · {progress}%',
      translatingBlocks: 'translated blocks {blocks}',
      phaseQueued: 'queued',
      phaseExtract: 'extract',
      phaseGlossary: 'glossary',
      phaseTranslate: 'translate',
      phaseInline: 'inline math',
      phaseEquation: 'equations',
      phaseRender: 'render',
      phaseQa: 'quality check',
      phaseDone: 'done',
      phaseFailed: 'failed',
      qualityWarn: 'Quality warning',
      qualityBlocked: 'Quality check failed',
      sidebarResizeTitle: 'Drag to resize the sidebar',
      sidebarResizeReset: 'Double-click to restore the default width',
      notesNeedDoc: 'Notes need a library document workspace.',
      notesSessionError: 'Session setup failed',
      notesNewTitle: 'Note',
      notesChildTitle: 'Selection note',
      notesCount: 'Note roots',
      notesEmpty: 'No notes yet; use the Notes button or right-click the paper.',
      /* PT-12 §2: graph-pane copy (selection hint + deleted-tombstone guard). */
      notesSelectNode: 'Select a note node',
      notesNodeDeleted: 'This note is deleted; restore it in the graph.',
      notesGraphFailed: 'Graph failed to load: {msg}',
      notesUseSelection: 'Insert into input',
      notesClearSelection: 'Clear selection',
      notesToolResult: 'Tool result',
      notesTurnEnd: 'Turn ended',
      notesReady: 'Ready',
      notesActive: 'Generating',
      notesGenerating: 'Generating reply…',
      notesTools: 'Tools',
      notesFailed: 'Generation failed',
      notesMenuWrite: 'Write note',
      notesMenuQuickMark: 'Quick mark',
      notesQuickMarkTitle: 'Quick mark',
      notesMenuAsk: 'Ask AI',
      notesMenuAddToCurrent: 'Add to current note',
      notesMenuStartWithSelection: 'Start note with selection',
      graphTab: 'Graph',
      graphRefresh: 'Refresh graph',
      graphExport: 'Export',
      graphEmpty: 'No graph data yet; creating notes adds nodes and edges.',
      graphNodes: 'Nodes',
      graphEdges: 'Edges',
      graphWorkScene: 'workScene',
      graphSnapshots: 'Snapshots',
      graphWarnings: 'Graph warnings',
      graphEdgeDelta: 'Edge delta',
      graphObjective: 'Objective',
      graphLastAssistant: 'Last result',
      graphArtifacts: 'Artifacts',
      graphSelectNode: 'Select a node to inspect workScene / edges / snapshots.',
      graphNeedDoc: 'The graph view needs a library document.',
      graphUnavailable: 'The graph visualization module (graph-view.js) failed to load; refresh the page.',
      evidenceTab: 'Evidence',
      evidenceRefresh: 'Refresh evidence',
      evidenceAdd: 'Add from selection',
      evidenceExport: 'Export',
      evidenceEmpty: 'No evidence yet; add selected text or files.',
      evidenceSearch: 'Search id / title / tags / source',
      evidenceSelect: 'Select evidence to inspect payload / source / refs.',
      evidenceSource: 'Source',
      evidenceTags: 'Tags',
      evidenceBody: 'Payload',
      evidenceLinks: 'Refs / links',
      evidenceAdded: 'Evidence added',
      evidenceNeedSelection: 'Select text before adding evidence',
      evidenceNeedDoc: 'The evidence view needs a library document.',
      evidenceHash: 'sha256',
      evidenceBytes: 'bytes',
      notesModeLabel: 'Mode',
      notesModeChat: 'Chat',
      notesModeCode: 'Code',
      notesModeHint: 'Code mode injects workflow skills; base skills are always injected',
      notesSkillLabel: 'Skill',
      notesSkillAuto: 'All enabled (auto)',
      notesSkillHint: 'Code mode: only the selected workflow skill is injected (plus all base skills); the full text is injected with no cap',
      notesSkillUnavailable: 'Skill list unavailable; code mode injects all enabled skills automatically',
      notesSkillFallback: 'The selected skill is no longer available; reverted to auto injection',
      notesSkillNewOption: '＋ New skill…',
      skillChipPrefix: 'Skill injection',
      skillChipNone: 'no skills',
      skillChipExpand: 'Show injected full text',
      skillChipCollapse: 'Hide injected full text',
      skillsTab: 'Skills',
      skillsNew: 'New skill',
      skillsRefresh: 'Refresh',
      skillsRestore: 'Restore built-ins',
      skillsEmpty: 'The skill library is empty; use “New skill” or “Restore built-ins”.',
      skillsUnavailable: 'The skills API is unavailable (the host may not have been reloaded yet).',
      skillsLoadFailed: 'Failed to load skills',
      skillsSelectHint: 'Select a skill to edit it, or create a new one.',
      skillsTitleLabel: 'Title',
      skillsDescriptionLabel: 'Description',
      skillsScopeLabel: 'Scope',
      skillsContentLabel: 'Skill content',
      skillsEnabledLabel: 'Enabled',
      skillsSave: 'Save',
      skillsSaving: 'Saving…',
      skillsSaved: 'Skill saved',
      skillsDeleted: 'Skill deleted',
      skillsDelete: 'Delete',
      skillsConfirmDelete: 'Delete this skill? This cannot be undone.',
      skillsRestored: 'Built-in skills restored',
      skillsRestoreNone: 'No missing built-in skills',
      skillsBuiltin: 'builtin',
      skillsIdLabel: 'id',
      skillsRequiredTitle: 'A title is required (1–120 characters)',
      skillsRequiredContent: 'Skill content is required (1–200000 characters)',
      skillsPreview: 'Injection preview',
      skillsPreviewModeChat: 'Chat mode',
      skillsPreviewModeCode: 'Code mode',
      skillsPreviewRun: 'Preview injection',
      skillsPreviewEmpty: 'No skills would be injected in this mode.',
      skillsPreviewFailed: 'Preview failed',
      skillsPreviewInjected: 'Injected',
      skillsPreviewChars: 'chars',
      skillsPreviewUnlimited: 'no limit',
      skillsCount: 'skills',
      notesBusy: 'This note is already generating a reply. Wait for it or press Stop; your selection is kept.',
      notesMenuHint: 'Right-click: write note / quick mark / ask AI / add to current note / start note with selection',
      /* PT-15 §4.4-§4.6: graph panel, attachments, reference chips, preview. */
      graphConsoleUnavailable: 'The graph module (graph-console.js) failed to load; showing the simplified graph.',
      graphToggle: 'Graph',
      graphNewNode: 'New node',
      graphNewEdge: 'Link nodes',
      graphCollapse: 'Collapse',
      graphPopOut: 'Pop out',
      graphPopOutTitle: 'Open the graph in a new window',
      graphPopOutBlocked: 'The popup was blocked; allow popups and retry.',
      graphWidthResizeTitle: 'Drag to resize the graph panel',
      graphWidthResizeReset: 'Double-click to reset the width',
      graphCaptureHint: 'Quote from the paper: select text in the compare view, Esc to cancel',
      notesCaptureCancel: 'Cancel',
      notesAttach: 'Attach',
      notesAttachAddTitle: 'Add attachments (multi-select; files can also be dropped on the composer)',
      notesAttachTooMany: 'At most {n} attachments; {extra} ignored.',
      notesAttachUploading: 'Uploading {n} attachment(s)…',
      notesAttachUploaded: 'Attachments ready',
      notesAttachFailed: 'Attachment "{name}" failed to upload: {msg}',
      notesAttachUnavailable: 'The attachment API is not available on this host yet; no attachments will be injected this turn.',
      notesAttachRemove: 'Remove attachment',
      notesAttachDeleted: 'Attachment removed',
      notesAttachList: 'Attachments this turn',
      /* PT-19 §5.3: persistent per-note file memory. */
      notesMemoryTitle: 'File memory',
      notesMemoryCount: '{n} / {max}',
      notesMemoryUpload: 'Upload',
      notesMemoryUploadTitle: 'Upload files into this note’s file memory (multi-select; dropping files on the composer still adds this-turn attachments)',
      notesMemoryRefreshTitle: 'Refresh file memory',
      notesMemoryEmpty: 'Files uploaded here persist as file memory of the current note; child notes inherit them automatically.',
      notesMemoryNeedNote: 'Select a note to manage its file memory.',
      notesMemoryUnavailable: 'The file-memory API is unavailable on this host; sending still works.',
      notesMemoryLoading: 'Loading file memory…',
      notesMemoryLoadFailed: 'Failed to load file memory: {msg}',
      notesMemoryUploading: 'Uploading {n} file(s) to memory…',
      notesMemoryUploaded: 'Added to file memory',
      notesMemoryUploadFailed: 'File "{name}" failed to upload to memory: {msg}',
      notesMemoryEmptyFile: 'File "{name}" is empty and was not added to memory.',
      notesMemoryLimit: 'File memory holds at most {max} files.',
      notesMemoryDeleting: 'Removing from file memory…',
      notesMemoryDeleted: 'Removed from file memory',
      notesMemoryDelete: 'Remove from file memory',
      notesMemoryDeleteFailed: 'Failed to remove "{name}": {msg}',
      notesMemoryGraphRefreshFailed: 'File memory updated, but refreshing the graph failed: {msg}',
      notesMemoryPreviewTruncated: 'Preview shows the beginning of the text file (the note assistant can read the full file with file tools).',
      notesMemoryBinaryHint: 'Binary files cannot be previewed here; ask the note assistant to read it with file tools, or copy the path.',
      noteRefEvidence: 'Evidence',
      noteRefBlock: 'Source block',
      noteRefFile: 'File',
      noteRefNote: 'Note',
      noteRefBlockMissing: 'That block id was not found in the article ({id}); the id was copied.',
      noteRefNoArticle: 'This document has no readable compare view yet; finish the translation first.',
      notesClearSelectionTitle: 'Close selection',
      noteFilesOpen: 'Click to preview',
      noteFilesCopyFallback: 'That path is outside the document workspace; the path was copied.',
      notePreviewTitle: 'File preview',
      notePreviewOpenTab: 'Open in new tab',
      notePreviewDownload: 'Download',
      notePreviewCopyPath: 'Copy path',
      notePreviewClose: 'Close',
      notePreviewLoading: 'Loading…',
      notePreviewFailed: 'Preview failed',
      notePreviewBinary: 'This type cannot be previewed in the window; download it instead.',
      noteUserFiles: 'Attachments this turn',
      /* PT-08 §4.1-§4.3: DSH-style conversation stream + todo dock + status line. */
      noteStatusThinking: 'Thinking…',
      noteStatusCalling: 'Calling {name}…',
      noteStatusFinalizing: 'Finalizing…',
      noteStatusStreaming: 'Generating…',
      noteStatusElapsed: 'elapsed {d}',
      noteStatusInterrupted: 'Interrupted before this turn finished',
      noteStatusDone: 'Done · {d}',
      noteStatusDoneTools: 'Done · {d} · {n} tool calls',
      noteStatusStopped: 'Stopped',
      noteStatusFailed: 'Failed',
      noteStatusTimeout: 'Timed out',
      noteStatusMaxTokens: 'Output limit reached; the answer may be truncated',
      noteErrorPrefix: 'Generation failed: ',
      noteThink: 'Think',
      noteThinkRunning: 'Thinking…',
      noteThinkExpand: 'Show reasoning',
      noteThinkCollapse: 'Hide reasoning',
      noteThinkChars: '{n} chars',
      noteThinkLines: '{n} lines',
      noteProcessTitle: 'Work steps',
      noteProcessThinking: 'Thinking',
      noteProcessRead: 'Reading files',
      noteProcessWrite: 'Writing files',
      noteProcessEdit: 'Editing files',
      noteProcessCommands: 'Running commands',
      noteProcessSearch: 'Searching file contents',
      noteProcessWeb: 'Fetching web pages',
      noteProcessPlan: 'Updating the plan',
      noteProcessDeliver: 'Delivering files',
      noteProcessGraph: 'Updating the graph',
      noteProcessEvidence: 'Organizing evidence',
      noteProcessTools: 'Calling tools',
      noteProcessDoneRead: 'read files',
      noteProcessDoneWrite: 'wrote files',
      noteProcessDoneEdit: 'edited files',
      noteProcessDoneCommands: 'ran commands',
      noteProcessDoneSearch: 'searched file contents',
      noteProcessDoneWeb: 'fetched web pages',
      noteProcessDonePlan: 'updated the plan',
      noteProcessDoneDeliver: 'delivered files',
      noteProcessDoneGraph: 'updated the graph',
      noteProcessDoneEvidence: 'organized evidence',
      noteProcessDoneTools: 'called tools',
      noteProcessDone: 'Done',
      noteProcessSteps: '{n} steps',
      noteToolInput: 'Input',
      noteToolOutput: 'Output',
      noteToolExpand: 'Show all',
      noteToolCollapse: 'Collapse',
      noteToolRunning: 'Running',
      noteToolDone: 'Done',
      noteToolFailed: 'Failed',
      noteToolStopped: 'Stopped',
      noteToolNoOutput: 'No output',
      noteToolGeneric: 'Tool call',
      notePresentPreparing: 'Preparing delivery',
      notePresentDelivered: 'Delivered {n} file(s)',
      noteTodoTitle: 'Tasks',
      noteTodoDoneCount: '{n} done',
      noteTodoActiveCount: '{n} in progress',
      noteTodoPendingCount: '{n} pending',
      noteTodoStatusCompleted: 'completed',
      noteTodoStatusInProgress: 'in progress',
      noteTodoStatusPending: 'pending',
      noteTodoExpand: 'Expand task list',
      noteTodoCollapse: 'Collapse task list',
      noteTodoEmpty: 'No task plan this turn',
      noteTodoActivePrefix: 'Current task: {text}',
      noteSkillChipEmpty: 'Skills injected: none',
      noteSkillChip: 'Skills injected: {n} · {chars} chars · {mode}',
      noteFilesTitle: 'Files this turn',
      noteFilesMore: 'All {n} files',
      noteFilesLess: 'Collapse',
      noteFilesCopied: 'Path copied',
      noteFilesHint: 'Click to copy path',
      noteArtifactsTitle: 'Artifacts · {n}',
      notesSkillPickerLabel: 'Skills',
      notesSkillChipSummary: 'Skill injection',
      skillsPreviewSelection: 'Preview skill selection',
      skillsPreviewPickerLabel: 'Preview skills',
      /* PT-10 §6: task briefing + collapsed process event list. */
      noteBriefTitle: 'Task briefing',
      noteBriefCurrent: 'Now: {text}',
      noteBriefNext: 'Next: {text}',
      noteBriefIdea: 'Approach: {text}',
      noteBriefEvents: 'Steps {n}',
      noteBriefExpanded: 'Hide steps',
      noteBriefCollapsed: 'Show steps',
      noteBriefRunning: 'Running',
      noteBriefDone: 'Done',
      noteBriefStopped: 'Stopped',
      noteBriefFailed: 'Failed',
      noteBriefInterrupted: 'Interrupted',
      noteBriefTimeout: 'Timed out',
      noteBriefMaxTokens: 'Output limit reached',
      noteBriefThinking: 'Thinking',
      noteBriefCalling: 'Calling {name}',
      noteBriefCallingWith: 'Calling {name}: {summary}',
      noteBriefGenerating: 'Writing reply',
      noteBriefWaiting: 'Waiting for the model',
      noteBriefPlanDone: 'Plan complete',
      noteBriefPlanEvent: 'Plan update · {done}/{total} done',
      noteBriefStepCount: '{n} steps',
      noteBriefElapsed: '{d} elapsed',
      noteBriefToolFail: 'Failed · {text}',
    },
  }[UI_LANG];

  function t(key) { return (DICT && DICT[key]) || key; }

  /* Placeholder-aware translation: DICT values may contain {phase}/{progress}. */
  function tVar(key, vars) {
    var value = t(key);
    if (!vars) return String(value);
    return String(value).replace(/\{(\w+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
    });
  }

  var PHASE_LABEL_KEYS = {
    queued: 'phaseQueued',
    extract: 'phaseExtract',
    glossary: 'phaseGlossary',
    translate: 'phaseTranslate',
    translated: 'phaseTranslate',
    inline: 'phaseInline',
    equation: 'phaseEquation',
    render: 'phaseRender',
    qa: 'phaseQa',
    done: 'phaseDone',
    failed: 'phaseFailed',
  };

  function phaseLabel(phase) {
    var key = PHASE_LABEL_KEYS[String(phase || '').trim()];
    return key ? t(key) : (phase ? String(phase) : t('running'));
  }

  var els = {
    name: document.getElementById('wb-name'),
    sub: document.getElementById('wb-sub'),
    badge: document.getElementById('wb-badge'),
    // The toolbar toggle and the compare container used to share the id
    // `wb-compare`; getElementById then resolved both to the button and the
    // compare-v2 view was mounted into the toolbar. The container keeps the
    // historical id `#wb-compare`; the toggle is `#wb-compare-toggle`.
    compare: document.getElementById('wb-compare-toggle'),
    autoAlign: document.getElementById('wb-auto-align'),
    zoomSrc: document.getElementById('wb-zoom-src'),
    zoomSrcVal: document.getElementById('wb-zoom-src-val'),
    zoomTgt: document.getElementById('wb-zoom-tgt'),
    zoomTgtVal: document.getElementById('wb-zoom-tgt-val'),
    refresh: document.getElementById('wb-refresh'),
    translate: document.getElementById('wb-translate'),
    file: document.getElementById('wb-file'),
    notes: document.getElementById('wb-notes'),
    sidebarToggle: document.getElementById('wb-sidebar-toggle'),
    back: document.getElementById('wb-back'),
    paneTitle: document.getElementById('wb-pane-title'),
    filesUp: document.getElementById('wb-files-up'),
    filesRefresh: document.getElementById('wb-files-refresh'),
    filesPath: document.getElementById('wb-files-path'),
    filesUpload: document.getElementById('wb-files-upload'),
    filesNewdir: document.getElementById('wb-files-newdir'),
    filesList: document.getElementById('wb-files-list'),
    outputList: document.getElementById('wb-output-list'),
    tabFiles: document.getElementById('wb-tab-files'),
    tabNotes: document.getElementById('wb-tab-notes'),
    tabGraph: document.getElementById('wb-tab-graph'),
    filesPanel: document.getElementById('wb-files-panel'),
    notesPanel: document.getElementById('wb-notes-panel'),
    graphPanel: document.getElementById('wb-graph-panel'),
    graphRefresh: document.getElementById('wb-graph-refresh'),
    graphExport: document.getElementById('wb-graph-export'),
    graphSummary: document.getElementById('wb-graph-summary'),
    graphView: document.getElementById('wb-graph-view'),
    tabEvidence: document.getElementById('wb-tab-evidence'),
    evidencePanel: document.getElementById('wb-evidence-panel'),
    evidenceRefresh: document.getElementById('wb-evidence-refresh'),
    evidenceAdd: document.getElementById('wb-evidence-add'),
    evidenceExport: document.getElementById('wb-evidence-export'),
    evidenceSummary: document.getElementById('wb-evidence-summary'),
    evidenceSearch: document.getElementById('wb-evidence-search'),
    evidenceList: document.getElementById('wb-evidence-list'),
    evidenceDetail: document.getElementById('wb-evidence-detail'),
    tabSkills: document.getElementById('wb-tab-skills'),
    skillsPanel: document.getElementById('wb-skills-panel'),
    skillsNew: document.getElementById('wb-skills-new'),
    skillsRefresh: document.getElementById('wb-skills-refresh'),
    skillsRestore: document.getElementById('wb-skills-restore'),
    skillsStatus: document.getElementById('wb-skills-status'),
    skillsList: document.getElementById('wb-skills-list'),
    skillsEditorEmpty: document.getElementById('wb-skills-editor-empty'),
    skillsForm: document.getElementById('wb-skills-form'),
    skillsTitle: document.getElementById('wb-skills-title'),
    skillsDesc: document.getElementById('wb-skills-desc'),
    skillsScope: document.getElementById('wb-skills-scope'),
    skillsEnabled: document.getElementById('wb-skills-enabled'),
    skillsId: document.getElementById('wb-skills-id'),
    skillsContent: document.getElementById('wb-skills-content'),
    skillsSave: document.getElementById('wb-skills-save'),
    skillsDelete: document.getElementById('wb-skills-delete'),
    skillsFormStatus: document.getElementById('wb-skills-form-status'),
    skillsPreviewMode: document.getElementById('wb-skills-preview-mode'),
    skillsPreviewRun: document.getElementById('wb-skills-preview-run'),
    skillsPreviewBytes: document.getElementById('wb-skills-preview-bytes'),
    skillsPreviewText: document.getElementById('wb-skills-preview-text'),
    skillsPreviewEmpty: document.getElementById('wb-skills-preview-empty'),
    skillsPreviewMeta: document.getElementById('wb-skills-preview-meta'),
    skillsPreviewWarn: document.getElementById('wb-skills-preview-warn'),
    skillsPreviewPicker: document.getElementById('wb-skills-preview-picker'),
    notesNew: document.getElementById('wb-notes-new'),
    notesRefresh: document.getElementById('wb-notes-refresh'),
    notesStatus: document.getElementById('wb-notes-status'),
    /* PT-15 §4.4: chat + graph panel side by side (graph console). */
    notesSplit: document.getElementById('wb-notes-split'),
    notesGraphPane: document.getElementById('wb-notes-graph-pane'),
    notesGraphResizer: document.getElementById('wb-notes-graph-resizer'),
    notesGraphToggle: document.getElementById('wb-notes-graph-toggle'),
    notesGraphNew: document.getElementById('wb-notes-graph-new'),
    notesGraphEdge: document.getElementById('wb-notes-graph-edge'),
    notesGraphCollapse: document.getElementById('wb-notes-graph-collapse'),
    notesGraphPopout: document.getElementById('wb-notes-graph-popout'),
    /* PT-12 §2: compact live graph replaces the old roots/children list. */
    notesGraph: document.getElementById('wb-notes-graph'),
    notesGraphExpand: document.getElementById('wb-notes-graph-expand'),
    notesGraphRefresh: document.getElementById('wb-notes-graph-refresh'),
    notesGraphStatus: document.getElementById('wb-notes-graph-status'),
    /* PT-15 §4.6: multi-file attachments (composer). */
    notesComposer: document.getElementById('wb-notes-composer'),
    notesAttach: document.getElementById('wb-notes-attach'),
    notesAttachInput: document.getElementById('wb-notes-attach-input'),
    notesAttachRow: document.getElementById('wb-notes-attach-row'),
    notesAttachChips: document.getElementById('wb-notes-attach-chips'),
    notesAttachStatus: document.getElementById('wb-notes-attach-status'),
    /* PT-19 §5.3: per-note persistent file memory (composer-adjacent block). */
    notesMemory: document.getElementById('wb-notes-memory'),
    notesMemoryTitle: document.getElementById('wb-notes-memory-title'),
    notesMemoryCount: document.getElementById('wb-notes-memory-count'),
    notesMemoryUpload: document.getElementById('wb-notes-memory-upload'),
    notesMemoryInput: document.getElementById('wb-notes-memory-input'),
    notesMemoryRefresh: document.getElementById('wb-notes-memory-refresh'),
    notesMemoryList: document.getElementById('wb-notes-memory-list'),
    notesMemoryEmpty: document.getElementById('wb-notes-memory-empty'),
    notesMemoryStatus: document.getElementById('wb-notes-memory-status'),
    /* PT-15 §4.6 / §4.4: preview overlay + quote-capture banner. */
    notePreview: document.getElementById('wb-note-preview'),
    captureBanner: document.getElementById('wb-capture-banner'),
    captureText: document.getElementById('wb-capture-text'),
    captureCancel: document.getElementById('wb-capture-cancel'),
    notesNodeTitle: document.getElementById('wb-notes-node-title'),
    notesChatLog: document.getElementById('wb-notes-chat-log'),
    notesSelection: document.getElementById('wb-notes-selection'),
    notesInput: document.getElementById('wb-notes-input'),
    notesSend: document.getElementById('wb-notes-send'),
    notesStop: document.getElementById('wb-notes-stop'),
    notesHarness: document.getElementById('wb-notes-harness'),
    noteModeChat: document.getElementById('wb-note-mode-chat'),
    noteModeCode: document.getElementById('wb-note-mode-code'),
    noteModeHint: document.getElementById('wb-note-mode-hint'),
    noteSkillRow: document.getElementById('wb-note-skill-row'),
    noteSkillPickerHost: document.getElementById('wb-note-skill-picker'),
    notesRunStatus: document.getElementById('wb-notes-run-status'),
    notesTodoDock: document.getElementById('wb-notes-todo-dock'),
    notesTodoHead: document.getElementById('wb-notes-todo-head'),
    notesTodoCounts: document.getElementById('wb-notes-todo-counts'),
    notesTodoList: document.getElementById('wb-notes-todo-list'),
    notice: document.getElementById('wb-notice'),
    main: document.getElementById('wb-main'),
    frame: document.getElementById('wb-frame'),
    compareRoot: document.getElementById('wb-compare'),
    empty: document.getElementById('wb-empty'),
    emptyTitle: document.getElementById('wb-empty-title'),
    emptyText: document.getElementById('wb-empty-text'),
    emptyAction: document.getElementById('wb-empty-action'),
    progress: document.getElementById('wb-progress'),
    progressText: document.getElementById('wb-progress-text'),
    progressBar: document.getElementById('wb-progress-bar'),
    splitter: document.getElementById('wb-splitter'),
    notesPane: document.getElementById('wb-notes-pane'),
    statusText: document.getElementById('wb-status-text'),
    statusRight: document.getElementById('wb-status-right'),
    toast: document.getElementById('wb-toast'),
  };

  var state = {
    // PT-07 §C3: mutable view target. `viewerKey` mirrors docId/jobId and is
    // what the persisted viewer-state (window geometry/zoom) is keyed by.
    viewerKey: '',
    docId: '',
    jobId: '',
    // Host process-scoped active view (GET /api/active-view). When the endpoint
    // exists it is the ONLY authority for which paper this window shows.
    activeViewApi: false,
    activeViewLoaded: false,
    activeViewRev: -1,
    activeViewChecking: false,
    activeViewTimer: 0,
    // True when the host active view is empty: render the honest empty state
    // instead of the "document not found" retry error.
    viewEmpty: false,
    // An explicit URL `compare=0|1` wins over the persisted viewer state; the
    // persisted preference only applies when the URL does not name one. This is
    // what makes the console's "open in bilingual reader" reliably work.
    compareExplicit: params.has('compare'),
    compare: params.get('compare') === '0' ? false : true,
    // PT-17 §4.2: hover auto-alignment preference (shared localStorage key).
    autoAlign: readAutoAlign(),
    doc: null,
    job: null,
    filesDocId: '',
    compareModel: null,
    compareJobId: '',
    compareFallback: false,
    compareLoading: false,
    compareError: '',
    filePath: '',
    sidebarPanel: 'files',
    notes: {
      roots: [],
      /* PT-12 §2: compact sidebar graph instance + the data it is fed.
       * graphMeta maps noteId -> {archived?, deleted?, sessionId?, title?} from
       * GET /notes?includeDeleted=1; graphLiveStatus mirrors the last live badge
       * pushed to the module so a remount can restore it. */
      graphView: null,
      graphDocId: '',
      graphMeta: {},
      graphLiveStatus: null,
      graphLiveTimer: 0,
      graphTurnTimer: 0,
      /* PT-15 §4.4: the notes graph panel mounts window.PTGraphConsole (compact);
       * the historical PTGraphView compact mount stays the degraded fallback. */
      graphConsole: null,
      /* Panel layout: null = auto (persisted toggle or narrow-window default). */
      graphCollapsed: null,
      graphCollapsedEffective: false,
      graphNarrow: false,
      graphWidth: 360,
      graphRoomTimer: 0,
      /* PT-15 §4.7: debounce for the post-turn `naming` frame refresh while the
       * live turn is still finishing. */
      namingTimer: 0,
      /* Last session approval flag, so a naming event can rebuild the node title
       * line without refetching the note detail. */
      sessionApproval: 'never',
      /* PT-15 §4.4: "capture a quote" mode resolver ({resolve}) while waiting
       * for the next pt-compare-selection detail. */
      capture: null,
      /* PT-15 §4.6: composer attachments; host note detail is the source of
       * truth, entries with a `file` are pending local uploads. */
      attachments: [],
      attachBusy: false,
      /* PT-19 §5.3: durable file memory of the active note. The Host is the
       * source of truth (note detail `fileMemory` or GET /notes/:id/file-memory);
       * entries with status uploading/error are local UI state only. */
      fileMemory: [],
      fileMemoryLoaded: false,
      fileMemoryBusy: false,
      fileMemoryApiMissing: false,
      fileMemoryNoteId: '',
      fileMemoryRequestToken: 0,
      fileMemoryStatusText: '',
      fileMemoryStatusKind: '',
      activeId: '',
      activeRootId: '',
      detail: null,
      harnessUrl: '',
      streaming: false,
      abort: null,
      selection: null,
      loaded: false,
      // SKILL-DOCK-01: per-note chat/code mode (persisted per note id).
      mode: 'chat',
      // PT-08 §C3 issue 5: multi-select workflow skills. null = auto (inject all
      // enabled workflow skills); array (possibly empty) = explicit subset.
      skillSelection: null,
      skillOptions: [],
      skillOptionsLoaded: false,
      skillLoading: false,
      skillPicker: null,
      // PT-10 §4.5: current live turn (briefing, merged events, replies, files).
      live: null,
      // PT-08 §4.3: latest todo-write snapshot + dock collapse state.
      todo: [],
      todoLoaded: false,
      todoCollapsed: false,
      // PT-10 §4.1: live-briefing elapsed timer (1s tick while a turn runs).
      statusTimer: 0,
      // PT-08 §4.2: textarea autosize bookkeeping.
      inputMaxHeight: 0,
    },
    graph: null,
    graphView: null,
    graphViewDocId: '',
    evidence: null,
    skills: {
      loaded: false,
      loading: false,
      error: '',
      meta: null,
      items: [],
      selectedId: '',
      detail: null,
      creating: false,
      saving: false,
      // True when the new-skill editor was entered from the notes composer
      // dropdown: after a successful save the created workflow skill is selected.
      fromComposer: false,
      preview: { mode: 'chat', text: '', chars: 0, bytes: 0, error: '', loaded: false, skills: [] },
      // PT-08 §C3 issue 5: dock multi-select for POST /api/skills/preview
      // ({mode, skills}); null = auto/legacy body {mode}.
      previewSelection: null,
      previewPicker: null,
    },
    fileView: null,   // { src, label } when browsing a workspace file
    zoomSrc: 100,
    zoomTgt: 100,
    sidebarWidth: 420,
    sidebarVisible: true,
    // WORKBENCH-UX-03: health.defaults from the host ({targetLang,maxTerms,...})
    // is the shared fallback for translation options; null until loaded.
    healthDefaults: null,
    frameKind: '',      // reader | source
    frameSrc: '',
    v: 0,
    readerReady: false,
    readerTimer: 0,
    lastSig: '',
    pollTimer: 0,
    saveTimer: 0,
    savePayload: {},
    authFailed: false,
    translating: false,
    destroyed: false,
    // Epoch ms until which clearNotice() keeps a held notice (duplicate-job 409).
    noticeHoldUntil: 0,
  };

  document.documentElement.lang = UI_LANG;
  document.title = t('title');

  /* ------------------------------------------- host active view (PT-07 §C3) */
  /*
   * The console owns the process-scoped host active view; this window is a
   * read-only follower. `state.docId`/`state.jobId` are mutable so a host view
   * change can switch the whole window (document, files, notes, graph,
   * evidence, compare model) without a reload.
   */

  function computeViewerKey() {
    if (state.docId) return 'doc:' + state.docId;
    if (state.jobId) return 'job:' + state.jobId;
    return '';
  }

  function flushPendingViewerSave() {
    if (!state.savePayload || !Object.keys(state.savePayload).length) return;
    clearTimeout(state.saveTimer);
    flushViewerSave(false);
  }

  /* Replace the view target and keep `viewerKey` in sync. Returns true when the
     target actually changed; docId stays the primary key (same as the host). */
  function setViewTarget(docIdValue, jobIdValue) {
    var nextDoc = String(docIdValue || '').trim();
    var nextJob = nextDoc ? '' : String(jobIdValue || '').trim();
    var changed = nextDoc !== state.docId || nextJob !== state.jobId;
    if (!changed) {
      state.viewerKey = computeViewerKey();
      return false;
    }
    // A queued viewer-state write belongs to the OLD key; flush it before the
    // key changes so geometry/zoom never leaks between documents.
    flushPendingViewerSave();
    state.docId = nextDoc;
    state.jobId = nextJob;
    state.viewerKey = computeViewerKey();
    return true;
  }

  /* Drop every per-document cache; the next loadData()/renderAll() rebuilds it. */
  function resetViewCaches() {
    state.doc = null;
    state.job = null;
    state.compareModel = null;
    state.compareJobId = '';
    state.compareFallback = false;
    state.compareLoading = false;
    state.compareError = '';
    state.fileView = null;
    state.filePath = '';
    state.filesDocId = '';
    state.graph = null;
    state.evidence = null;
    state.frameKind = '';
    state.frameSrc = '';
    state.lastSig = '';
    state.readerReady = false;
    clearTimeout(state.readerTimer);
    if (els.frame) { els.frame.hidden = true; els.frame.removeAttribute('src'); }
    if (els.filesList) els.filesList.textContent = '';
    if (els.outputList) els.outputList.textContent = '';
    destroyGraphView();
    // PT-12 §2: the compact notes graph and the derived metadata/live badge all
    // belong to the old document; drop them so the next loadNotes() remounts.
    destroyNotesGraph();
    state.notes.graphMeta = {};
    teardownCompare();
  }

  function resetNotesUi() {
    if (state.notes.abort) {
      try { state.notes.abort.abort(); } catch (_) { /* ignore */ }
      state.notes.abort = null;
    }
    state.notes.streaming = false;
    setNoteStreaming(false);
    state.notes.roots = [];
    state.notes.activeId = '';
    state.notes.activeRootId = '';
    state.notes.detail = null;
    state.notes.harnessUrl = '';
    state.notes.selection = null;
    state.notes.loaded = false;
    state.notes.mode = 'chat';
    state.notes.skillSelection = null;
    state.notes.skillOptions = [];
    state.notes.skillOptionsLoaded = false;
    state.notes.live = null;
    clearLiveBriefHost();
    clearNoteTodoDock();
    // PT-15: attachments, quote capture and the preview overlay belong to the
    // previous document as well.
    state.notes.attachments = [];
    renderNoteAttachments();
    // PT-19 §5.3: file memory belongs to the previous document/note as well.
    resetNotesFileMemory();
    if (state.notes.capture) finishCaptureSelection(null);
    closeNotePreview();
    if (state.notes.skillPicker) { state.notes.skillPicker.setSelected(null); }
    if (els.notesChatLog) els.notesChatLog.textContent = '';
    if (els.notesNodeTitle) setText(els.notesNodeTitle, t('notesSelectNode'));
    if (els.notesSelection) { els.notesSelection.hidden = true; els.notesSelection.textContent = ''; }
    resetNotesInput();
    // PT-12 §2: no list to re-render; tear the compact graph down (the next
    // notes-pane load mounts a fresh one for the current document).
    destroyNotesGraph();
    state.notes.graphMeta = {};
    syncNoteModeUi();
  }

  /* History URL mirrors the active view; notes/compare/graph/evidence params are
     preserved, only the paper identity changes. */
  function updateUrlForActiveView() {
    try {
      var next = new URL(window.location.href);
      next.searchParams.delete('doc');
      next.searchParams.delete('job');
      if (state.docId) next.searchParams.set('doc', state.docId);
      if (state.jobId) next.searchParams.set('job', state.jobId);
      window.history.replaceState(null, '', next.pathname + next.search + next.hash);
    } catch (_) { /* history is a convenience only */ }
  }

  function buildViewSignature() {
    return [
      state.doc ? state.doc.status : '',
      state.doc && docTranslation(state.doc) ? docTranslation(state.doc).jobId : '',
      state.job ? state.job.status : '',
    ].join('|');
  }

  /* GET the host active view; marks the API as authoritative on success. */
  async function fetchActiveView() {
    var data = await apiFetch(API + '/active-view');
    state.activeViewApi = true;
    state.activeViewLoaded = true;
    if (data && Number.isFinite(Number(data.rev))) state.activeViewRev = Number(data.rev);
    return data || {};
  }

  /* 404/405 means the host predates PT-07: fall back to the URL doc/job logic. */
  function activeViewApiMissing(error) {
    return Boolean(error && (error.status === 404 || error.status === 405));
  }

  function applyActiveViewPayload(payload) {
    var view = payload && payload.view && typeof payload.view === 'object' ? payload.view : null;
    var nextDoc = view && view.docId ? String(view.docId) : '';
    var nextJob = view && view.jobId ? String(view.jobId) : '';
    return setViewTarget(nextDoc, nextJob);
  }

  function markViewEmpty() {
    state.viewEmpty = true;
    // The data poll has nothing to load while the view is empty (loadData()
    // returns immediately); stop the old chain and let the active-view poll run.
    clearTimeout(state.pollTimer);
    clearNotice();
    renderAll();
  }

  /*
   * Idempotent active-view check. Used by the 2000ms visible-window poll, by the
   * BroadcastChannel 'view' hint and by focus/visibility. A changed view resets
   * every per-document cache and reloads viewer-state + data; an unchanged view
   * is a single cheap GET. This window never writes the active view.
   */
  async function checkActiveView(force) {
    if (state.destroyed || state.authFailed) return false;
    if (state.activeViewChecking) return false;
    if (!force && document.hidden) return false;
    state.activeViewChecking = true;
    try {
      var payload;
      try {
        payload = await fetchActiveView();
      } catch (error) {
        if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
        else if (activeViewApiMissing(error)) state.activeViewApi = false;
        return false;
      }
      var changed = applyActiveViewPayload(payload);
      if (!changed) return false;
      state.viewEmpty = false;
      resetViewCaches();
      resetNotesUi();
      updateUrlForActiveView();
      clearNotice();
      if (!state.viewerKey) {
        markViewEmpty();
        if (state.sidebarPanel === 'notes') void loadNotes();
        else if (state.sidebarPanel === 'graph') void loadGraph();
        else if (state.sidebarPanel === 'evidence') void loadEvidence();
        return true;
      }
      setText(els.statusText, t('loading'));
      await loadViewerState();
      applySidebarWidth();
      await loadData(true);
      renderAll();
      state.lastSig = state.lastSig || buildViewSignature();
      schedulePoll();
      if (state.sidebarPanel === 'notes') void loadNotes();
      else if (state.sidebarPanel === 'graph') void loadGraph();
      else if (state.sidebarPanel === 'evidence') void loadEvidence();
      return true;
    } finally {
      state.activeViewChecking = false;
    }
  }

  /*
   * Single timeout chain (2s) while the window is visible. It does not stack on
   * the data poll: each tick awaits the previous check and the in-flight flag
   * collapses focus/visibility/broadcast triggers into one GET.
   */
  function scheduleActiveViewPoll() {
    if (state.destroyed || !state.activeViewApi) return;
    clearTimeout(state.activeViewTimer);
    state.activeViewTimer = setTimeout(async function () {
      if (state.destroyed) return;
      try {
        if (!document.hidden) await checkActiveView(false);
      } finally {
        scheduleActiveViewPoll();
      }
    }, ACTIVE_VIEW_POLL_MS);
  }

  /* ------------------------------------------------------------- helpers */

  function setText(el, value) { if (el) el.textContent = String(value == null ? '' : value); }

  function showNotice(text, kind, actionLabel, onAction) {
    if (!els.notice) return;
    // A new explicit notice releases any previous hold (e.g. the duplicate-job
    // 409 notice held across the periodic refresh below).
    state.noticeHoldUntil = 0;
    els.notice.textContent = '';
    var span = document.createElement('span');
    span.textContent = String(text || '');
    els.notice.appendChild(span);
    if (actionLabel && typeof onAction === 'function') {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = actionLabel;
      button.addEventListener('click', onAction);
      els.notice.appendChild(button);
    }
    els.notice.className = kind === 'error' ? 'error' : '';
    els.notice.hidden = false;
  }

  /* Show a notice that survives the next successful loadData() refresh (which
     normally clears the bar). Used for event-style explanations such as the
     duplicate-job 409: the user needs to read it after the data refresh. */
  function showNoticeHold(text, kind, holdMs) {
    showNotice(text, kind);
    state.noticeHoldUntil = Date.now() + (Number(holdMs) || 8000);
  }

  function clearNotice() {
    // A held notice (duplicate job) must not be wiped by the 1.5s poll refresh
    // that immediately follows it; it clears itself after the hold expires.
    if (state.noticeHoldUntil) {
      if (Date.now() < state.noticeHoldUntil) return;
      state.noticeHoldUntil = 0;
    }
    if (els.notice) { els.notice.hidden = true; els.notice.textContent = ''; }
  }

  var toastTimer = 0;
  function toast(message) {
    if (!els.toast) return;
    els.toast.textContent = String(message || '');
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.classList.remove('show'); }, 2400);
  }

  // A few older call sites use `showToast(...)`; keep them working without a
  // second toast implementation (previously they threw ReferenceError).
  function showToast(message) { toast(message); }

  // WORKBENCH-UX-03 cross-window invalidation. Messages only mean "this data
  // changed elsewhere"; every surface re-reads the host instead of trusting the
  // payload. BroadcastChannel does not echo back to the sending context.
  var syncChannel = null;
  try {
    if (typeof window.BroadcastChannel === 'function') {
      syncChannel = new window.BroadcastChannel(SYNC_CHANNEL_NAME);
    }
  } catch (_) { syncChannel = null; }

  function postSync(kind) {
    if (!syncChannel || SYNC_KINDS.indexOf(String(kind || '')) === -1) return;
    try {
      syncChannel.postMessage({ kind: String(kind), at: Date.now(), from: 'workbench' });
    } catch (_) { /* channel closed */ }
  }

  function AuthError(status) {
    var error = new Error('HTTP ' + status);
    error.status = status;
    return error;
  }

  async function apiFetch(path, options) {
    var response;
    try {
      response = await fetch(path, Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options || {}));
    } catch (error) {
      throw new Error(t('fetchFailed') + (error && error.message ? error.message : error));
    }
    if (response.status === 401 || response.status === 403) throw AuthError(response.status);
    var text = await response.text();
    var data = null;
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { ok: false, error: text.slice(0, 300) }; }
    if (!response.ok || (data && data.ok === false)) {
      var failure = new Error((data && data.error) || ('HTTP ' + response.status));
      failure.status = response.status;
      // Keep the structured body so callers can react to contract fields such
      // as `existingJobId` on the duplicate-job 409 without re-parsing text.
      failure.data = data || null;
      if (data && data.existingJobId !== undefined && data.existingJobId !== null) {
        failure.existingJobId = String(data.existingJobId);
      }
      // PT-11 §6: surface the stable machine code/details at the top level so
      // the file gateway can detect `approval-required` without guessing.
      if (data && data.code !== undefined && data.code !== null) failure.code = String(data.code);
      if (data && data.details && typeof data.details === 'object') failure.details = data.details;
      throw failure;
    }
    return data;
  }

  function debounce(fn, ms) {
    var timer = 0;
    return function () {
      var args = arguments;
      var self = this;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  /* ------------------------------------------------------- viewer state */

  function queueViewerSave(patch, keepalive) {
    Object.assign(state.savePayload, patch || {});
    if (keepalive) { flushViewerSave(true); return; }
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(function () { flushViewerSave(false); }, 450);
  }

  var saveWarned = false;
  function flushViewerSave(keepalive) {
    if (!state.viewerKey) return;
    var payload = state.savePayload;
    if (!payload || !Object.keys(payload).length) return;
    state.savePayload = {};
    var body = JSON.stringify({ key: state.viewerKey, state: payload });
    try {
      fetch(API + '/viewer-state', {
        method: 'PUT',
        credentials: 'same-origin',
        cache: 'no-store',
        keepalive: Boolean(keepalive),
        headers: { 'Content-Type': 'application/json' },
        body: body,
      }).then(function (response) {
        if (!response.ok && !saveWarned) {
          saveWarned = true;
          if (window.console && console.warn) console.warn('[workbench] viewer-state save failed:', response.status);
        }
      }).catch(function () {
        if (!saveWarned) {
          saveWarned = true;
          if (window.console && console.warn) console.warn('[workbench] viewer-state save unavailable');
        }
      });
    } catch (_) { /* ignore */ }
  }

  async function loadViewerState() {
    if (!state.viewerKey) return;
    try {
      var data = await apiFetch(API + '/viewer-state?key=' + encodeURIComponent(state.viewerKey));
      var saved = data && data.state;
      if (!saved) return;
      // F-1: an explicit URL compare parameter must not be overwritten by the
      // persisted preference (the console sets compare=1 for its bilingual action).
      if (typeof saved.compare === 'boolean' && !state.compareExplicit) state.compare = saved.compare;
      if (Number.isFinite(Number(saved.zoomSrc))) state.zoomSrc = Number(saved.zoomSrc);
      if (Number.isFinite(Number(saved.zoomTgt))) state.zoomTgt = Number(saved.zoomTgt);
      if (Number.isFinite(Number(saved.sidebarWidth))) state.sidebarWidth = Number(saved.sidebarWidth);
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
    }
  }

  function applySidebarWidth() {
    var width = Math.max(280, Math.min(1200, Math.round(state.sidebarWidth)));
    state.sidebarWidth = width;
    document.documentElement.style.setProperty('--wb-notes-w', width + 'px');
  }

  function handleAuthFailure(error) {
    if (state.authFailed) return;
    state.authFailed = true;
    showNotice(error && error.status === 403 ? t('forbidden') : t('authFailed'), 'error', t('retry'), function () { window.location.reload(); });
    setText(els.statusText, t('authFailed'));
  }

  /* --------------------------------------------------------- data model */

  function docTranslation(doc) {
    return (doc && doc.translation) || null;
  }

  /**
   * Contract §1: a reader/compare view may only open for a job that is really
   * readable — completed AND the final translation is ready. A running job must
   * never mount a half-built compare model, even if an old host left
   * translationReady=true from the translate stage.
   */
  function jobHasReader(job) {
    if (!job) return false;
    if (job.status !== 'completed') return false;
    if (job.translationReady === false) return false;
    if (job.translationReady === true) return true;
    // Legacy completed jobs predate the explicit flag: alignmentReady is the
    // closest equivalent and only matters for completed jobs.
    return Boolean(job.alignmentReady);
  }

  function docHasReader(doc) {
    if (!doc) return false;
    var translation = docTranslation(doc);
    if (!translation || !translation.jobId) return false;
    if (doc.status !== 'translated') return false;
    if (translation.translationReady === false) return false;
    if (state.job && state.job.status && state.job.status !== 'completed') return false;
    return true;
  }

  /** True only when the currently loaded job/document is in a readable state. */
  function readerDataReady() {
    if (state.doc) return docHasReader(state.doc);
    return jobHasReader(state.job);
  }

  function translationState() {
    var source = (state.job && state.job.translation) || (state.doc && state.doc.translation) || null;
    var job = state.job || null;
    return {
      status: job ? job.status : (state.doc ? state.doc.status : ''),
      phase: (job && job.phase) || (source && source.phase) || '',
      progress: job && Number.isFinite(Number(job.progress))
        ? Number(job.progress)
        : (source && Number.isFinite(Number(source.progress)) ? Number(source.progress) : 0),
      translatedBlocks: Number(job && job.translatedBlocks) || Number(source && source.translatedBlocks) || 0,
    };
  }

  function isTranslating() {
    var info = translationState();
    if (info.status === 'running' || info.status === 'queued') return true;
    return Boolean(state.translating);
  }

  function translatingText() {
    var info = translationState();
    return tVar('translatingProgress', {
      phase: phaseLabel(info.phase),
      progress: Math.max(0, Math.min(100, Math.round(info.progress || 0))),
    });
  }

  function badgeText() {
    if (state.job && !state.doc) {
      if (state.job.status === 'completed') return { text: t('translated'), kind: 'translated' };
      if (state.job.status === 'running' || state.job.status === 'queued') return { text: t('running'), kind: 'running' };
      if (state.job.status === 'failed') return { text: t('failed'), kind: 'failed' };
      return { text: t('untranslated'), kind: '' };
    }
    if (!state.doc) return null;
    if (state.doc.status === 'translated') return { text: t('translated'), kind: 'translated' };
    if (state.doc.status === 'running') return { text: t('running'), kind: 'running' };
    if (state.doc.status === 'failed') return { text: t('failed'), kind: 'failed' };
    return { text: t('untranslated'), kind: '' };
  }

  function readerJobId() {
    if (state.doc) {
      var translation = docTranslation(state.doc);
      return translation && translation.jobId ? translation.jobId : '';
    }
    if (state.job) return state.job.id;
    return '';
  }

  function readerUrl() {    var query = new URLSearchParams();
    var jobId = readerJobId();
    if (jobId) query.set('job', jobId);
    if (state.docId) query.set('doc', state.docId);
    query.set('mode', 'notes');
    query.set('compare', state.compare ? '1' : '0');
    query.set('lang', UI_LANG);
    query.set('v', String(state.v));
    if (state.zoomSrc !== 100) query.set('zoomSrc', String(state.zoomSrc));
    if (state.zoomTgt !== 100) query.set('zoomTgt', String(state.zoomTgt));
    return ASSETS + 'reader.html?' + query.toString();
  }

  function sourceUrl() {
    if (!state.docId) return '';
    return API + '/library/documents/' + encodeURIComponent(state.docId) + '/file';
  }

  /**
   * Contract §8: the workbench mounts the shared continuous reader only for a
   * ReaderModelV2 (`GET /api/jobs/<id>/reader` -> `data.reader`, `version: 2`).
   * A v1 payload or a failed model load falls back to the reader.html iframe.
   */
  function compareModelV2() {
    return Boolean(state.compareModel && Number(state.compareModel.version) === 2);
  }

  function compareActive() {
    return Boolean(state.frameKind === 'reader' && compareModelV2() && !state.compareFallback);
  }

  async function loadCompareModel() {
    var jobId = readerJobId();
    if (!jobId || state.compareLoading) return;
    // Never fetch the compare model for a job that is not readable yet: the
    // running progress view is the honest surface at that point (contract §1).
    if (!readerDataReady() || isTranslating()) return;
    if (state.compareJobId === jobId && (state.compareModel || state.compareFallback || state.compareError)) return;
    state.compareJobId = jobId;
    state.compareModel = null;
    state.compareFallback = false;
    state.compareError = '';
    state.compareLoading = true;
    setText(els.statusText, t('compareLoading'));
    try {
      // PT-06 §8: reader.html and the workbench share one data entry point. The
      // compare-model v3 endpoint stays available for old jobs/tests but is no
      // longer used here; only ReaderModelV2 is renderable by doc-reader.js.
      var data = await apiFetch(API + '/jobs/' + encodeURIComponent(jobId) + '/reader');
      var reader = (data && data.reader) || null;
      if (reader && Number(reader.version) === 2) {
        state.compareModel = reader;
      } else {
        // A v1/missing reader payload cannot be rendered by the continuous
        // reader; show the legacy reader.html iframe instead of a blank pane.
        state.compareModel = null;
        state.compareFallback = true;
      }
    } catch (error) {
      if (error && (error.status === 404 || error.status === 409)) {
        state.compareFallback = true;
      } else {
        state.compareError = String((error && error.message) || error || '');
      }
    } finally {
      state.compareLoading = false;
    }
    syncFrame();
    syncHeader();
    syncStatus();
  }

  function mountCompare() {
    if (!compareModelV2() || !els.compareRoot || !window.PTCompare) return false;
    // Defensive guard: a running/not-ready job never mounts a partial model.
    if (!readerDataReady() || isTranslating()) return false;
    try {
      // The shared renderer observes/measures against its visible host, so reveal
      // the container before mounting. On failure it is hidden again below and the
      // caller falls back to the reader.html iframe (compareFallback).
      if (els.compareRoot) els.compareRoot.hidden = false;
      window.PTCompare.mount(els.compareRoot, state.compareModel, {
        onSelect: function () { /* the pt-compare-select listener below re-renders the status bar */ },
        lang: UI_LANG,
        mode: state.compare ? 'compare' : 'single',
        zoomSrc: state.zoomSrc,
        zoomTarget: state.zoomTgt,
        autoAlign: state.autoAlign,
        i18n: {
          formula: t('compareFormulaBadge'),
          formulaHint: t('compareFormulaFailed'),
          untranslated: t('compareUntranslated'),
          sourceOnly: t('compareSourceOnly'),
          translationOnly: t('compareTranslationOnly'),
          splitterTitle: t('compareSplitterTitle') + '（' + t('compareSplitterReset') + '）',
          splitterHint: t('compareSplitterReset'),
          flowNote: t('compareFlowNote'),
          legendHot: t('compareLegendHot'),
          legendHotText: t('compareLegendHotText'),
          legendFlow: t('compareLegendFlow'),
          legendFlowText: t('compareLegendFlowText'),
        },
      });
      window.PTCompare.setMode(state.compare ? 'compare' : 'single');
      window.PTCompare.setZoom(state.zoomSrc, state.zoomTgt);
      state.readerReady = true;
      return true;
    } catch (error) {
      if (els.compareRoot) els.compareRoot.hidden = true;
      state.compareError = String((error && error.message) || error);
      return false;
    }
  }

  function teardownCompare() {
    if (window.PTCompare) {
      try { window.PTCompare.destroy(); } catch (_) { /* ignore */ }
    }
    if (els.compareRoot) els.compareRoot.hidden = true;
  }

  function resolveView() {
    if (state.fileView && state.fileView.src) return { kind: 'file', src: state.fileView.src };
    if (state.doc) {
      if (docHasReader(state.doc)) return { kind: 'reader', src: readerUrl() };
      if (state.doc.format === 'docx') {
        return {
          kind: 'preview',
          src: API + '/library/documents/' + encodeURIComponent(state.doc.id) + '/preview',
        };
      }
      return { kind: 'source', src: sourceUrl() };
    }
    if (state.job) {
      if (jobHasReader(state.job)) return { kind: 'reader', src: readerUrl() };
      return { kind: 'source', src: '' };
    }
    return { kind: 'empty', src: '' };
  }

  /* ------------------------------------------------------------- render */

  function syncCompareUi() {
    var enabled = state.frameKind === 'reader';
    var translating = isTranslating();
    if (els.compare) {
      els.compare.setAttribute('aria-pressed', String(Boolean(state.compare)));
      // While translating the button stays clickable but only surfaces progress;
      // it never mounts a half-built compare view.
      els.compare.disabled = !enabled && !translating;
      els.compare.title = translating ? translatingText() : t('compare');
    }
    var zoomDisabled = !enabled;
    [els.zoomSrc, els.zoomTgt].forEach(function (input) { if (input) input.disabled = zoomDisabled; });
    if (els.zoomSrc) els.zoomSrc.value = String(state.zoomSrc);
    if (els.zoomTgt) els.zoomTgt.value = String(state.zoomTgt);
    setText(els.zoomSrcVal, state.zoomSrc + '%');
    setText(els.zoomTgtVal, state.zoomTgt + '%');
    // PT-17 §4.2: the auto-align toggle mirrors the persisted preference and is
    // only meaningful once the shared reader/comparison view is on screen.
    if (els.autoAlign) {
      els.autoAlign.setAttribute('aria-pressed', String(Boolean(state.autoAlign)));
      els.autoAlign.disabled = !enabled;
      els.autoAlign.title = t('autoAlignHint');
      setText(els.autoAlign, t('autoAlign'));
    }
  }

  function syncTranslateUi() {
    var running = Boolean(state.doc && state.doc.status === 'running')
      || Boolean(state.job && (state.job.status === 'running' || state.job.status === 'queued'))
      || state.translating;
    var translated = Boolean(state.doc && state.doc.status === 'translated');
    if (els.translate) {
      els.translate.disabled = !state.doc || running || translated;
      els.translate.textContent = running ? t('translating') : (translated ? t('translated') : t('translate'));
    }
  }

  function syncFrame() {
    var view = resolveView();
    var translating = isTranslating();
    var readable = readerDataReady();
    // Contract §1: a running/queued job must never auto-open the bilingual
    // reader or mount the compare view; it shows the source (or progress empty
    // state) until the job is completed AND translationReady.
    if (view.kind === 'reader' && (!readable || translating)) {
      view = state.doc ? { kind: 'source', src: sourceUrl() } : { kind: 'empty', src: '' };
    }
    var isReader = view.kind === 'reader';
    // PT-06 §8: prefer the in-window continuous reader; the reader.html iframe
    // remains the fallback for jobs whose ReaderModelV2 is unavailable (404/409,
    // a v1 payload, or a renderer mount failure).
    var active = isReader && readable && !translating && compareModelV2() && !state.compareFallback;
    var pending = isReader && !compareModelV2() && !state.compareFallback && !state.compareError;
    if (pending && !state.compareLoading) void loadCompareModel();
    var compareSrc = active ? ('compare:' + readerJobId() + ':' + (state.compare ? 'dual' : 'single')) : '';
    var same = state.frameKind === view.kind && state.frameSrc === (active ? compareSrc : view.src);
    state.frameKind = view.kind;
    if (els.back) els.back.hidden = !state.fileView;
    if (!view.src && !active) {
      els.frame.hidden = true;
      els.frame.removeAttribute('src');
      els.empty.hidden = false;
      if (translating) {
        // Running progress empty state: phase + percentage, never a half-built
        // comparison view.
        setText(els.emptyTitle, t('translating'));
        setText(els.emptyText, translatingText());
        if (els.emptyAction) {
          els.emptyAction.hidden = true;
          els.emptyAction.onclick = null;
        }
      } else if (state.viewEmpty) {
        // PT-07 §C3: the host active view is empty (an authoritative empty
        // state, not an error): never show the "missing document" retry error.
        setText(els.emptyTitle, t('viewEmptyTitle'));
        setText(els.emptyText, t('viewEmptyText'));
        if (els.emptyAction) {
          els.emptyAction.hidden = true;
          els.emptyAction.textContent = '';
          els.emptyAction.onclick = null;
        }
      } else {
        setText(els.emptyTitle, state.job && !state.doc ? t('noDocument') : t('missing'));
        setText(els.emptyText, state.job && !state.doc ? '' : t('missingText'));
        if (els.emptyAction) {
          els.emptyAction.hidden = false;
          els.emptyAction.textContent = t('retry');
          els.emptyAction.onclick = function () { window.location.reload(); };
        }
      }
      state.readerReady = false;
      teardownCompare();
      syncCompareUi();
      syncProgressUi();
      return;
    }
    els.empty.hidden = true;
    if (active) {
      els.frame.hidden = true;
      els.frame.removeAttribute('src');
      clearTimeout(state.readerTimer);
      state.frameSrc = compareSrc;
      state.readerReady = true;
      if (!same || !els.compareRoot || els.compareRoot.hidden || !window.PTCompare || !window.PTCompare.get()) {
        if (!mountCompare()) {
          // Rendering failed: fall back to the reader iframe instead of a blank pane.
          state.compareFallback = true;
          syncFrame();
          return;
        }
      }
      syncCompareUi();
      syncProgressUi();
      return;
    }
    teardownCompare();
    els.frame.hidden = false;
    if (!same) {
      state.readerReady = false;
      state.frameSrc = view.src;
      clearTimeout(state.readerTimer);
      if (view.kind === 'reader') {
        state.readerTimer = setTimeout(function () {
          if (!state.readerReady) {
            showNotice(t('readerTimeout'), '', t('refresh'), function () { bumpVersion(); });
          }
        }, 15000);
      }
      els.frame.src = view.src;
    }
    syncCompareUi();
    syncProgressUi();
  }

  /** Running progress banner over the paper pane (never a compare mount). */
  function syncProgressUi() {
    var visible = isTranslating() && state.frameKind !== 'reader';
    if (!els.progress) return;
    els.progress.hidden = !visible;
    if (!visible) return;
    var info = translationState();
    setText(els.progressText, translatingText());
    if (els.progressBar) {
      els.progressBar.style.width = Math.max(0, Math.min(100, Math.round(info.progress || 0))) + '%';
    }
  }

  function syncHeader() {
    var badge = badgeText();
    var name = state.doc ? state.doc.name : (state.job ? (state.job.sourceName || t('title')) : t('title'));
    if (state.fileView) name = state.fileView.label || name;
    setText(els.name, name);
    var subBits = [];
    var translating = isTranslating();
    var info = translationState();
    if (state.fileView) {
      subBits.push(t('file'));
      if (state.filePath) subBits.push('/' + state.filePath);
    } else if (state.doc) {
      var translation = docTranslation(state.doc);
      if (translation && translation.targetLang) subBits.push(translation.targetLang);
      if (translating) {
        subBits.push(phaseLabel(info.phase));
        subBits.push(Math.max(0, Math.min(100, Math.round(info.progress || 0))) + '%');
      }
    } else if (state.job) {
      if (state.job.targetLang) subBits.push(state.job.targetLang);
      if (translating) {
        subBits.push(phaseLabel(info.phase));
        subBits.push(Math.max(0, Math.min(100, Math.round(info.progress || 0))) + '%');
      }
    }
    if (state.frameKind === 'reader') subBits.push('Bilingual');
    else if (state.frameKind === 'file') subBits.push(t('files'));
    else if (state.doc || state.job) subBits.push(t('source'));
    if (compareActive()) subBits.push(t('compareV2'));
    else if (state.frameKind === 'reader' && state.compareFallback) subBits.push(t('legacyReader'));
    var quality = state.job && state.job.qualityGate;
    if (quality && quality.status && quality.status !== 'passed') {
      subBits.push(quality.status === 'blocked' ? t('qualityBlocked') : t('qualityWarn'));
    }
    setText(els.sub, subBits.join(' · '));
    if (badge) {
      els.badge.hidden = false;
      els.badge.textContent = badge.text;
      els.badge.className = 'badge' + (badge.kind ? ' ' + badge.kind : '');
    } else {
      els.badge.hidden = true;
    }
    syncTranslateUi();
    if (els.notes) {
      els.notes.disabled = !state.doc;
      els.notes.title = state.doc ? t('notesMenuWrite') : t('notesNeedDoc');
    }
    if (els.file) {
      els.file.disabled = !state.doc;
      els.file.title = state.doc ? t('files') : t('jobOnlyNoFiles');
    }
  }

  function syncStatus() {
    var bits = [];
    if (isTranslating()) bits.push(translatingText());
    if (state.doc) bits.push(state.doc.status || 'untranslated');
    if (state.job) bits.push(state.job.status || '');
    // The authoritative-empty state has no frame; do not leak the internal
    // "empty" frame kind into the user-facing status bar.
    if (state.frameKind && state.frameKind !== 'empty') bits.push(state.frameKind);
    if (compareActive()) bits.push(state.compare ? 'compare-v2' : 'single-v2');
    var quality = state.job && state.job.qualityGate;
    if (quality && quality.status && quality.status !== 'passed') {
      bits.push((quality.status === 'blocked' ? t('qualityBlocked') : t('qualityWarn'))
        + (Number.isFinite(Number(quality.issues)) ? ' (' + Number(quality.issues) + ')' : ''));
    }
    setText(els.statusText, bits.filter(Boolean).join(' · ') || t('windowReady'));
    setText(els.statusRight, 'v' + state.v + (state.frameKind === 'reader' ? ' · zoom ' + state.zoomSrc + '/' + state.zoomTgt : ''));
  }

  /* ---------------------------------------------------------- files pane */

  function filesBase() {
    return API + '/library/documents/' + encodeURIComponent(state.doc.id) + '/files';
  }

  function joinWorkspacePath(dir, name) {
    return dir ? dir + '/' + name : name;
  }

  function formatSize(bytes) {
    var number = Number(bytes);
    if (!Number.isFinite(number) || number < 0) return '';
    if (number < 1024) return number + ' B';
    if (number < 1024 * 1024) return (number / 1024).toFixed(1) + ' KB';
    return (number / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function iconForEntry(entry) {
    if (entry.type === 'dir') return '📁';
    if (entry.format === 'pdf') return '📕';
    if (entry.office) return '📘';
    if (entry.format === 'png' || entry.format === 'jpg' || entry.format === 'jpeg') return '🖼';
    return '📄';
  }

  /* ---------------------------------------- PT-11 §6 file gateway approvals */

  // The server (lib/workspace.js isBookkeepingPath) owns the reserved list;
  // these roots only let the UI ask for an approval *before* the doomed request.
  // Matching is case-insensitive because the server lowercases the first segment.
  var BOOKKEEPING_DIRS = { notes: true, graph: true, evidence: true };
  var APPROVAL_OP_LABEL_KEYS = {
    write: 'approvalOpWrite',
    delete: 'approvalOpDelete',
    mkdir: 'approvalOpMkdir',
  };

  function isBookkeepingPath(targetPath) {
    var first = String(targetPath == null ? '' : targetPath)
      .replace(/^\/+/, '')
      .split('/')[0]
      .toLowerCase();
    return Object.prototype.hasOwnProperty.call(BOOKKEEPING_DIRS, first);
  }

  function isBookkeepingEntry(entry) {
    if (!entry) return false;
    return entry.bookkeeping === true || isBookkeepingPath(entry.path);
  }

  function approvalHeaders(approvalId) {
    return approvalId ? { 'X-PT-Approval': String(approvalId) } : {};
  }

  function fileApprovalsBase() {
    if (!state.doc || !state.doc.id) return '';
    return API + '/library/documents/' + encodeURIComponent(state.doc.id) + '/file-approvals';
  }

  function isApprovalRequiredError(error) {
    if (!error) return false;
    if (error.code === 'approval-required') return true;
    return Boolean(error.data && error.data.code === 'approval-required');
  }

  /** The fields the server sent with a 409 `approval-required` response. */
  function approvalRequestFromError(error) {
    var data = (error && error.data) || {};
    var details = data.details && typeof data.details === 'object'
      ? data.details
      : ((error && error.details) || {});
    var op = data.op !== undefined && data.op !== null ? data.op : details.op;
    var targetPath = data.path !== undefined && data.path !== null ? data.path : details.path;
    if (!op || !targetPath) return null;
    var recursive = data.recursive !== undefined ? data.recursive : details.recursive;
    var bytes = Number(data.bytes !== undefined ? data.bytes : details.bytes);
    return {
      op: String(op),
      path: String(targetPath),
      recursive: recursive === true || recursive === 1 || recursive === '1' || recursive === 'true',
      bytes: Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0,
    };
  }

  function approvalOpLabel(op) {
    var key = APPROVAL_OP_LABEL_KEYS[String(op || '')];
    return key ? t(key) : (op ? String(op) : t('approvalOpUnknown'));
  }

  function formatBytesLabel(value) {
    var text = formatSize(Number(value) || 0);
    return text || '0 B';
  }

  /**
   * Human impact lines for one approval, derived only from `summary` (mint).
   * Unknown statistics are stated explicitly instead of guessed.
   */
  function approvalImpactLines(summary) {
    var data = summary || {};
    var op = String(data.op || '');
    var lines = [];
    if (data.degraded === true) {
      lines.push(t('approvalImpactDegraded'));
      return lines;
    }
    if (op === 'delete') {
      if (data.exists === false) {
        lines.push(t('approvalImpactDeleteMissing'));
      } else if (String(data.kind || '') === 'dir') {
        if (data.recursive === true) {
          lines.push(tVar('approvalImpactDeleteDir', {
            files: Number(data.files) || 0,
            bytes: formatBytesLabel(data.bytes),
          }));
        } else {
          lines.push(tVar('approvalImpactDeleteDirShallow', { files: Number(data.files) || 0 }));
        }
      } else if (String(data.kind || '') === 'file' || Number(data.files) > 0) {
        lines.push(tVar('approvalImpactDeleteFile', {
          files: Number(data.files) || 1,
          bytes: formatBytesLabel(data.bytes),
        }));
      } else {
        lines.push(t('approvalImpactDeleteOther'));
      }
    } else if (op === 'write') {
      if (data.exists === true && String(data.kind || '') === 'dir') {
        lines.push(t('approvalImpactWriteDir'));
      } else if (data.exists === true) {
        lines.push(tVar('approvalImpactWriteOverwrite', { bytes: formatBytesLabel(data.bytes) }));
      } else {
        lines.push(tVar('approvalImpactWriteNew', { bytes: formatBytesLabel(data.bytes) }));
      }
    } else if (op === 'mkdir') {
      lines.push(t(data.exists === true ? 'approvalImpactMkdirExists' : 'approvalImpactMkdirNew'));
    }
    if (data.truncated === true) lines.push(t('approvalImpactTruncated'));
    return lines;
  }

  /**
   * PT-11 §6 generic approval dialog. Every value (including the path and the
   * impact text) is written with textContent; Escape cancels. Resolves true
   * only when the user pressed 「批准」/Approve, and the promise always settles.
   */
  function showApprovalDialog(summary) {
    return new Promise(function (resolve) {
      if (!document || typeof document.createElement !== 'function' || !document.body) {
        resolve(false);
        return;
      }
      var data = summary || {};
      var done = false;
      var overlay = document.createElement('div');
      overlay.className = 'pt-approval-overlay';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', t('approvalTitle'));
      overlay.style.position = 'fixed';
      overlay.style.top = '0';
      overlay.style.right = '0';
      overlay.style.bottom = '0';
      overlay.style.left = '0';
      overlay.style.zIndex = '1000';
      overlay.style.background = 'rgba(15, 23, 42, 0.45)';
      overlay.style.display = 'flex';
      overlay.style.alignItems = 'center';
      overlay.style.justifyContent = 'center';
      overlay.style.padding = '16px';

      var panel = document.createElement('div');
      panel.style.boxSizing = 'border-box';
      panel.style.width = '100%';
      panel.style.maxWidth = '460px';
      panel.style.background = '#ffffff';
      panel.style.color = '#0f172a';
      panel.style.borderRadius = '10px';
      panel.style.boxShadow = '0 18px 48px rgba(15, 23, 42, 0.28)';
      panel.style.padding = '18px 20px 16px';
      panel.style.fontSize = '13px';
      panel.style.lineHeight = '1.5';
      overlay.appendChild(panel);

      var title = document.createElement('div');
      title.style.fontSize = '14px';
      title.style.fontWeight = '600';
      title.textContent = t('approvalTitle');
      panel.appendChild(title);

      function appendRow(labelText, valueText) {
        var row = document.createElement('div');
        row.style.display = 'flex';
        row.style.gap = '10px';
        row.style.marginTop = '8px';
        var label = document.createElement('span');
        label.style.color = '#64748b';
        label.style.flex = '0 0 auto';
        label.textContent = labelText;
        var value = document.createElement('span');
        value.style.minWidth = '0';
        value.style.wordBreak = 'break-all';
        value.textContent = valueText;
        row.appendChild(label);
        row.appendChild(value);
        panel.appendChild(row);
        return value;
      }

      appendRow(t('approvalOpLabel'), approvalOpLabel(data.op));
      appendRow(t('approvalPathLabel'), String(data.path || ''));
      var impactValue = appendRow(t('approvalImpactLabel'), '');
      approvalImpactLines(data).forEach(function (line, index) {
        var lineEl = document.createElement('div');
        if (index > 0) lineEl.style.marginTop = '2px';
        lineEl.textContent = line;
        impactValue.appendChild(lineEl);
      });

      var actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.justifyContent = 'flex-end';
      actions.style.gap = '8px';
      actions.style.marginTop = '16px';

      var cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.textContent = t('approvalCancel');
      cancelButton.style.height = '30px';
      cancelButton.style.padding = '0 14px';
      cancelButton.style.borderRadius = '6px';
      cancelButton.style.border = '1px solid #cbd5e1';
      cancelButton.style.background = '#f8fafc';
      cancelButton.style.color = '#0f172a';
      cancelButton.style.cursor = 'pointer';

      var approveButton = document.createElement('button');
      approveButton.type = 'button';
      approveButton.textContent = t('approvalApprove');
      approveButton.style.height = '30px';
      approveButton.style.padding = '0 14px';
      approveButton.style.borderRadius = '6px';
      approveButton.style.border = '1px solid #2563eb';
      approveButton.style.background = '#2563eb';
      approveButton.style.color = '#ffffff';
      approveButton.style.cursor = 'pointer';

      function finish(approved) {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKeyDown);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        resolve(Boolean(approved));
      }

      function onKeyDown(event) {
        if (!event) return;
        var key = String(event.key || '');
        if (key !== 'Escape' && key !== 'Esc') return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        finish(false);
      }

      cancelButton.addEventListener('click', function () { finish(false); });
      approveButton.addEventListener('click', function () { finish(true); });
      actions.appendChild(cancelButton);
      actions.appendChild(approveButton);
      panel.appendChild(actions);
      document.addEventListener('keydown', onKeyDown);
      document.body.appendChild(overlay);
      // Focus the safe choice: Enter must not approve silently.
      try { cancelButton.focus(); } catch (_) { /* ignore */ }
    });
  }

  async function mintFileApproval(options) {
    var base = fileApprovalsBase();
    if (!base) throw new Error(t('jobOnlyNoFiles'));
    var opts = options || {};
    var payload = { op: String(opts.op || ''), path: String(opts.path || '') };
    if (opts.recursive === true) payload.recursive = true;
    var bytes = Number(opts.bytes);
    if (Number.isFinite(bytes) && bytes > 0) payload.bytes = Math.trunc(bytes);
    var data = await apiFetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    var approval = data && data.approval;
    if (!approval || !approval.approvalId) throw new Error('missing approvalId');
    return approval;
  }

  async function decideFileApproval(approvalId, approve) {
    var base = fileApprovalsBase();
    if (!base) throw new Error(t('jobOnlyNoFiles'));
    return apiFetch(base + '/' + encodeURIComponent(approvalId) + (approve ? '/approve' : '/deny'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  }

  /**
   * Mint -> ask -> decide. Resolves to the approval only when it is `approved`
   * (the caller may then replay the request with `X-PT-Approval`); null means
   * "do not replay" (cancel/deny, expired, or the approval API failed; a
   * notice/toast has already been shown in every failure branch).
   */
  async function requestFileApproval(options) {
    var opts = options || {};
    var approval;
    try {
      approval = await mintFileApproval(opts);
    } catch (error) {
      showNotice(t('approvalMintFailed') + String(error && error.message ? error.message : error), 'error');
      return null;
    }
    var summary = approval.summary && typeof approval.summary === 'object'
      ? approval.summary
      : { op: opts.op, path: opts.path, recursive: opts.recursive === true, bytes: Number(opts.bytes) || 0 };
    var approved = false;
    try {
      approved = await showApprovalDialog(summary);
    } catch (_) {
      approved = false;
    }
    if (!approved) {
      try {
        await decideFileApproval(approval.approvalId, false);
        toast(t('approvalDenied'));
      } catch (error) {
        showNotice(t('approvalDenyFailed') + String(error && error.message ? error.message : error), 'error');
      }
      return null;
    }
    var decided;
    try {
      decided = await decideFileApproval(approval.approvalId, true);
    } catch (error) {
      showNotice(t('approvalDecideFailed') + String(error && error.message ? error.message : error), 'error');
      return null;
    }
    if (!decided || decided.status !== 'approved') {
      // Contract §6: the approve/deny *result* is a toast; a failed approve
      // request is an error and keeps the existing notice style.
      if (decided && decided.status === 'expired') toast(t('approvalExpired'));
      else showNotice(t('approvalDecideFailed'), 'error');
      return null;
    }
    toast(t('approvalApproved'));
    return approval;
  }

  /**
   * Run one workspace file mutation through the PT-11 file gateway.
   *
   * options: { op, path, recursive, bytes, known, replay(approvalId) }
   *  - `known:true` (bookkeeping target already detected client-side) mints and
   *    asks before the first request, so the doomed 409 round trip is skipped;
   *  - otherwise the request is attempted once, and a server-side
   *    `409 approval-required` (path the client did not classify) opens the same
   *    approval flow and replays exactly once.
   *
   * Resolves to the parsed replay result, or null when the user cancelled /
   * the approval could not be granted (status UI already updated).
   */
  async function runGatedFileMutation(options) {
    var opts = options || {};
    var replay = opts.replay;
    if (typeof replay !== 'function') throw new Error('file gateway: replay is required');
    var approvalId = null;
    var fallbackUsed = false;
    if (opts.known === true || isBookkeepingPath(opts.path)) {
      var approval = await requestFileApproval(opts);
      if (!approval) return null;
      approvalId = approval.approvalId;
    }
    for (;;) {
      try {
        return await replay(approvalId);
      } catch (error) {
        if (!isApprovalRequiredError(error) || fallbackUsed) throw error;
        fallbackUsed = true;
        var request = approvalRequestFromError(error);
        if (!request) throw error;
        // The 409 body carries no `bytes`; the caller's known size is better
        // than reporting a zero-byte write.
        if (!request.bytes && Number(opts.bytes) > 0) request.bytes = Math.trunc(Number(opts.bytes));
        var fallbackApproval = await requestFileApproval(request);
        if (!fallbackApproval) return null;
        approvalId = fallbackApproval.approvalId;
      }
    }
  }

  /* ------------------------------------------- sidebar width + collapse state */

  function readSidebarCollapsed() {
    try { return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch (_) { return false; }
  }

  function persistSidebarCollapsed(collapsed) {
    try { window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch (_) { /* ignore */ }
  }

  /* ------------------------------------- PT-17 §4.2 auto-align preference */

  function readAutoAlign() {
    try {
      var raw = window.localStorage.getItem(AUTO_ALIGN_STORAGE_KEY);
      return raw === '1' || raw === 'true';
    } catch (_) { return false; }
  }

  function persistAutoAlign(value) {
    try { window.localStorage.setItem(AUTO_ALIGN_STORAGE_KEY, value ? '1' : '0'); } catch (_) { /* ignore */ }
  }

  /* Keep the explicit toggle in sync with the visible/collapsed state. The same
     button reads "收起侧栏" while open and "展开侧栏" when collapsed, so there is
     always a discoverable way back without a hidden hover target. */
  function syncSidebarUi() {
    var open = Boolean(state.sidebarVisible);
    if (els.sidebarToggle) {
      var label = open ? t('sidebarHide') : t('sidebarShow');
      els.sidebarToggle.textContent = label;
      els.sidebarToggle.title = label;
      els.sidebarToggle.setAttribute('aria-label', label);
      els.sidebarToggle.setAttribute('aria-expanded', String(open));
    }
    if (els.notesPane) els.notesPane.setAttribute('aria-hidden', String(!open));
  }

  function setSidebarVisible(visible, options) {
    if (!els.main) return;
    var opts = options || {};
    state.sidebarVisible = Boolean(visible);
    els.main.classList.toggle('notes-hidden', !state.sidebarVisible);
    syncSidebarUi();
    if (opts.persist !== false) persistSidebarCollapsed(!state.sidebarVisible);
  }

  function toggleSidebar() { setSidebarVisible(!state.sidebarVisible); }

  // Kept as the historical entry point used by the tabs/URL params; it opens or
  // closes the whole sidebar and persists the explicit user choice.
  function setFilesPaneVisible(visible) { setSidebarVisible(visible); }

  function renderFiles(data) {
    if (!els.filesList) return;
    setText(els.filesPath, '/' + (state.filePath || ''));
    els.filesList.textContent = '';
    var entries = (data && data.entries) || [];
    if (!entries.length) {
      var empty = document.createElement('div');
      empty.className = 'file-empty';
      empty.textContent = t('emptyFiles');
      els.filesList.appendChild(empty);
      return;
    }
    entries.forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'file-row';
      var icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.textContent = iconForEntry(entry);
      var name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = entry.name;
      name.title = entry.path;
      name.addEventListener('click', function () { openWorkspaceEntry(entry); });
      var meta = document.createElement('span');
      meta.className = 'file-meta';
      meta.textContent = entry.type === 'dir' ? '' : formatSize(entry.bytes);
      var actions = document.createElement('span');
      actions.className = 'file-actions';
      var del = document.createElement('button');
      del.type = 'button';
      del.textContent = t('deleteEntry');
      del.className = 'danger';
      del.addEventListener('click', function (event) {
        event.stopPropagation();
        void deleteWorkspaceEntry(entry);
      });
      actions.appendChild(del);
      row.appendChild(icon);
      row.appendChild(name);
      // PT-11 §6: the entry stays browsable; only mutations need an approval.
      if (isBookkeepingEntry(entry)) {
        var badge = document.createElement('span');
        badge.className = 'file-badge';
        badge.textContent = t('bookkeepingBadge');
        badge.title = t('bookkeepingHint');
        badge.style.flex = 'none';
        badge.style.fontSize = '10px';
        badge.style.lineHeight = '16px';
        badge.style.padding = '0 5px';
        badge.style.borderRadius = '4px';
        badge.style.background = '#eef2ff';
        badge.style.color = '#4338ca';
        badge.style.whiteSpace = 'nowrap';
        row.appendChild(badge);
      }
      row.appendChild(meta);
      row.appendChild(actions);
      els.filesList.appendChild(row);
    });
  }

  function renderOutputs(entries) {
    if (!els.outputList) return;
    els.outputList.textContent = '';
    var files = (entries || []).filter(function (entry) { return entry.type === 'file'; });
    if (!files.length) {
      var empty = document.createElement('div');
      empty.className = 'file-empty';
      empty.textContent = state.doc && state.doc.status === 'translated' ? t('emptyFiles') : '—';
      els.outputList.appendChild(empty);
      return;
    }
    files.forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'output-item';
      var name = document.createElement('span');
      name.className = 'name';
      name.textContent = entry.name;
      name.title = entry.path;
      name.addEventListener('click', function () {
        openWorkspaceEntry({ type: 'file', name: entry.name, path: entry.path, format: entry.format, viewable: entry.viewable, office: entry.office });
      });
      var size = document.createElement('span');
      size.className = 'size';
      size.textContent = formatSize(entry.bytes);
      row.appendChild(name);
      row.appendChild(size);
      els.outputList.appendChild(row);
    });
  }

  async function loadFiles(path) {
    if (!state.doc) {
      if (els.filesList) {
        els.filesList.textContent = '';
        var hint = document.createElement('div');
        hint.className = 'file-empty';
        hint.textContent = t('jobOnlyNoFiles');
        els.filesList.appendChild(hint);
      }
      return;
    }
    state.filePath = path || '';
    try {
      var data = await apiFetch(filesBase() + '?path=' + encodeURIComponent(state.filePath));
      renderFiles(data);
    } catch (error) {
      renderFiles({ entries: [] });
      showNotice(String(error && error.message ? error.message : error), 'error');
    }
  }

  async function loadOutputs() {
    if (!state.doc || !els.outputList) return;
    try {
      var data = await apiFetch(filesBase() + '?path=output');
      renderOutputs((data && data.entries) || []);
    } catch (_) {
      renderOutputs([]);
    }
  }

  function openWorkspaceEntry(entry) {
    if (!state.doc || !entry) return;
    if (entry.type === 'dir') {
      setFilesPaneVisible(true);
      void loadFiles(entry.path);
      return;
    }
    var base = filesBase();
    var encoded = encodeURIComponent(entry.path);
    if (entry.office) {
      state.fileView = { src: base + '/preview?path=' + encoded, label: entry.name };
    } else if (entry.viewable) {
      state.fileView = { src: base + '/content?path=' + encoded, label: entry.name };
    } else {
      try { window.open(base + '/content?path=' + encoded + '&download=1', '_blank'); } catch (_) { /* ignore */ }
      toast(t('fileOpenHint'));
      return;
    }
    state.frameSrc = '';
    syncFrame();
    syncHeader();
    syncStatus();
  }

  async function deleteWorkspaceEntry(entry) {
    if (!state.doc || !entry) return;
    var isDir = entry.type === 'dir';
    var question = isDir ? t('confirmDeleteDir') : t('confirmDeleteFile');
    if (typeof window.confirm === 'function' && !window.confirm(question + '\n' + entry.path)) return;
    var target = entry.path;
    try {
      // PT-11 §6: bookkeeping deletions mint an approval first; a server-side
      // `approval-required` (path the client did not classify) is caught by
      // runGatedFileMutation and replayed after the same dialog.
      var removed = await runGatedFileMutation({
        op: 'delete',
        path: target,
        recursive: isDir,
        known: isBookkeepingEntry(entry),
        replay: function (approvalId) {
          return apiFetch(filesBase() + '?path=' + encodeURIComponent(target) + (isDir ? '&recursive=1' : ''), {
            method: 'DELETE',
            headers: approvalHeaders(approvalId),
          });
        },
      });
      if (!removed) return;
      toast(t('deleted'));
      if (state.fileView && String(state.fileView.src).indexOf(encodeURIComponent(entry.path)) !== -1) {
        state.fileView = null;
        state.frameSrc = '';
      }
      await loadFiles(state.filePath);
      await loadOutputs();
      syncFrame();
      syncHeader();
      postSync('library');
    } catch (error) {
      showNotice(String(error && error.message ? error.message : error), 'error');
    }
  }

  async function uploadFilesToWorkspace(fileList) {
    if (!state.doc) return;
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    try {
      for (var index = 0; index < files.length; index += 1) {
        var file = files[index];
        var target = joinWorkspacePath(state.filePath, (file && file.name) || 'upload.bin');
        var size = Number(file && file.size);
        if (!Number.isFinite(size) || size < 0) size = 0;
        // PT-11 §6: one mint/approval per file (keeps the existing batch loop
        // and gives each target its own impact summary). The replay reuses the
        // same File object, which fetch may send repeatedly.
        var saved = await runGatedFileMutation({
          op: 'write',
          path: target,
          bytes: size,
          known: isBookkeepingPath(target),
          replay: function (approvalId) {
            return apiFetch(filesBase() + '?path=' + encodeURIComponent(target), {
              method: 'POST',
              headers: approvalHeaders(approvalId),
              body: file,
            });
          },
        });
        if (!saved) return;
      }
      toast(t('uploaded'));
      await loadFiles(state.filePath);
      await loadOutputs();
      postSync('library');
    } catch (error) {
      showNotice(String(error && error.message ? error.message : error), 'error');
    }
  }

  async function createWorkspaceFolder() {
    if (!state.doc) return;
    var name = typeof window.prompt === 'function' ? window.prompt(t('newFolder')) : '';
    name = String(name || '').trim();
    if (!name) return;
    var target = joinWorkspacePath(state.filePath, name);
    try {
      var folder = await runGatedFileMutation({
        op: 'mkdir',
        path: target,
        known: isBookkeepingPath(target),
        replay: function (approvalId) {
          return apiFetch(filesBase() + '/mkdir', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, approvalHeaders(approvalId)),
            body: JSON.stringify({ path: target }),
          });
        },
      });
      if (!folder) return;
      toast(t('folderCreated'));
      await loadFiles(state.filePath);
      postSync('library');
    } catch (error) {
      showNotice(String(error && error.message ? error.message : error), 'error');
    }
  }

  function renderAll() {
    syncHeader();
    syncFrame();
    syncStatus();
  }

  function bumpVersion() {
    state.v += 1;
    state.frameSrc = '';
    clearNotice();
    syncFrame();
    syncStatus();
  }

  function sendToFrame(message) {
    if (state.frameKind !== 'reader' || !els.frame || !els.frame.contentWindow) return;
    try { els.frame.contentWindow.postMessage(message, window.location.origin); } catch (_) { /* ignore */ }
  }

  function pushReaderState() {
    if (!state.readerReady) return;
    sendToFrame({ type: 'pt:set-compare', on: Boolean(state.compare) });
    sendToFrame({ type: 'pt:set-zoom', src: state.zoomSrc, tgt: state.zoomTgt });
  }

  /* ------------------------------------------- cross-window invalidation */

  var refreshTimer = 0;
  var refreshKinds = Object.create(null);
  var refreshAll = false;

  /* Coalesce bursts (console often writes jobs+settings together) into one host
     re-read; messages are hints, never the data itself. */
  function scheduleExternalRefresh(kind, all) {
    if (all) refreshAll = true;
    if (kind) refreshKinds[String(kind)] = true;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () { void flushExternalRefresh(); }, 90);
  }

  async function flushExternalRefresh() {
    var kinds = refreshKinds;
    var all = refreshAll;
    refreshKinds = Object.create(null);
    refreshAll = false;
    if (state.destroyed || state.authFailed) return;
    // PT-07 §C3: a 'view' hint (or any "everything changed" refresh) checks the
    // host active view first: a changed paper switches the whole window.
    if (all || kinds.view) await checkActiveView(true);
    if (state.destroyed || state.authFailed) return;
    if (all || kinds.jobs || kinds.library || kinds.settings) {
      await loadData(false);
      schedulePoll();
    }
    if (kinds.library && state.doc) {
      void loadFiles(state.filePath);
      void loadOutputs();
      if (state.sidebarPanel === 'notes') void loadNotes();
    }
    if (all || kinds.skills) {
      // Skill edits in another window invalidate the composer selector cache.
      state.notes.skillOptionsLoaded = false;
      if (state.sidebarPanel === 'skills') void loadSkills();
      if (state.notes.mode === 'code') void loadNoteSkillOptions(true);
    }
    // 'translate-prefs' needs no render here: startTranslation re-reads the
    // localStorage key on every click, so the next job always uses it.
  }

  function wireCrossWindowSync() {
    if (syncChannel) {
      syncChannel.addEventListener('message', function (event) {
        var data = event && event.data;
        if (!data || typeof data !== 'object') return;
        // BroadcastChannel never delivers a message back to the posting window,
        // so every received message is from another window (console OR another
        // workbench window): always treat it as an invalidation hint.
        var kind = String(data.kind || '');
        if (SYNC_KINDS.indexOf(kind) === -1) return;
        scheduleExternalRefresh(kind, false);
      });
    }
    // Fallback for engines without BroadcastChannel: same-origin windows still
    // exchange localStorage writes, including the shared translate prefs.
    window.addEventListener('storage', function (event) {
      if (!event) return;
      if (event.key === null) { scheduleExternalRefresh('', true); return; }
      if (event.key === TRANSLATE_OPTS_KEY) { scheduleExternalRefresh('translate-prefs', false); return; }
    });
    // "Immediately refresh when the window regains focus": a background window
    // must not show stale jobs after the user clicks back into it.
    window.addEventListener('focus', function () {
      if (!document.hidden) scheduleExternalRefresh('', true);
    });
  }

  /* --------------------------------------------------------------- data */

  async function loadData(showErrors) {
    if (!state.viewerKey) return false;
    try {
      var results = await Promise.all([apiFetch(API + '/library'), apiFetch(API + '/jobs')]);
      var library = results[0] || {};
      var jobsData = results[1] || {};
      var documents = (library.library && library.library.documents) || [];
      var jobs = Array.isArray(jobsData.jobs) ? jobsData.jobs : [];
      if (state.docId) {
        state.doc = documents.find(function (item) { return item.id === state.docId; }) || null;
        var translation = docTranslation(state.doc);
        state.job = translation ? (jobs.find(function (item) { return item.id === translation.jobId; }) || null) : null;
      } else if (state.jobId) {
        state.job = jobs.find(function (item) { return item.id === state.jobId; }) || null;
        state.doc = null;
      }
      var signature = [
        state.doc ? state.doc.status : '',
        state.doc && docTranslation(state.doc) ? docTranslation(state.doc).jobId : '',
        state.job ? state.job.status : '',
        state.job && state.job.translationReady ? 't' : '',
        state.job && state.job.alignmentReady ? 'a' : '',
        state.job ? String(state.job.phase || '') : '',
        state.job ? String(state.job.progress == null ? '' : state.job.progress) : '',
        state.doc && docTranslation(state.doc) ? String(docTranslation(state.doc).progress || '') : '',
      ].join('|');
      var changed = state.lastSig && state.lastSig !== signature;
      var becameReader = state.frameKind !== 'reader' && resolveView().kind === 'reader';
      state.lastSig = signature;
      // B3: a different reader job invalidates the cached compare model.
      var currentReaderJob = readerJobId();
      if (state.compareJobId && state.compareJobId !== currentReaderJob) {
        state.compareJobId = '';
        state.compareModel = null;
        state.compareFallback = false;
        state.compareError = '';
        state.frameSrc = '';
      }
      if (becameReader && currentReaderJob && !state.compareJobId) void loadCompareModel();
      // The final alignment is rebuilt when the job settles (inline-math repair
      // can change the target text), so refresh the model when the job signature
      // changes. Hover/selection are only rebuilt data; no forced scrolling.
      if (currentReaderJob && state.compareJobId === currentReaderJob && changed && !state.compareLoading) {
        state.compareModel = null;
        state.compareFallback = false;
        state.compareError = '';
        state.frameSrc = '';
        void loadCompareModel();
      }
      // Refresh the documents pane when the resolved document changes, and after
      // a translation completes (new complete outputs appear in output/).
      var filesDoc = state.doc ? state.doc.id : '';
      if (filesDoc !== state.filesDocId) {
        state.filesDocId = filesDoc;
        state.filePath = '';
        state.fileView = null;
        state.frameSrc = '';
        void loadFiles('');
        void loadOutputs();
      } else if (changed) {
        void loadOutputs();
      }
      if (changed && becameReader) {
        bumpVersion();
        toast(t('translationDone'));
      } else if (changed) {
        renderAll();
      }
      clearNotice();
      return true;
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) {
        handleAuthFailure(error);
      } else if (showErrors) {
        showNotice(String(error && error.message ? error.message : error), 'error', t('retry'), function () { window.location.reload(); });
      }
      return false;
    }
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    var running = Boolean(
      (state.doc && state.doc.status === 'running')
      || (state.job && (state.job.status === 'running' || state.job.status === 'queued'))
      || state.translating
    );
    var delay = running ? 1500 : 8000;
    state.pollTimer = setTimeout(async function () {
      if (state.destroyed || document.hidden) { schedulePoll(); return; }
      await loadData(false);
      schedulePoll();
    }, delay);
  }

  /* ------------------------------------- shared translation prefs (WORKBENCH-UX-03) */

  /* The console is the place where the user edits translation options; it stores
   * them in localStorage['pt.translateOpts'] = {targetLang,maxTerms}. The
   * workbench only reads that key (never writes it unless it owns a real option
   * UI) so both windows start exactly the same job. health.defaults is the
   * host-config fallback when the key is absent on this origin/profile. */
  async function loadHealthDefaults() {
    try {
      var data = await apiFetch(API + '/health');
      var defaults = data && data.defaults && typeof data.defaults === 'object' ? data.defaults : null;
      state.healthDefaults = defaults ? {
        targetLang: String(defaults.targetLang || ''),
        maxTerms: Number.isFinite(Number(defaults.maxTerms)) ? Number(defaults.maxTerms) : 0,
      } : null;
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      state.healthDefaults = null;
    }
    return state.healthDefaults;
  }

  function readTranslateOpts() {
    try {
      var raw = window.localStorage.getItem(TRANSLATE_OPTS_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Normalize a maxTerms value with the T5 glossary contract:
   * 0 (or absent/invalid) means "auto — the model decides, no hard cap"; any
   * explicit positive value is a soft cap clamped to the host-supported 4–64.
   * The old 4–48 clamp silently rewrote 0 → 4 and 64 → 48.
   */
  function normalizeMaxTerms(value) {
    var number = Number(value);
    if (!Number.isFinite(number)) return 0;
    number = Math.round(number);
    if (number <= 0) return 0;
    return Math.max(4, Math.min(64, number));
  }

  function resolveTranslateOptions() {
    var shared = readTranslateOpts() || {};
    var defaults = state.healthDefaults || {};
    var targetLang = String(shared.targetLang || defaults.targetLang || 'zh-CN');
    var maxTerms = null;
    // Only a real, numeric value in the shared console prefs wins; a missing key
    // must fall through to health.defaults instead of inventing a cap.
    if (shared.maxTerms !== null && shared.maxTerms !== undefined && shared.maxTerms !== ''
      && Number.isFinite(Number(shared.maxTerms))) {
      maxTerms = Number(shared.maxTerms);
    }
    if (maxTerms === null && defaults.maxTerms !== null && defaults.maxTerms !== undefined
      && Number.isFinite(Number(defaults.maxTerms))) {
      maxTerms = Number(defaults.maxTerms);
    }
    // Last resort when the host predates health.defaults: 0 is the T5 default
    // ("model decides"), so never fall back to the old hard-coded 8.
    if (maxTerms === null) maxTerms = 0;
    return { targetLang: targetLang, maxTerms: normalizeMaxTerms(maxTerms) };
  }

  async function startTranslation() {
    if (!state.doc || state.translating) return;
    state.translating = true;
    syncTranslateUi();
    try {
      if (!state.healthDefaults) await loadHealthDefaults();
      var options = resolveTranslateOptions();
      await apiFetch(API + '/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: state.doc.id, targetLang: options.targetLang, maxTerms: options.maxTerms }),
      });
      toast(t('translationStarted'));
      postSync('jobs');
      await loadData(false);
      schedulePoll();
    } catch (error) {
      if (error && error.status === 409) {
        // The host refuses a second queued/running job for the same document.
        // Refresh first (the document now shows the existing job), then explain
        // it in plain language instead of surfacing a raw HTTP conflict.
        // Note: loadData() clears the notice bar, so the friendly notice must be
        // raised after the refresh, not before it.
        var existingJobId = String(error.existingJobId || (error.data && error.data.existingJobId) || '');
        postSync('jobs');
        await loadData(false);
        schedulePoll();
        showNoticeHold(t('translationDuplicate') + (existingJobId ? ' · ' + existingJobId : ''), '', 8000);
        toast(t('translationDuplicate'));
      } else if (error && (error.status === 401 || error.status === 403)) {
        handleAuthFailure(error);
      } else {
        showNotice((error && error.message) || t('translationFailed'), 'error');
      }
    } finally {
      state.translating = false;
      syncTranslateUi();
    }
  }

  /* ------------------------------------------------------------- notes pane */

  function notesBase() {
    return API + '/library/documents/' + encodeURIComponent(state.docId) + '/notes';
  }

  function notesAvailable() {
    return Boolean(state.docId);
  }

  /* PT-08 §C3 issue 5: per-note chat/code mode + multi-select workflow skills.
   * Stored as `pt.noteMode.<noteId>` and `pt.noteSkills.<noteId>` (JSON: null =
   * auto / inject all enabled workflow skills, [] = no workflow injection,
   * [ids] = explicit subset). The legacy single `pt.noteSkill.<noteId>` string is
   * still read: 'id' -> ['id'], '' -> null (auto). */
  function noteModeStorageKey(noteId) {
    return 'pt.noteMode.' + String(noteId || '');
  }

  function noteSkillsStorageKey(noteId) {
    return 'pt.noteSkills.' + String(noteId || '');
  }

  function readNoteMode(noteId) {
    if (!noteId) return 'chat';
    try {
      return window.localStorage.getItem(noteModeStorageKey(noteId)) === 'code' ? 'code' : 'chat';
    } catch (_) {
      return 'chat';
    }
  }

  function persistNoteMode(noteId, mode) {
    if (!noteId) return;
    try {
      window.localStorage.setItem(noteModeStorageKey(noteId), mode === 'code' ? 'code' : 'chat');
    } catch (_) { /* ignore private-mode storage errors */ }
  }

  function normalizeSkillSelection(value) {
    if (value === null) return null;
    if (!Array.isArray(value)) return null;
    const result = [];
    const seen = Object.create(null);
    value.forEach(function (entry) {
      const id = String(entry == null ? '' : entry).trim();
      if (!id || seen[id]) return;
      seen[id] = true;
      result.push(id);
    });
    return result;
  }

  function readNoteSkills(noteId) {
    if (!noteId) return null;
    try {
      const raw = window.localStorage.getItem(noteSkillsStorageKey(noteId));
      if (raw !== null && raw !== undefined && raw !== '') {
        let parsed;
        try { parsed = JSON.parse(raw); } catch (_) { parsed = undefined; }
        if (parsed === null) return null;
        if (Array.isArray(parsed)) return normalizeSkillSelection(parsed);
        if (typeof parsed === 'string') return parsed ? [parsed] : null;
      }
      // Backward compatibility with the pre-PT-08 single-skill key.
      const legacy = String(window.localStorage.getItem('pt.noteSkill.' + String(noteId)) || '');
      return legacy ? [legacy] : null;
    } catch (_) {
      return null;
    }
  }

  function persistNoteSkills(noteId, selection) {
    if (!noteId) return;
    const normalized = normalizeSkillSelection(selection);
    try {
      window.localStorage.setItem(noteSkillsStorageKey(noteId), JSON.stringify(normalized));
    } catch (_) { /* ignore private-mode storage errors */ }
  }

  /* Only enabled workflow skills are offered (base skills are always injected
   * and cannot be narrowed; the host rejects disabled/base ids). */
  function noteSkillItems() {
    return (Array.isArray(state.notes.skillOptions) ? state.notes.skillOptions : []).map(function (item) {
      return { id: item.id, title: item.title || item.id };
    });
  }

  /* Drop ids that are no longer enabled workflow skills; a fully stale explicit
   * selection falls back to auto instead of silently selecting "nothing". */
  function pruneSkillSelection(selection, items) {
    if (selection === null) return null;
    const known = Object.create(null);
    (items || []).forEach(function (item) { known[item.id] = true; });
    const next = selection.filter(function (id) { return Boolean(known[id]); });
    if (selection.length && !next.length) return null;
    return next;
  }

  async function loadNoteSkillOptions(force) {
    if (state.notes.skillLoading) return;
    if (!force && state.notes.skillOptionsLoaded) return;
    state.notes.skillLoading = true;
    try {
      const data = await apiFetch(API + '/skills');
      const items = Array.isArray(data && data.skills) ? data.skills : [];
      state.notes.skillOptions = items
        .filter(function (item) { return item && item.scope === 'workflow' && item.enabled; })
        .map(function (item) { return { id: item.id, title: item.title || '' }; });
      state.notes.skillOptionsLoaded = true;
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      // Degrade to auto: keep the picker usable, but do not retry in a loop.
      state.notes.skillOptions = [];
      state.notes.skillOptionsLoaded = true;
    } finally {
      state.notes.skillLoading = false;
      syncNoteSkillUi();
    }
  }

  /* Skills changed in the dock: the composer picker cache is stale. */
  function refreshNoteSkillOptionsIfCode() {
    state.notes.skillOptionsLoaded = false;
    state.notes.skillOptions = [];
    if (state.notes.mode === 'code') void loadNoteSkillOptions(true);
    else syncNoteSkillUi();
  }

  /* The picker is created once and reused across notes (items/selection are
   * replaced on every sync). It is the U3 module `window.PTSkillPicker` (§C2). */
  function ensureNoteSkillPicker() {
    if (!els.noteSkillPickerHost || !window.PTSkillPicker || typeof window.PTSkillPicker.create !== 'function') return null;
    if (state.notes.skillPicker) return state.notes.skillPicker;
    try {
      state.notes.skillPicker = window.PTSkillPicker.create({
        container: els.noteSkillPickerHost,
        lang: UI_LANG,
        label: t('notesSkillPickerLabel'),
        items: noteSkillItems(),
        selected: state.notes.skillSelection,
        allowAll: true,
        onCreate: function () { startNewSkillFromComposer(); },
        onChange: function (selection) {
          state.notes.skillSelection = normalizeSkillSelection(selection);
          if (state.notes.activeId) persistNoteSkills(state.notes.activeId, state.notes.skillSelection);
        },
      });
    } catch (error) {
      state.notes.skillPicker = null;
      if (window.console && console.warn) console.warn('[workbench] skill picker unavailable:', error && error.message);
    }
    return state.notes.skillPicker;
  }

  function syncNoteSkillUi() {
    const codeMode = state.notes.mode === 'code';
    if (els.noteSkillRow) els.noteSkillRow.hidden = !codeMode;
    if (!codeMode) return;
    const items = noteSkillItems();
    // Only prune against a loaded catalog: before the first GET /api/skills the
    // (persisted) selection must not be mistaken for "stale".
    if (state.notes.skillOptionsLoaded) {
      const pruned = pruneSkillSelection(state.notes.skillSelection, items);
      if (pruned !== state.notes.skillSelection) {
        const before = JSON.stringify(state.notes.skillSelection);
        state.notes.skillSelection = pruned;
        if (state.notes.activeId && JSON.stringify(pruned) !== before) persistNoteSkills(state.notes.activeId, pruned);
      }
    }
    const picker = ensureNoteSkillPicker();
    if (!picker) return;
    picker.setItems(items);
    picker.setSelected(state.notes.skillSelection);
  }

  /* Messages-route payload: only an explicit code-mode selection sends `skills`
   * (`[]` = no workflow skill); auto/chat mode omit the field (§C3). */
  function noteSkillsForSend() {
    if (state.notes.mode !== 'code') return null;
    const selection = state.notes.skillSelection;
    if (!Array.isArray(selection)) return null;
    const items = noteSkillItems();
    const valid = selection.filter(function (id) {
      return items.some(function (item) { return item.id === id; });
    });
    if (selection.length && !valid.length) {
      state.notes.skillSelection = null;
      if (state.notes.activeId) persistNoteSkills(state.notes.activeId, null);
      syncNoteSkillUi();
      showToast(t('notesSkillFallback'));
      return null;
    }
    return valid;
  }

  /* A workflow skill created from the composer picker's "new skill" entry is
   * appended to the explicit selection so the next turn injects it. */
  function appendSkillToComposerSelection(skillId) {
    if (!skillId) return;
    const items = noteSkillItems();
    if (!items.some(function (item) { return item.id === skillId; })) return;
    const current = Array.isArray(state.notes.skillSelection) ? state.notes.skillSelection.slice() : [];
    if (current.indexOf(skillId) < 0) current.push(skillId);
    state.notes.skillSelection = current;
    if (state.notes.activeId) persistNoteSkills(state.notes.activeId, state.notes.skillSelection);
    syncNoteSkillUi();
  }

  function syncNoteModeUi() {
    const mode = state.notes.mode === 'code' ? 'code' : 'chat';
    if (els.noteModeChat) {
      els.noteModeChat.classList.toggle('active', mode === 'chat');
      els.noteModeChat.setAttribute('aria-pressed', String(mode === 'chat'));
    }
    if (els.noteModeCode) {
      els.noteModeCode.classList.toggle('active', mode === 'code');
      els.noteModeCode.setAttribute('aria-pressed', String(mode === 'code'));
    }
    setText(els.noteModeHint, t('notesModeHint'));
    syncNoteSkillUi();
    if (mode === 'code' && !state.notes.skillOptionsLoaded && !state.notes.skillLoading) {
      void loadNoteSkillOptions(false);
    }
  }

  function setNoteMode(mode, persist) {
    state.notes.mode = mode === 'code' ? 'code' : 'chat';
    syncNoteModeUi();
    if (persist) persistNoteMode(state.notes.activeId, state.notes.mode);
    // Refresh the workflow list on entering code mode so skills created in the
    // dock a moment ago are selectable without reloading the window.
    if (state.notes.mode === 'code') void loadNoteSkillOptions(true);
  }

  function setSidebarPanel(panel) {
    const next = ['files', 'notes', 'graph', 'evidence', 'skills'].includes(panel) ? panel : 'files';
    state.sidebarPanel = next;
    const tabs = [
      [els.tabFiles, 'files'],
      [els.tabNotes, 'notes'],
      [els.tabGraph, 'graph'],
      [els.tabEvidence, 'evidence'],
      [els.tabSkills, 'skills'],
    ];
    tabs.forEach(function (entry) {
      const button = entry[0];
      if (!button) return;
      button.classList.toggle('active', next === entry[1]);
      button.setAttribute('aria-selected', String(next === entry[1]));
    });
    if (els.filesPanel) els.filesPanel.hidden = next !== 'files';
    if (els.notesPanel) els.notesPanel.hidden = next !== 'notes';
    if (els.graphPanel) els.graphPanel.hidden = next !== 'graph';
    if (els.evidencePanel) els.evidencePanel.hidden = next !== 'evidence';
    if (els.skillsPanel) els.skillsPanel.hidden = next !== 'skills';
    if (els.filesUp) els.filesUp.hidden = next !== 'files';
    if (els.filesRefresh) els.filesRefresh.hidden = next !== 'files';
    if (next === 'notes') {
      void loadNotes();
      // PT-15 §4.4: the panel was hidden while another tab was active, so its
      // measured width is only valid after the next layout pass. Widen the
      // sidebar first when the window has room, so the default notes tab opens
      // chat + graph side by side instead of starting in the drawer.
      requestAnimationFrame(function () {
        ensureNotesGraphRoom();
        applyNotesGraphLayout(false);
        renderNoteAttachments();
        ensureNotesGraphMounted();
      });
    }
    if (next === 'graph') void loadGraph();
    if (next === 'evidence') void loadEvidence();
    if (next === 'skills') void loadSkills();
  }

  function openNotesPanel() {
    setFilesPaneVisible(true);
    setSidebarPanel('notes');
    renderNotesSelection();
  }

  function noteSeedFromSelection(detail) {
    if (!detail) return null;
    const seed = {};
    if (detail.text) seed.quote = String(detail.text).slice(0, 4000);
    if (Array.isArray(detail.sentenceIds) && detail.sentenceIds.length) seed.sentenceIds = detail.sentenceIds.slice(0, 40);
    if (detail.sentenceId) seed.sentenceId = detail.sentenceId;
    if (detail.pairId) seed.pairId = detail.pairId;
    if (detail.page !== undefined && detail.page !== null) seed.page = detail.page;
    return Object.keys(seed).length ? seed : null;
  }

  async function createNote(options) {
    if (!notesAvailable()) {
      showNotice(t('notesNeedDoc'), 'error');
      return null;
    }
    const payload = options || {};
    try {
      const data = await apiFetch(notesBase(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const note = data && data.note;
      state.notes.loaded = false;
      await loadNotes();
      // PT-12 §2: loadNotes only refreshes the metadata map; the new node/edge
      // itself appears after the graph module re-reads its export.
      refreshNotesGraph();
      // PT-15 §4.4: other graph surfaces (full tab / popped-out window) follow.
      notifyGraphChanged('note-created');
      if (note) await openNote(note.id);
      if (data && data.session && data.session.error) {
        setText(els.notesStatus, t('notesSessionError') + ': ' + data.session.error);
      }
      return note;
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
      return null;
    }
  }

  async function createNoteRoot(seed) {
    // PT-10 M15: never send an explicit wall-clock title. The Host derives the
    // title from the seed (`titleSource: 'seed'`) or uses its default
    // (`titleSource: 'default'`), so the first user message can still auto-name
    // the note and the node/graph parent chain stays readable.
    const note = await createNote({ seed: seed || null });
    // PT-15 §4.5: the selection was consumed to seed the new node; the injection
    // surface ends as soon as the note exists.
    if (note && seed) clearNotesSelection();
    return note;
  }

  async function createNoteChild(seed) {
    const activeRoot = state.notes.activeRootId || (state.notes.detail && state.notes.detail.id) || '';
    if (!activeRoot) return createNoteRoot(seed);
    // PT-10 M15: no explicit title either; the Host derives the child title from
    // `edge.payload.quote`/`text` (or its default node title).
    const note = await createNote({
      rootId: activeRoot,
      parentId: state.notes.activeId && state.notes.activeId !== activeRoot ? state.notes.activeId : activeRoot,
      seed: seed || null,
      edge: seed ? { type: 'selection', payload: seed } : null,
    });
    if (note && seed) clearNotesSelection();
    return note;
  }

  async function loadNotes() {
    if (!notesAvailable()) {
      state.notes.roots = [];
      state.notes.loaded = false;
      state.notes.graphMeta = {};
      syncNotesGraphMeta();
      mountNotesGraph();
      setText(els.notesNodeTitle, t('notesNeedDoc'));
      setText(els.notesStatus, '');
      return;
    }
    try {
      // PT-12 §2/§3: tombstones stay hidden in the graph by default, but the
      // metadata map must know they exist so a tombstone click never opens a
      // note whose detail is 404 (deleted notes are only readable with
      // includeDeleted=1). `archived` is the Host-derived PT-12 field.
      const data = await apiFetch(notesBase() + '?includeDeleted=1');
      state.notes.roots = (data && data.roots) || [];
      state.notes.loaded = true;
      state.notes.graphMeta = noteGraphMetaFromRoots(state.notes.roots);
      mountNotesGraph();
      syncNotesGraphMeta();
      syncNotesGraphSelection();
      if (!state.notes.activeId && state.notes.roots.length) {
        // PT-12 §2: do NOT auto-open the first root any more. The compact graph
        // is the selection surface; the chat area keeps its "select a node"
        // hint until the user picks a node in the graph.
        setText(els.notesNodeTitle, t('notesSelectNode'));
      }
      setText(els.notesStatus, state.notes.roots.length
        ? t('notesCount') + ': ' + state.notes.roots.length
        : t('notesEmpty'));
    } catch (error) {
      setText(els.notesStatus, String((error && error.message) || error));
      setText(els.notesGraphStatus, String((error && error.message) || error));
    }
  }

  /* ==========================================================================
   * PT-15 §4.4: notes graph panel — chat and graph side by side.
   *
   * The graph surface is window.PTGraphConsole (graph-ops, mode:'compact'); the
   * workbench owns the panel geometry (drag 320-520px, collapse, localStorage
   * `pt.notesGraphWidth`), the narrow-pane drawer fallback, the toolbar and the
   * `pt-graph-changed` refresh. When graph-console.js is absent the historical
   * PTGraphView compact mount is kept as the degraded surface (the toolbar's
   * create-node / create-edge buttons disable clearly instead of throwing).
   *
   * The full "图" tab still mounts PTGraphView in full mode; the two surfaces
   * read the same Host graph and never share component state.
   * ========================================================================== */

  var NOTES_GRAPH_LIVE_THROTTLE_MS = 500;
  var NOTES_GRAPH_TURN_REFRESH_MS = 800;
  var NOTES_GRAPH_WIDTH_KEY = 'pt.notesGraphWidth';
  var NOTES_GRAPH_COLLAPSED_KEY = 'pt.notesGraphCollapsed';
  var NOTES_GRAPH_WIDTH_DEFAULT = 360;
  var NOTES_GRAPH_WIDTH_MIN = 320;
  var NOTES_GRAPH_WIDTH_MAX = 520;
  /* Below (panel width + this chat floor) the graph becomes an overlay drawer
   * instead of taking width from the chat; <900px windows hide the whole
   * sidebar (workbench.css) and always use the drawer. */
  var NOTES_GRAPH_CHAT_MIN_PX = 340;

  function notesRefs() {
    return window.PTNotesRefs || null;
  }

  function graphConsoleHost() {
    return window.PTGraphConsole && typeof window.PTGraphConsole.mount === 'function'
      ? window.PTGraphConsole
      : null;
  }

  function clampNotesGraphWidth(value) {
    var width = Math.round(Number(value));
    if (!Number.isFinite(width)) return NOTES_GRAPH_WIDTH_DEFAULT;
    return Math.max(NOTES_GRAPH_WIDTH_MIN, Math.min(NOTES_GRAPH_WIDTH_MAX, width));
  }

  function readNotesGraphWidth() {
    try {
      var raw = window.localStorage.getItem(NOTES_GRAPH_WIDTH_KEY);
      if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
        return clampNotesGraphWidth(Number(raw));
      }
    } catch (_) { /* private mode / storage disabled */ }
    return NOTES_GRAPH_WIDTH_DEFAULT;
  }

  function persistNotesGraphWidth(width) {
    try {
      window.localStorage.setItem(NOTES_GRAPH_WIDTH_KEY, String(clampNotesGraphWidth(width)));
    } catch (_) { /* ignore */ }
  }

  /** null = auto (no explicit user choice yet). */
  function readNotesGraphCollapsed() {
    try {
      var raw = window.localStorage.getItem(NOTES_GRAPH_COLLAPSED_KEY);
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch (_) { /* ignore */ }
    return null;
  }

  function persistNotesGraphCollapsed(collapsed) {
    try {
      window.localStorage.setItem(NOTES_GRAPH_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch (_) { /* ignore */ }
  }

  /* Empty/degraded pane state. The refresh button stays usable: pressing it
   * re-runs loadNotes()+mount, so a transient module failure is recoverable. */
  function notesGraphEmpty(text) {
    if (els.notesGraph) {
      els.notesGraph.textContent = '';
      if (text) {
        const empty = document.createElement('div');
        empty.className = 'notes-graph-empty';
        empty.textContent = String(text);
        els.notesGraph.appendChild(empty);
      }
    }
    setText(els.notesGraphStatus, text || '');
  }

  /* GET /notes?includeDeleted=1 roots -> {noteId: {archived, deleted, ...}}. */
  function noteGraphMetaFromRoots(roots) {
    const meta = {};
    (Array.isArray(roots) ? roots : []).forEach(function (root) {
      if (!root || !root.id) return;
      const notes = [root].concat(Array.isArray(root.nodes) ? root.nodes : []);
      notes.forEach(function (note) {
        if (!note || !note.id) return;
        const entry = {};
        if (note.archived) entry.archived = true;
        if (note.deleted) entry.deleted = true;
        if (note.sessionId) entry.sessionId = String(note.sessionId);
        if (note.title) entry.title = String(note.title);
        meta[String(note.id)] = entry;
      });
    });
    return meta;
  }

  /* Merge one note-detail response into the graph metadata (openNote). */
  function mergeNoteGraphMeta(note) {
    if (!note || !note.id) return;
    const meta = state.notes.graphMeta || (state.notes.graphMeta = {});
    const key = String(note.id);
    const entry = meta[key] || {};
    if (note.archived) entry.archived = true;
    else delete entry.archived;
    if (note.deleted) entry.deleted = true;
    else delete entry.deleted;
    if (note.sessionId) entry.sessionId = String(note.sessionId);
    if (note.title) entry.title = String(note.title);
    meta[key] = entry;
  }

  /* A known tombstone must never be opened: deleted notes 404 without
   * includeDeleted=1, and the graph is the recovery surface for them. */
  function noteDeletedInMeta(noteId) {
    const meta = state.notes.graphMeta;
    const key = String(noteId || '');
    return Boolean(key && meta && meta[key] && meta[key].deleted);
  }

  /* PTGraphView accepts the derived note metadata; PTGraphConsole reads the
   * export itself, so only the full/fallback views are fed here. */
  function syncNotesGraphMeta() {
    const meta = state.notes.graphMeta || {};
    [state.notes.graphView, state.graphView].forEach(function (view) {
      if (!view || typeof view.setNoteMeta !== 'function') return;
      try { view.setNoteMeta(meta); } catch (_) { /* module disposed */ }
    });
  }

  function syncNotesGraphSelection() {
    const active = state.notes.activeId || '';
    [state.notes.graphView, state.graphView].forEach(function (view) {
      if (!view || typeof view.setCurrent !== 'function') return;
      try { view.setCurrent(active); } catch (_) { /* module disposed */ }
    });
    const consoleView = state.notes.graphConsole;
    if (consoleView && typeof consoleView.selectNode === 'function') {
      try { consoleView.selectNode(active); } catch (_) { /* module disposed */ }
    }
  }

  function applyNotesGraphLive(status) {
    state.notes.graphLiveStatus = status || null;
    const view = state.notes.graphView;
    if (view && typeof view.setLiveStatus === 'function') {
      try { view.setLiveStatus(status || null); } catch (_) { /* module disposed */ }
    }
    const consoleView = state.notes.graphConsole;
    if (consoleView && typeof consoleView.setLiveStatus === 'function') {
      try { consoleView.setLiveStatus(status || null); } catch (_) { /* module disposed */ }
    }
  }

  /* Map the live turn to the graph badge kind (thinking|running|waiting|done). */
  function noteGraphLiveKind(live) {
    if (!live) return 'waiting';
    const todos = Array.isArray(live.todos) ? live.todos : [];
    for (let index = 0; index < todos.length; index += 1) {
      if (String((todos[index] && todos[index].status) || '') === 'in_progress') return 'running';
    }
    const events = Array.isArray(live.toolEvents) ? live.toolEvents : [];
    for (let cursor = events.length - 1; cursor >= 0; cursor -= 1) {
      if (!events[cursor].finished) return 'running';
    }
    if (live.replyText) return 'thinking';
    if (live.reasoning) return 'thinking';
    if (live.finished) return 'done';
    return 'waiting';
  }

  /* Push the live badge at most ~2x/s (leading-edge throttle): streaming deltas
   * call this dozens of times a second but only the graph badge is rate limited;
   * the briefing card keeps its own PT-10 cadence. */
  function syncNotesGraphLive() {
    const live = state.notes.live;
    if (!live || live.finished || !state.notes.activeId) {
      clearNotesGraphLive();
      return;
    }
    if (state.notes.graphLiveTimer) return;
    applyNotesGraphLive({
      nodeId: state.notes.activeId,
      label: noteBriefLiveMain(live),
      kind: noteGraphLiveKind(live),
    });
    state.notes.graphLiveTimer = setTimeout(function () {
      state.notes.graphLiveTimer = 0;
    }, NOTES_GRAPH_LIVE_THROTTLE_MS);
  }

  function clearNotesGraphLive() {
    if (state.notes.graphLiveTimer) {
      clearTimeout(state.notes.graphLiveTimer);
      state.notes.graphLiveTimer = 0;
    }
    if (state.notes.graphLiveStatus) applyNotesGraphLive(null);
  }

  function stopNotesGraphTimers() {
    clearNotesGraphLive();
    if (state.notes.graphTurnTimer) {
      clearTimeout(state.notes.graphTurnTimer);
      state.notes.graphTurnTimer = 0;
    }
    if (state.notes.namingTimer) {
      clearTimeout(state.notes.namingTimer);
      state.notes.namingTimer = 0;
    }
  }

  /* The console is only mounted while the panel is visibly expanded; a layout
   * pass that flips collapsed→expanded must mint it (it may have been skipped
   * while the drawer was closed or the pane was still narrow). */
  function ensureNotesGraphMounted() {
    if (state.notes.graphCollapsedEffective) return null;
    if (state.notes.graphConsole || state.notes.graphView) return state.notes.graphConsole || state.notes.graphView;
    return refreshNotesGraph();
  }

  /* PTGraphConsole owns its own toolbar; the host toolbar's node/edge entries
   * only make sense while it is mounted. Expand/refresh/pop-out always work. */
  function setNotesGraphConsoleButtons(enabled) {
    [els.notesGraphNew, els.notesGraphEdge].forEach(function (button) {
      if (!button) return;
      button.disabled = !enabled;
      button.title = enabled
        ? (button === els.notesGraphNew ? t('graphNewNode') : t('graphNewEdge'))
        : t('graphConsoleUnavailable');
    });
  }

  function notesGraphConsoleOptions() {
    return {
      docId: state.docId,
      lang: UI_LANG === 'en' ? 'en' : 'zh-CN',
      mode: 'compact',
      storageKey: 'pt.notesGraphConsole',
      apiBase: graphBase(),
      onSelectNote: function (nodeId) { onNotesGraphSelect(nodeId); },
      onRunPrompt: function (payload) { return runGraphPrompt(payload); },
      onExpand: function () { return expandNotesGraph(); },
      onPopOut: function () { return openGraphWindow(); },
      onChanged: function (info) { onGraphConsoleChanged(info); },
      captureSelection: function () { return beginCaptureSelection(); },
    };
  }

  /* Mint (or reuse) the compact graph for the current document. Callers are
   * idempotent: a second call while mounted is a no-op; a document change
   * destroys and remounts. */
  function mountNotesGraph() {
    if (!els.notesGraph) return null;
    if (!notesAvailable()) {
      destroyNotesGraph();
      notesGraphEmpty(t('notesNeedDoc'));
      setNotesGraphConsoleButtons(false);
      return null;
    }
    // A collapsed panel has zero width; mounting a canvas/graph module there can
    // break its layout, so the console is mounted when the panel opens instead.
    if (state.notes.graphCollapsedEffective) return null;
    if ((state.notes.graphConsole || state.notes.graphView) && state.notes.graphDocId === state.docId) {
      return state.notes.graphConsole || state.notes.graphView;
    }
    destroyNotesGraph();
    notesGraphEmpty('');
    // Primary surface: PT-15 graph console (graph-ops).
    if (graphConsoleHost()) {
      try {
        state.notes.graphConsole = window.PTGraphConsole.mount(els.notesGraph, notesGraphConsoleOptions());
        state.notes.graphDocId = state.docId;
        setText(els.notesGraphStatus, '');
        setNotesGraphConsoleButtons(true);
        syncNotesGraphSelection();
        syncNotesGraphLive();
        return state.notes.graphConsole;
      } catch (error) {
        state.notes.graphConsole = null;
        state.notes.graphDocId = '';
        const message = String((error && error.message) || error);
        setText(els.notesGraphStatus, message);
        showNotice(tVar('notesGraphFailed', { msg: message }), 'error');
      }
    }
    // Degraded fallback: the PT-12 compact PTGraphView (no create-node/edge
    // toolbar because those actions belong to the console contract).
    if (!window.PTGraphView || typeof window.PTGraphView.mount !== 'function') {
      // Both graph modules failed to load: keep the pane honest and the refresh
      // button functional instead of throwing.
      notesGraphEmpty(t('graphConsoleUnavailable'));
      setNotesGraphConsoleButtons(false);
      return null;
    }
    try {
      state.notes.graphView = window.PTGraphView.mount(els.notesGraph, {
        docId: state.docId,
        fetchJson: apiFetch,
        lang: UI_LANG === 'en' ? 'en' : 'zh-CN',
        mode: 'compact',
        live: true,
        onSelectNode: function (nodeId) { onNotesGraphSelect(nodeId); },
        // §1.3 menu parity: the compact right-click "在随笔中打开" action is only
        // rendered when onOpenNote is supplied; it does the same as a click.
        onOpenNote: function (nodeId) { onNotesGraphSelect(nodeId); },
        onExpand: function () { expandNotesGraph(); },
        onMutate: function () { void loadNotes(); },
        onError: function (error) {
          const message = String((error && error.message) || error);
          setText(els.notesGraphStatus, message);
          showNotice(message, 'error');
        },
      });
      state.notes.graphDocId = state.docId;
      setText(els.notesGraphStatus, t('graphConsoleUnavailable'));
      setNotesGraphConsoleButtons(false);
      syncNotesGraphMeta();
      syncNotesGraphSelection();
      syncNotesGraphLive();
      return state.notes.graphView;
    } catch (error) {
      state.notes.graphView = null;
      state.notes.graphDocId = '';
      const message = String((error && error.message) || error);
      notesGraphEmpty(tVar('notesGraphFailed', { msg: message }));
      setNotesGraphConsoleButtons(false);
      return null;
    }
  }

  function destroyNotesGraph() {
    stopNotesGraphTimers();
    state.notes.graphLiveStatus = null;
    if (state.notes.graphConsole) {
      try { state.notes.graphConsole.destroy(); } catch (_) { /* module already disposed */ }
      state.notes.graphConsole = null;
    }
    if (state.notes.graphView) {
      try { state.notes.graphView.destroy(); } catch (_) { /* module already disposed */ }
      state.notes.graphView = null;
    }
    state.notes.graphDocId = '';
    if (els.notesGraph) els.notesGraph.textContent = '';
  }

  /* Toolbar ⟳ / post-mutation / turn-end refresh: remounts if needed, then
   * re-reads the whole graph (never a single node, so a node switch during a
   * delayed refresh cannot target the wrong note). */
  function refreshNotesGraph() {
    const view = mountNotesGraph();
    if (!view || typeof view.refresh !== 'function') return;
    try {
      const result = view.refresh();
      if (result && typeof result.catch === 'function') {
        result.catch(function (error) {
          setText(els.notesGraphStatus, String((error && error.message) || error));
        });
      }
    } catch (error) {
      setText(els.notesGraphStatus, String((error && error.message) || error));
    }
  }

  /* Compact "展开图谱": the same destination the module's own expand button
   * calls through onExpand. Returning true marks the action as handled so the
   * console does not also run its local expand fallback. */
  function expandNotesGraph() {
    setFilesPaneVisible(true);
    setSidebarPanel('graph');
    return true;
  }

  /* Pop the graph into its own window (graph-ops graph-window.html). The console
   * calls onPopOut first, so the URL/feature policy lives in one place. */
  function openGraphWindow() {
    if (!state.docId) {
      showNotice(t('graphNeedDoc'), 'error');
      return false;
    }
    var url;
    try {
      url = new URL('graph-window.html', window.location.href);
    } catch (_) {
      url = null;
    }
    if (!url) return false;
    url.searchParams.set('doc', state.docId);
    url.searchParams.set('lang', UI_LANG === 'en' ? 'en' : 'zh-CN');
    var opened = null;
    try {
      opened = window.open(url.toString(), 'pt-graph-' + state.docId, 'width=1200,height=860');
    } catch (_) {
      opened = null;
    }
    if (!opened) {
      showNotice(t('graphPopOutBlocked'), 'warn');
      return false;
    }
    return true;
  }

  function setNotesGraphCollapsed(collapsed, persist) {
    state.notes.graphCollapsed = Boolean(collapsed);
    if (persist) persistNotesGraphCollapsed(state.notes.graphCollapsed);
    if (!state.notes.graphCollapsed) {
      // Widen the sidebar first when the window has room, so the freshly opened
      // panel can be side-by-side instead of falling straight into drawer mode.
      ensureNotesGraphRoom();
      applyNotesGraphLayout(false);
      refreshNotesGraph();
      return;
    }
    applyNotesGraphLayout(false);
  }

  /**
   * Apply the panel geometry: persisted width clamped to 320-520, narrow panes
   * switch to the overlay drawer, collapsed panes release the flex space.
   * `persist` writes the resolved width only when the user changed it.
   */
  function applyNotesGraphLayout(persist) {
    const pane = els.notesPanel;
    const panel = els.notesGraphPane;
    const split = els.notesSplit;
    if (!split || !panel) return;
    const paneWidth = pane ? Number(pane.clientWidth) || 0 : 0;
    let width = clampNotesGraphWidth(state.notes.graphWidth || readNotesGraphWidth());
    // Drawer mode: a narrow window, or a pane that cannot fit the panel plus a
    // usable chat column. The graph then floats over the chat instead of
    // squeezing it. The 8px tolerance absorbs the pane border/rounding.
    const narrow = (window.innerWidth < 900)
      || (paneWidth > 0 && paneWidth + 8 < width + NOTES_GRAPH_CHAT_MIN_PX);
    state.notes.graphNarrow = narrow;
    let collapsed = state.notes.graphCollapsed;
    if (collapsed === null) collapsed = readNotesGraphCollapsed();
    if (collapsed === null) collapsed = narrow;
    state.notes.graphCollapsedEffective = Boolean(collapsed);
    if (!narrow && paneWidth > 0) {
      // Keep the chat usable: never let the panel take more than the pane minus
      // a minimum chat column (the drawer mode above handles narrower panes).
      width = Math.min(width, Math.max(NOTES_GRAPH_WIDTH_MIN, paneWidth - NOTES_GRAPH_CHAT_MIN_PX));
    }
    state.notes.graphWidth = width;
    split.setAttribute('data-collapsed', state.notes.graphCollapsedEffective ? 'true' : 'false');
    split.setAttribute('data-narrow', narrow ? 'true' : 'false');
    panel.setAttribute('data-collapsed', state.notes.graphCollapsedEffective ? 'true' : 'false');
    try { split.style.setProperty('--pt-notes-graph-w', width + 'px'); } catch (_) { /* ignore */ }
    if (els.notesGraphToggle) {
      els.notesGraphToggle.setAttribute('aria-expanded', state.notes.graphCollapsedEffective ? 'false' : 'true');
      els.notesGraphToggle.classList.toggle('active', !state.notes.graphCollapsedEffective);
    }
    if (persist) {
      persistNotesGraphWidth(width);
      persistNotesGraphCollapsed(state.notes.graphCollapsedEffective);
    }
  }

  /**
   * Expanding the panel in a normal-width pane must not squeeze the chat to a
   * sliver: widen the whole sidebar once when the graph + chat do not fit.
   */
  function ensureNotesGraphRoom() {
    // Only an explicit user collapse opts out; the "auto" state (null) and the
    // persisted-expanded state both want the side-by-side layout when possible.
    if (state.notes.graphCollapsed === true) return;
    const pane = els.notesPanel;
    if (!pane || pane.hidden) return;
    // A window narrower than this cannot host two columns at all; the drawer
    // mode is the honest layout there.
    if (window.innerWidth < 1000) return;
    const paneWidth = Number(pane.clientWidth) || 0;
    if (!paneWidth) return;
    const width = clampNotesGraphWidth(state.notes.graphWidth || readNotesGraphWidth());
    const need = width + NOTES_GRAPH_CHAT_MIN_PX;
    if (paneWidth >= need) return;
    const maxSidebar = Math.min(SIDEBAR_MAX_WIDTH, Math.max(320, Math.round(window.innerWidth * 0.62)));
    const next = Math.min(maxSidebar, Math.max(state.sidebarWidth, need));
    if (next <= state.sidebarWidth) return;
    state.sidebarWidth = next;
    applySidebarWidth();
    queueViewerSave({ sidebarWidth: next });
    // The sidebar width animates for 220ms; re-measure once the transition has
    // settled, otherwise the panel briefly decides "drawer" against the old
    // width and never revisits the decision.
    requestAnimationFrame(function () {
      applyNotesGraphLayout(false);
      ensureNotesGraphMounted();
    });
    if (state.notes.graphRoomTimer) clearTimeout(state.notes.graphRoomTimer);
    state.notes.graphRoomTimer = setTimeout(function () {
      state.notes.graphRoomTimer = 0;
      applyNotesGraphLayout(false);
      ensureNotesGraphMounted();
    }, 280);
  }

  /* Host-side toolbar + draggable resizer for the graph panel. */
  function wireNotesGraphPanel() {
    if (els.notesGraphToggle) {
      els.notesGraphToggle.addEventListener('click', function () {
        setNotesGraphCollapsed(!state.notes.graphCollapsedEffective, true);
      });
    }
    if (els.notesGraphCollapse) {
      els.notesGraphCollapse.addEventListener('click', function () { setNotesGraphCollapsed(true, true); });
    }
    const consoleView = function () { return state.notes.graphConsole; };
    const invokeConsole = function (name) {
      const view = consoleView();
      if (!view || typeof view[name] !== 'function') {
        showNotice(t('graphConsoleUnavailable'), 'warn');
        return;
      }
      try { view[name](); } catch (error) {
        showNotice(String((error && error.message) || error), 'error');
      }
    };
    if (els.notesGraphNew) {
      els.notesGraphNew.addEventListener('click', function () { invokeConsole('openCreateNode'); });
    }
    if (els.notesGraphEdge) {
      els.notesGraphEdge.addEventListener('click', function () { invokeConsole('openCreateEdge'); });
    }
    if (els.notesGraphPopout) {
      els.notesGraphPopout.addEventListener('click', function () { openGraphWindow(); });
    }
    if (els.notesGraphResizer) {
      const handle = els.notesGraphResizer;
      handle.setAttribute('title', t('graphWidthResizeTitle') + '（' + t('graphWidthResizeReset') + '）');
      handle.setAttribute('aria-label', t('graphWidthResizeTitle'));
      let dragging = false;
      const setFromX = function (clientX) {
        const pane = els.notesPanel;
        if (!pane) return;
        const rect = pane.getBoundingClientRect();
        const width = clampNotesGraphWidth(rect.right - Number(clientX));
        state.notes.graphWidth = width;
        if (els.notesSplit) els.notesSplit.style.setProperty('--pt-notes-graph-w', width + 'px');
      };
      handle.addEventListener('pointerdown', function (event) {
        dragging = true;
        if (els.notesSplit) els.notesSplit.classList.add('resizing-graph');
        try { handle.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
        event.preventDefault();
      });
      handle.addEventListener('pointermove', function (event) {
        if (!dragging) return;
        setFromX(event.clientX);
      });
      const stop = function () {
        if (!dragging) return;
        dragging = false;
        if (els.notesSplit) els.notesSplit.classList.remove('resizing-graph');
        persistNotesGraphWidth(state.notes.graphWidth);
        // A wider panel may need a wider sidebar to keep the chat usable.
        ensureNotesGraphRoom();
        applyNotesGraphLayout(false);
      };
      handle.addEventListener('pointerup', stop);
      handle.addEventListener('pointercancel', stop);
      handle.addEventListener('lostpointercapture', stop);
      handle.addEventListener('dblclick', function () {
        state.notes.graphWidth = NOTES_GRAPH_WIDTH_DEFAULT;
        applyNotesGraphLayout(true);
      });
      handle.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return;
        event.preventDefault();
        if (event.key === 'Home') state.notes.graphWidth = NOTES_GRAPH_WIDTH_DEFAULT;
        else state.notes.graphWidth = clampNotesGraphWidth(state.notes.graphWidth + (event.key === 'ArrowLeft' ? 24 : -24));
        ensureNotesGraphRoom();
        applyNotesGraphLayout(true);
      });
    }
  }

  /* PTGraphConsole.onRunPrompt: open the note it created, then stream through
   * the normal composer pipeline (single source of truth for chat). */
  async function runGraphPrompt(payload) {
    const noteId = String((payload && payload.noteId) || '').trim();
    const prompt = String((payload && payload.prompt) || '').trim();
    if (!noteId || !prompt) return;
    openNotesPanel();
    if (noteId !== state.notes.activeId) await openNote(noteId);
    if (state.notes.activeId !== noteId) return;
    await sendNoteMessage(prompt);
    refreshNotesGraph();
  }

  /* PTGraphConsole.onChanged: the module already dispatched pt-graph-changed
   * (which refreshes the list); here we keep the open note's title/badges and
   * the full graph tab in step. */
  function onGraphConsoleChanged() {
    if (state.sidebarPanel === 'graph') void loadGraph();
    if (state.notes.activeId) void refreshActiveNoteMeta();
  }

  /* One listener for every producer (console, graph window, other windows). */
  function onGraphChangedEvent(event) {
    const detail = (event && event.detail) || {};
    // Our own dispatch after a workbench-side create: already refreshed.
    if (detail.source === 'workbench') return;
    if (detail.docId && String(detail.docId) !== String(state.docId || '')) return;
    void loadNotes();
    refreshNotesGraph();
    if (state.sidebarPanel === 'graph') void loadGraph();
    if (state.notes.activeId) void refreshActiveNoteMeta();
  }

  /* Workbench-side graph changes (the "新建随笔" buttons create nodes without
   * going through the console): tell the other graph surfaces. */
  var graphBroadcastChannel = null;
  function graphBroadcast() {
    if (graphBroadcastChannel !== null) return graphBroadcastChannel;
    try {
      graphBroadcastChannel = typeof window.BroadcastChannel === 'function'
        ? new window.BroadcastChannel('pt-paper-graph')
        : false;
    } catch (_) {
      graphBroadcastChannel = false;
    }
    return graphBroadcastChannel;
  }

  function notifyGraphChanged(reason) {
    try {
      window.dispatchEvent(new CustomEvent('pt-graph-changed', {
        detail: { docId: state.docId, reason: String(reason || 'notes'), source: 'workbench' },
      }));
    } catch (_) { /* ignore */ }
    const channel = graphBroadcast();
    if (!channel) return;
    try {
      channel.postMessage({ type: 'changed', docId: state.docId });
    } catch (_) { /* channel closed */ }
  }

  /* Lightweight detail refresh: titles/attachments/metadata only — never the
   * transcript, so a graph event during a live turn cannot destroy the stream. */
  async function refreshActiveNoteMeta() {
    const noteId = state.notes.activeId;
    if (!noteId) return;
    try {
      const data = await apiFetch(notesBase() + '/' + encodeURIComponent(noteId));
      const note = data && data.note;
      if (!note || state.notes.activeId !== noteId) return;
      state.notes.detail = note;
      mergeNoteGraphMeta(note);
      updateNotesNodeTitle(note, data.session);
      syncNotesGraphMeta();
      syncNotesGraphSelection();
      if (Array.isArray(data.attachments)) {
        state.notes.attachments = normalizeAttachmentList(data.attachments);
        renderNoteAttachments();
      }
      // PT-19 §5.3: memory uploads/deletes from another surface (graph window,
      // second workbench) land in the note detail; never disturb an upload that
      // is in flight in this window. Older hosts may nest the list on the note.
      const memoryList = Array.isArray(data.fileMemory)
        ? data.fileMemory
        : (note && Array.isArray(note.fileMemory) ? note.fileMemory : null);
      if (memoryList && !state.notes.fileMemoryBusy) {
        state.notes.fileMemory = normalizeFileMemoryList(memoryList);
        state.notes.fileMemoryLoaded = true;
        state.notes.fileMemoryApiMissing = false;
        state.notes.fileMemoryNoteId = noteId;
        renderNotesFileMemory();
      }
    } catch (_) { /* best effort: the graph event must not disturb the chat */ }
  }

  /* ------------------------------------------- PT-15 §4.4: quote capture mode */

  function beginCaptureSelection() {
    // A second capture request supersedes a dangling one (never two banners).
    if (state.notes.capture) finishCaptureSelection(null);
    return new Promise(function (resolve) {
      state.notes.capture = { resolve: resolve };
      if (els.captureText) setText(els.captureText, t('graphCaptureHint'));
      if (els.captureBanner) els.captureBanner.hidden = false;
      document.body.classList.add('pt-capture-mode');
      // Quote capture needs the in-window compare view (the iframe reader keeps
      // its own selection UI). Bring it up when the paper is already translated;
      // an untranslated document keeps the banner + Esc cancel.
      if (readerDataReady() && !isTranslating() && !compareActive()) {
        if (!state.compare) {
          state.compare = true;
          syncCompareUi();
          queueViewerSave({ compare: true });
        }
        if (!compareModelV2() && !state.compareFallback && !state.compareError) void loadCompareModel();
        else syncFrame();
      }
    });
  }

  function finishCaptureSelection(detail) {
    const capture = state.notes.capture;
    state.notes.capture = null;
    if (els.captureBanner) els.captureBanner.hidden = true;
    document.body.classList.remove('pt-capture-mode');
    // §4.5: a captured quote is consumed by the graph dialog, so the composer
    // chip must not linger behind it.
    if (detail && detail.text) clearNotesSelection();
    if (capture) capture.resolve(detail && detail.text ? detail : null);
  }

  function onNotesGraphSelect(nodeId) {
    const id = String(nodeId || '').trim();
    if (!id) return;
    if (noteDeletedInMeta(id)) {
      // Never open a tombstone (detail 404s); the hint points at recovery.
      addNoteNotice('warn', t('notesNodeDeleted'));
      setText(els.notesGraphStatus, t('notesNodeDeleted'));
      return;
    }
    if (id === state.notes.activeId) {
      // Re-clicking the current node must not refetch the transcript; just make
      // sure the module keeps the highlight after an external refresh.
      syncNotesGraphSelection();
      return;
    }
    void openNote(id);
  }

  /* The Host writes the turn's workScene just after the stream ends; refresh the
   * graph shortly after so the node metadata/badges match the host state. */
  function scheduleNotesGraphTurnRefresh() {
    if (state.notes.graphTurnTimer) clearTimeout(state.notes.graphTurnTimer);
    state.notes.graphTurnTimer = setTimeout(function () {
      state.notes.graphTurnTimer = 0;
      if (state.destroyed || state.authFailed) return;
      refreshNotesGraph();
      void loadNotes();
    }, NOTES_GRAPH_TURN_REFRESH_MS);
  }

  /* ------------------------------------------------------------------------
   * PT-15 §4.7: post-turn `naming` frame.
   *
   * `{type:'naming', noteId, title, titleSource, edge:{edgeId,label,source}|null}`
   * arrives after `turn-end`, before `done`. The title is applied locally first
   * (so the node title line and the next detail read never show the stale
   * seed/default title) and the list/graph refresh is debounced — the live turn
   * is still closing and the chat transcript must not be touched.
   * ---------------------------------------------------------------------- */
  function applyNamingEvent(event) {
    if (!event || typeof event !== 'object') return;
    const noteId = String(event.noteId || '');
    const title = String(event.title || '').trim();
    const titleSource = String(event.titleSource || '');
    if (title && titleSource !== 'unchanged' && noteId && noteId === state.notes.activeId) {
      if (state.notes.detail) state.notes.detail.title = title;
      const meta = state.notes.graphMeta && state.notes.graphMeta[noteId];
      if (meta) meta.title = title;
      updateNotesNodeTitle(state.notes.detail || { id: noteId, title: title }, null);
      syncNotesGraphMeta();
    }
    scheduleNamingRefresh();
  }

  /* One debounced refresh per turn: notes list (titles) + graph (node title and
   * the auto-labelled edge). 250ms lets the turn-end frame land first. */
  function scheduleNamingRefresh() {
    if (state.notes.namingTimer) return;
    state.notes.namingTimer = setTimeout(function () {
      state.notes.namingTimer = 0;
      if (state.destroyed || state.authFailed) return;
      void loadNotes();
      refreshNotesGraph();
      if (state.sidebarPanel === 'graph') void loadGraph();
    }, 250);
  }

  function appendChatElement(element) {
    if (!els.notesChatLog) return element;
    els.notesChatLog.appendChild(element);
    scrollNotesChat();
    return element;
  }

  function removeChatElement(element) {
    if (element && element.parentNode) element.parentNode.removeChild(element);
  }

  function scrollNotesChat() {
    if (!els.notesChatLog) return;
    els.notesChatLog.scrollTop = els.notesChatLog.scrollHeight;
  }

  /* ==========================================================================
   * PT-10 §4: per-turn briefing card (task briefing + collapsed process list).
   *
   * One constructor set is shared by the live NDJSON stream (applyStreamEvent)
   * and the history transcript (renderTranscript):
   *   - each turn renders at most one div.note-brief; the head is always
   *     visible and the merged process events live in a collapsed toggle
   *   - reasoning -> one throttled "approach" line (never the full chain)
   *   - tool-call/tool-result -> one merged event line (no second row)
   *   - todo-write -> one deduplicated plan event line + the todo dock
   *   - assistant replies stay visible bubbles (citations clickable)
   *   - present tool -> "files this turn" cards after the reply
   * Every model/user string is assigned with textContent (never innerHTML).
   * ========================================================================== */

  var NOTE_TOOL_DEFS = {
    read: { zh: '读取', en: 'Read', icon: '📖' },
    read_image: { zh: '读取图片', en: 'Read image', icon: '🖼' },
    write: { zh: '写入', en: 'Write', icon: '✏️' },
    edit: { zh: '编辑', en: 'Edit', icon: '✏️' },
    apply_patch: { zh: '应用补丁', en: 'Apply patch', icon: '✏️' },
    pwsh: { zh: '运行命令', en: 'Run command', icon: '⌨' },
    bash: { zh: '运行命令', en: 'Run command', icon: '⌨' },
    grep: { zh: '搜索文件内容', en: 'Search contents', icon: '🔍' },
    glob: { zh: '查找文件', en: 'Find files', icon: '🔍' },
    web_search: { zh: '网页搜索', en: 'Web search', icon: '🌐' },
    web_fetch: { zh: '网页获取', en: 'Web fetch', icon: '🌐' },
    graph_query: { zh: '查询图', en: 'Query graph', icon: '🕸' },
    graph_patch: { zh: '更新图', en: 'Update graph', icon: '🕸' },
    evidence_add: { zh: '添加证据', en: 'Add evidence', icon: '📌' },
    evidence_query: { zh: '查询证据', en: 'Query evidence', icon: '📌' },
    evidence_link: { zh: '关联证据', en: 'Link evidence', icon: '📌' },
    todo_write: { zh: '更新任务清单', en: 'Update tasks', icon: '☑' },
    present: { zh: '交付文件', en: 'Present files', icon: '📎' },
    ask_user_question: { zh: '提问', en: 'Ask', icon: '❓' },
    skill: { zh: '加载技能', en: 'Load skill', icon: '🧩' },
    tool_result: { zh: '工具结果', en: 'Tool result', icon: '↩' },
    subagent: { zh: '创建子智能体', en: 'Spawn subagent', icon: '🧑‍💻' },
    send_message: { zh: '发送消息', en: 'Send message', icon: '✉️' },
    wait_agent: { zh: '等待子智能体', en: 'Wait for subagent', icon: '⏳' },
  };
  var NOTE_TOOL_GENERIC = { zh: '工具调用', en: 'Tool call', icon: '⚙' };
  var NOTE_TOOL_SUMMARY_KEYS = {
    read: ['file_path', 'path', 'url'],
    read_image: ['path', 'file_path'],
    write: ['file_path', 'path'],
    edit: ['file_path', 'path'],
    apply_patch: ['file_path', 'path', 'patch'],
    pwsh: ['description', 'command'],
    bash: ['description', 'command'],
    grep: ['pattern', 'path'],
    glob: ['pattern'],
    web_search: ['queries', 'query'],
    web_fetch: ['url', 'uri'],
    graph_query: ['kind', 'id', 'title', 'query'],
    evidence_add: ['title', 'quote', 'text'],
    evidence_query: ['query', 'kind'],
    evidence_link: ['from', 'to'],
    ask_user_question: ['question'],
    skill: ['skill', 'id', 'name'],
  };
  function noteEl(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = String(text);
    return element;
  }

  function noteFirstLine(value) {
    const text = String(value == null ? '' : value);
    const index = text.indexOf('\n');
    return (index >= 0 ? text.slice(0, index) : text).trim();
  }

  function noteClip(value, max) {
    const text = String(value == null ? '' : value);
    const limit = Number(max) || 160;
    return text.length > limit ? text.slice(0, Math.max(1, limit - 1)) + '…' : text;
  }

  function noteReplaceDoubleStars(value) {
    return String(value == null ? '' : value).replace(/\*\*/g, '');
  }

  function noteStripSignature(value) {
    return String(value == null ? '' : value)
      .replace(/<signature>[\s\S]*?<\/signature>/gi, '')
      .replace(/<\/?signature>/gi, '')
      .trim();
  }

  function noteLastParagraphFirstLine(value) {
    const paragraphs = String(value == null ? '' : value).split(/\n\s*\n/);
    for (let index = paragraphs.length - 1; index >= 0; index -= 1) {
      const line = noteFirstLine(paragraphs[index]);
      if (line) return line;
    }
    return '';
  }

  function noteParseArguments(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return { ok: false, value: null, text: '' };
    try {
      return { ok: true, value: JSON.parse(text), text: text };
    } catch (_) {
      // E12: truncated/streaming arguments stay raw and never throw.
      return { ok: false, value: null, text: text };
    }
  }

  function noteFirstString(value, depth) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value !== 'object' || (depth || 0) > 3) return '';
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const found = noteFirstString(value[index], (depth || 0) + 1);
        if (found) return found;
      }
      return '';
    }
    const keys = Object.keys(value);
    for (let index = 0; index < keys.length; index += 1) {
      const found = noteFirstString(value[keys[index]], (depth || 0) + 1);
      if (found) return found;
    }
    return '';
  }

  function noteToolDef(name) {
    return NOTE_TOOL_DEFS[String(name == null ? '' : name)] || null;
  }

  function noteToolTitle(name) {
    const def = noteToolDef(name);
    const fallback = UI_LANG === 'en' ? NOTE_TOOL_GENERIC.en : NOTE_TOOL_GENERIC.zh;
    return def ? (UI_LANG === 'en' ? def.en : def.zh) : fallback;
  }

  function noteToolIcon(name) {
    const def = noteToolDef(name);
    return def ? def.icon : NOTE_TOOL_GENERIC.icon;
  }

  function notePresentFiles(parsed) {
    const args = parsed && parsed.ok ? parsed.value : null;
    const files = args && Array.isArray(args.files) ? args.files : [];
    const result = [];
    const seen = Object.create(null);
    files.forEach(function (entry) {
      if (!entry || typeof entry !== 'object') return;
      const filePath = String(entry.path || entry.file || entry.file_path || '').trim();
      if (!filePath || seen[filePath]) return;
      seen[filePath] = true;
      result.push({
        path: filePath,
        description: String(entry.description || entry.desc || '').trim(),
      });
    });
    return result;
  }

  function noteBasename(filePath) {
    const text = String(filePath == null ? '' : filePath).replace(/[\\/]+$/, '');
    const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
    return index >= 0 ? text.slice(index + 1) : text;
  }

  function normalizeTodoList(value) {
    if (!Array.isArray(value)) return [];
    const result = [];
    value.forEach(function (entry) {
      if (!entry || typeof entry !== 'object') return;
      const content = String(entry.content == null ? '' : entry.content).trim();
      if (!content) return;
      const status = entry.status === 'completed' || entry.status === 'in_progress'
        ? entry.status
        : 'pending';
      result.push({ content: content, status: status });
    });
    return result;
  }

  function noteTodoCounts(todos) {
    const counts = { pending: 0, in_progress: 0, completed: 0 };
    (todos || []).forEach(function (item) {
      if (item && counts[item.status] !== undefined) counts[item.status] += 1;
    });
    return counts;
  }

  function noteActiveTodoText(todos) {
    const list = Array.isArray(todos) ? todos : [];
    for (let index = 0; index < list.length; index += 1) {
      if (list[index] && list[index].status === 'in_progress') return String(list[index].content || '');
    }
    return '';
  }

  function noteTodoSummaryText(todos) {
    const list = Array.isArray(todos) ? todos : [];
    if (!list.length) return '';
    const counts = noteTodoCounts(list);
    const done = UI_LANG === 'en'
      ? counts.completed + '/' + list.length + ' done'
      : counts.completed + '/' + list.length + ' 已完成';
    const active = noteActiveTodoText(list);
    return active ? done + ' · ' + noteClip(active, 100) : done;
  }

  function noteTodoArgs(parsed) {
    const args = parsed && parsed.ok ? parsed.value : null;
    if (!args || !Array.isArray(args.todos)) return null;
    return normalizeTodoList(args.todos);
  }

  function noteDurationText(ms) {
    const seconds = Math.max(1, Math.round((Number(ms) || 0) / 1000));
    if (seconds < 60) return UI_LANG === 'en' ? seconds + 's' : seconds + ' 秒';
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return UI_LANG === 'en' ? minutes + 'm ' + rest + 's' : minutes + ' 分 ' + rest + ' 秒';
  }

  function noteToolSummary(name, parsed) {
    const wire = String(name == null ? '' : name);
    if (wire === 'present') {
      const files = notePresentFiles(parsed);
      return files.length ? files.map(function (file) { return noteBasename(file.path); }).join(', ') : t('notePresentPreparing');
    }
    if (wire === 'todo_write') {
      const todos = noteTodoArgs(parsed);
      return todos ? noteTodoSummaryText(todos) : '';
    }
    if (wire === 'graph_patch') {
      const args = parsed && parsed.ok ? parsed.value : null;
      const ops = args && Array.isArray(args.ops) ? args.ops : [];
      if (!ops.length) return '';
      const first = ops[0] && (ops[0].op || ops[0].kind || '');
      const countText = UI_LANG === 'en' ? ops.length + ' op(s)' : ops.length + ' 个操作';
      return first ? countText + ' · ' + first : countText;
    }
    if (wire === 'evidence_link') {
      const args = parsed && parsed.ok ? parsed.value : null;
      const from = args && (args.from || args.fromId || '');
      const to = args && (args.to || args.toId || '');
      if (from && to) return noteClip(from + ' → ' + to, 120);
    }
    const args = parsed && parsed.ok ? parsed.value : null;
    let chosen = '';
    if (args && typeof args === 'object') {
      const keys = NOTE_TOOL_SUMMARY_KEYS[wire] || [];
      for (let index = 0; index < keys.length; index += 1) {
        const value = args[keys[index]];
        const found = Array.isArray(value) ? value.join(', ') : noteFirstString(value, 0);
        if (found) { chosen = found; break; }
      }
      if (!chosen) chosen = noteFirstString(args, 0);
      if (wire === 'write' || wire === 'edit') {
        const content = typeof args.content === 'string' ? args.content : (typeof args.new_string === 'string' ? args.new_string : '');
        if (chosen && content) {
          const kb = Math.max(1, Math.round(content.length / 1024));
          chosen += ' · ' + kb + ' KB';
        }
      }
    } else {
      // E12: invalid JSON -> first line of the raw argument text, never the blob.
      chosen = parsed && parsed.text ? noteFirstLine(parsed.text) : '';
    }
    const line = noteClip(noteReplaceDoubleStars(chosen), 160);
    if (wire && !noteToolDef(wire)) {
      return line ? wire + ' · ' + line : wire;
    }
    return line;
  }

  /* ---- disclosure plumbing ------------------------------------------------ */

  function applyDisclosure(button, body, toggle, expanded) {
    if (button) button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    if (body) body.hidden = !expanded;
    if (toggle) toggle.textContent = expanded ? '▾' : '▸';
  }

  /* ---- PT-10 §4: briefing card (shared by the live stream + history) ------ */

  var noteBriefSeq = 0;

  function noteBriefBodyId() {
    noteBriefSeq += 1;
    return 'wb-note-brief-body-' + noteBriefSeq;
  }

  function noteBriefVisualState(status) {
    if (status === 'done') return 'done';
    if (status === 'stopped') return 'stopped';
    return 'failed';
  }

  function noteBriefStatusText(status) {
    switch (status) {
      case 'done': return t('noteBriefDone');
      case 'stopped': return t('noteBriefStopped');
      case 'failed': return t('noteBriefFailed');
      case 'interrupted': return t('noteBriefInterrupted');
      case 'timeout': return t('noteBriefTimeout');
      case 'max-tokens': return t('noteBriefMaxTokens');
      default: return t('noteBriefStopped');
    }
  }

  /* §4.1: right-hand meta = elapsed (when known) + tool steps (omitted at 0). */
  function noteBriefMetaText(elapsedMs, toolCount) {
    const parts = [];
    if (elapsedMs !== null && elapsedMs !== undefined && elapsedMs !== '' && Number.isFinite(Number(elapsedMs))) {
      parts.push(tVar('noteBriefElapsed', { d: noteDurationText(elapsedMs) }));
    }
    const steps = Math.max(0, Math.floor(Number(toolCount) || 0));
    if (steps > 0) parts.push(tVar('noteBriefStepCount', { n: steps }));
    return parts.join(' · ');
  }

  /* §4.4: tool-call -> one running event line (icon + title · argument summary). */
  function noteBriefEventFromToolCall(name, parsed) {
    const wire = String(name == null ? '' : name);
    const summary = noteToolSummary(wire, parsed);
    return {
      icon: noteToolIcon(wire),
      text: noteToolTitle(wire) + (summary ? ' · ' + summary : ''),
      meta: t('noteBriefRunning'),
      state: 'running',
    };
  }

  function noteBriefResultText(result) {
    let text = String((result && result.text) != null ? result.text : '');
    const error = result && result.error;
    if (!text && error && typeof error === 'object') {
      text = [error.code, error.reason, error.message].filter(Boolean).join(': ');
    }
    return text;
  }

  function noteBriefApplyResult(spec, result) {
    const text = noteBriefResultText(result);
    const isError = Boolean(result && result.isError);
    if (text) spec.title = noteClip(text, 2000);
    if (isError) {
      spec.meta = tVar('noteBriefToolFail', { text: noteClip(noteFirstLine(text) || t('noteBriefFailed'), 80) });
      spec.state = 'failed';
    } else {
      spec.meta = t('noteBriefDone');
      spec.state = 'done';
    }
    return spec;
  }

  /* §4.4: tool-result -> in-place meta/title update (never a second row). */
  function noteBriefEventFromToolResult(name, parsed, result) {
    const wire = String(name == null ? '' : name);
    const summary = noteToolSummary(wire, parsed);
    const spec = {
      icon: noteToolIcon(wire),
      text: noteToolTitle(wire) + (summary ? ' · ' + summary : ''),
      meta: t('noteBriefDone'),
      state: 'done',
    };
    return noteBriefApplyResult(spec, result);
  }

  /* §4.4: todo snapshots are deduplicated by their serialized content. */
  function noteBriefPlanKey(todos) {
    const list = Array.isArray(todos) ? todos : [];
    return JSON.stringify(list.map(function (item) {
      return [String(item && item.content != null ? item.content : ''), String((item && item.status) || '')];
    }));
  }

  function noteBriefFirstPendingText(todos) {
    const list = Array.isArray(todos) ? todos : [];
    for (let index = 0; index < list.length; index += 1) {
      if (list[index] && list[index].status === 'pending') return String(list[index].content || '');
    }
    return '';
  }

  /* §4.3: first pending todo after the in-progress one (or the first pending). */
  function noteBriefNextLine(todos) {
    const list = Array.isArray(todos) ? todos : [];
    if (!list.length) return '';
    let active = -1;
    for (let index = 0; index < list.length; index += 1) {
      if (list[index] && list[index].status === 'in_progress') { active = index; break; }
    }
    let next = '';
    let index = active + 1;
    for (; index < list.length; index += 1) {
      if (list[index] && list[index].status === 'pending') { next = String(list[index].content || ''); break; }
    }
    if (!next) {
      for (index = 0; index < list.length; index += 1) {
        if (list[index] && list[index].status === 'pending') { next = String(list[index].content || ''); break; }
      }
    }
    return next
      ? tVar('noteBriefNext', { text: noteClip(next, 100) })
      : tVar('noteBriefNext', { text: t('noteBriefPlanDone') });
  }

  /* §4.4: one plan event line per distinct todo snapshot. */
  function noteBriefEventFromPlan(todos) {
    const list = Array.isArray(todos) ? todos : [];
    const counts = noteTodoCounts(list);
    const current = noteActiveTodoText(list) || noteBriefFirstPendingText(list);
    let text = tVar('noteBriefPlanEvent', { done: counts.completed, total: list.length });
    if (current) text += ' · ' + tVar('noteBriefCurrent', { text: noteClip(current, 100) });
    return { icon: '☑', text: text, meta: t('noteBriefDone'), state: 'done' };
  }

  function noteBriefEventFromError(message) {
    return {
      icon: '!',
      text: noteClip(String(message == null ? '' : message) || t('noteBriefFailed'), 160),
      meta: '',
      state: 'failed',
    };
  }

  /* §4.1-§4.4: one card per turn. Head always visible; events live inside the
   * default-collapsed body. The toggle is a real <button> with aria-expanded /
   * aria-controls and is hidden (no empty dropdown) while there are no events. */
  function createNoteBriefing(options) {
    const opts = options || {};
    const wrap = noteEl('div', 'note-brief');
    wrap.dataset.state = 'running';
    const head = noteEl('div', 'note-brief-head');
    const stateIcon = noteEl('span', 'note-brief-state-icon', '◐');
    stateIcon.setAttribute('aria-hidden', 'true');
    const label = noteEl('span', 'note-brief-label', t('noteBriefTitle'));
    // The 1s elapsed meta is intentionally outside the polite live region.
    const mainEl = noteEl('span', 'note-brief-main', t('noteBriefWaiting'));
    mainEl.setAttribute('aria-live', 'polite');
    const metaEl = noteEl('span', 'note-brief-meta', '');
    metaEl.setAttribute('aria-live', 'off');
    const toggleEl = document.createElement('button');
    toggleEl.type = 'button';
    toggleEl.className = 'note-brief-toggle';
    toggleEl.hidden = true;
    toggleEl.setAttribute('aria-live', 'off');
    const toggleCaret = noteEl('span', 'note-brief-toggle-caret', '▸');
    toggleCaret.setAttribute('aria-hidden', 'true');
    const toggleText = noteEl('span', 'note-brief-toggle-text', '');
    toggleEl.appendChild(toggleCaret);
    toggleEl.appendChild(toggleText);
    head.appendChild(stateIcon);
    head.appendChild(label);
    head.appendChild(mainEl);
    head.appendChild(metaEl);
    head.appendChild(toggleEl);
    const lineIdea = noteEl('div', 'note-brief-line note-brief-idea', '');
    lineIdea.hidden = true;
    const lineNext = noteEl('div', 'note-brief-line note-brief-next', '');
    lineNext.hidden = true;
    const bodyEl = noteEl('div', 'note-brief-body', '');
    bodyEl.hidden = true;
    bodyEl.id = noteBriefBodyId();
    wrap.appendChild(head);
    wrap.appendChild(lineIdea);
    wrap.appendChild(lineNext);
    const record = {
      el: wrap,
      head: head,
      stateIcon: stateIcon,
      mainEl: mainEl,
      metaEl: metaEl,
      toggleEl: toggleEl,
      toggleText: toggleText,
      lineIdea: lineIdea,
      lineNext: lineNext,
      bodyEl: bodyEl,
      mode: opts.mode === 'history' ? 'history' : 'live',
      state: 'running',
      finished: false,
      expanded: false,
      events: [],
    };
    record.setHead = function (state, mainText, metaText) {
      if (state) {
        record.state = state;
        wrap.dataset.state = state;
        stateIcon.textContent = state === 'done' ? '✓' : (state === 'stopped' ? '■' : (state === 'failed' ? '!' : '◐'));
      }
      setText(mainEl, mainText);
      mainEl.title = String(mainText == null ? '' : mainText);
      setText(metaEl, metaText);
    };
    record.setMeta = function (metaText) { setText(metaEl, metaText); };
    record.setIdea = function (text) {
      const value = String(text == null ? '' : text);
      lineIdea.hidden = !value;
      lineIdea.textContent = value ? tVar('noteBriefIdea', { text: value }) : '';
      lineIdea.title = lineIdea.textContent;
    };
    record.setNext = function (text) {
      const value = String(text == null ? '' : text);
      lineNext.hidden = !value;
      lineNext.textContent = value;
      lineNext.title = value;
    };
    record.applyEventCount = function () {
      const total = record.events.length;
      toggleText.textContent = tVar('noteBriefEvents', { n: total });
      toggleEl.hidden = total === 0;
      if (!total) {
        toggleEl.removeAttribute('aria-expanded');
        toggleEl.removeAttribute('aria-controls');
        record.expanded = false;
        bodyEl.hidden = true;
        return;
      }
      toggleEl.setAttribute('aria-expanded', record.expanded ? 'true' : 'false');
      toggleEl.setAttribute('aria-controls', bodyEl.id);
    };
    record.setExpanded = function (expanded) {
      const canExpand = record.events.length > 0;
      record.expanded = Boolean(expanded) && canExpand;
      bodyEl.hidden = !record.expanded;
      toggleCaret.textContent = record.expanded ? '▾' : '▸';
      toggleEl.title = record.expanded ? t('noteBriefExpanded') : t('noteBriefCollapsed');
      toggleEl.setAttribute('aria-label', toggleEl.title);
      if (canExpand) toggleEl.setAttribute('aria-expanded', record.expanded ? 'true' : 'false');
      else toggleEl.removeAttribute('aria-expanded');
    };
    record.addEvent = function (spec) {
      const item = spec || {};
      const row = noteEl('div', 'note-brief-event');
      row.dataset.state = item.state || 'done';
      const icon = noteEl('span', 'note-brief-event-icon', item.icon || '•');
      icon.setAttribute('aria-hidden', 'true');
      const textEl = noteEl('span', 'note-brief-event-text', item.text || '');
      const eventMetaEl = noteEl('span', 'note-brief-event-meta', item.meta || '');
      row.appendChild(icon);
      row.appendChild(textEl);
      row.appendChild(eventMetaEl);
      const titleText = String(item.title || item.text || '');
      row.title = titleText;
      textEl.title = titleText;
      const handle = {
        row: row,
        textEl: textEl,
        metaEl: eventMetaEl,
        setMeta: function (value, state) {
          eventMetaEl.textContent = String(value == null ? '' : value);
          if (state) row.dataset.state = state;
        },
        setTitle: function (value) {
          const full = String(value == null ? '' : value);
          if (!full) return;
          row.title = full;
          textEl.title = full;
        },
      };
      if (!bodyEl.parentNode) wrap.appendChild(bodyEl);
      bodyEl.appendChild(row);
      record.events.push(handle);
      record.applyEventCount();
      return handle;
    };
    record.applyResult = function (handle, result) {
      if (!handle) return;
      const spec = { meta: '', title: '' };
      noteBriefApplyResult(spec, result);
      handle.setMeta(spec.meta, spec.state);
      if (spec.title) handle.setTitle(spec.title);
    };
    record.finish = function (status, elapsedMs, toolCount) {
      record.finished = true;
      const visual = noteBriefVisualState(status);
      record.setHead(visual, noteBriefStatusText(status), noteBriefMetaText(elapsedMs, toolCount));
      record.setNext('');
      // §4.4: failures/interruptions/timeouts auto-expand; done/stopped collapse.
      record.setExpanded(visual === 'failed');
    };
    toggleEl.addEventListener('click', function () {
      if (!record.events.length) return;
      record.setExpanded(!record.expanded);
    });
    record.setHead('running', t('noteBriefWaiting'), '');
    record.applyEventCount();
    record.setExpanded(false);
    return record;
  }

  /* ---- replies / user / notices ------------------------------------------- */

  function createNoteReplyRow() {
    const el = noteEl('div', 'note-msg assistant note-reply');
    el.setAttribute('data-role', 'assistant');
    return { el: el, text: '' };
  }

  function renderNoteReplyText(record, text) {
    if (!record || !record.el) return;
    const value = String(text == null ? '' : text);
    record.text = value;
    record.el.textContent = '';
    if (!value.trim()) return;
    appendRichNoteText(record.el, value);
  }

  /* PT-15 §4.6: assistant text is rendered through DOM nodes only — links and
   * reference chips are built element by element, never innerHTML, so model
   * output can never inject markup. Text nodes keep the bubble's pre-wrap. */
  function renderNoteLink(token) {
    const anchor = document.createElement('a');
    anchor.className = 'note-link';
    anchor.href = String(token.url || '');
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = token.label ? String(token.label) : String(token.url || '');
    anchor.title = String(token.url || '');
    return anchor;
  }

  function noteRefLabel(token) {
    const value = String(token.value || '');
    if (token.ref === 'evidence') {
      return '[' + t('noteRefEvidence') + ' ' + value.slice(0, 11) + (value.length > 11 ? '…' : '') + ']';
    }
    if (token.ref === 'block') return '▣ ' + t('noteRefBlock') + ' ' + value.slice(0, 14) + (value.length > 14 ? '…' : '');
    if (token.ref === 'file') return '📄 ' + (noteBasename(value) || value);
    if (token.ref === 'note') return '💬 ' + t('noteRefNote') + ' ' + value.slice(0, 14) + (value.length > 14 ? '…' : '');
    return token.raw || value;
  }

  function renderNoteRefChip(token) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'note-ref';
    button.dataset.ref = String(token.ref || '');
    button.dataset.value = String(token.value || '');
    button.textContent = noteRefLabel(token);
    button.title = token.raw || String(token.value || '');
    button.addEventListener('click', function () { void openNoteRef(token); });
    return button;
  }

  function appendRichNoteText(container, value) {
    const source = String(value == null ? '' : value);
    const refs = notesRefs();
    if (!refs || typeof refs.parseReferences !== 'function') {
      container.textContent = source;
      return;
    }
    let tokens = [];
    try {
      tokens = refs.parseReferences(source);
    } catch (_) {
      container.textContent = source;
      return;
    }
    tokens.forEach(function (token) {
      if (!token || !token.type) return;
      if (token.type === 'text') {
        container.appendChild(document.createTextNode(String(token.text || '')));
        return;
      }
      if (token.type === 'link') {
        container.appendChild(renderNoteLink(token));
        return;
      }
      if (token.type === 'ref') container.appendChild(renderNoteRefChip(token));
    });
  }

  /* ---------------------------------------------------------- reference jumps */

  /** [[note:<id>]] — switch the notes pane to that node. */
  async function openNoteRefById(noteId) {
    const id = String(noteId || '').trim();
    if (!id) return;
    setFilesPaneVisible(true);
    setSidebarPanel('notes');
    if (noteDeletedInMeta(id)) {
      addNoteNotice('warn', t('notesNodeDeleted'));
      return;
    }
    await openNote(id);
  }

  /** [ev:<id>] — open the evidence tab and select that entry. */
  async function openEvidenceRefById(evidenceId) {
    const id = String(evidenceId || '').trim();
    if (!id) return;
    await openEvidenceTab(id);
  }

  /** [[block:<id>]] — expand the compare view (if needed) and jump to the block. */
  async function focusArticleBlock(blockId) {
    const id = String(blockId || '').trim();
    if (!id) return;
    if (!readerDataReady() || isTranslating()) {
      showNotice(t('noteRefNoArticle'), 'warn');
      return;
    }
    if (!state.compare) {
      state.compare = true;
      syncCompareUi();
      queueViewerSave({ compare: true });
    }
    if (!compareModelV2() && !state.compareFallback && !state.compareError) await loadCompareModel();
    syncFrame();
    if (!compareActive() || !window.PTCompare || typeof window.PTCompare.focusBlock !== 'function') {
      showNotice(t('noteRefNoArticle'), 'warn');
      return;
    }
    let found = false;
    try { found = window.PTCompare.focusBlock(id); } catch (_) { found = false; }
    if (!found) {
      copyTextToClipboard(id);
      addNoteNotice('warn', tVar('noteRefBlockMissing', { id: id }));
    }
  }

  /** [[file:<path>]] / present card — preview inside the window or copy the path. */
  async function openFileRefByPath(filePath) {
    const path = String(filePath || '').trim();
    if (!path) return;
    const info = presentFileInfo({ path: path });
    if (!info.resolved || info.resolved.mode !== 'preview') {
      copyTextToClipboard(path);
      addNoteNotice('warn', t('noteFilesCopyFallback'));
      return;
    }
    openDocFilePreview({
      name: noteBasename(path) || path,
      path: info.resolved.relative,
      url: info.resolved.url,
      kind: info.kind.kind,
    });
  }

  async function openNoteRef(token) {
    if (!token) return;
    const value = String(token.value || '').trim();
    if (!value) return;
    try {
      if (token.ref === 'evidence') return await openEvidenceRefById(value);
      if (token.ref === 'block') return await focusArticleBlock(value);
      if (token.ref === 'file') return await openFileRefByPath(value);
      if (token.ref === 'note') return await openNoteRefById(value);
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
    }
  }

  /* --------------------------------------------------- preview overlay (modal) */

  function presentFileInfo(file) {
    const refs = notesRefs();
    const path = file && file.path ? String(file.path) : '';
    const workspace = state.doc
      ? String(state.doc.workspace || state.doc.dir || state.doc.directory || '')
      : '';
    const resolved = refs && typeof refs.resolveDocFilePath === 'function'
      ? refs.resolveDocFilePath(path, {
        docId: state.docId,
        rootId: state.notes.activeRootId,
        workspace: workspace,
        apiBase: API,
      })
      : null;
    const kind = refs && typeof refs.classifyFileType === 'function'
      ? refs.classifyFileType(path)
      : { kind: 'download' };
    return { path: path, resolved: resolved, kind: kind };
  }

  function closeNotePreview() {
    if (!els.notePreview) return;
    els.notePreview.dataset.open = 'false';
    els.notePreview.hidden = true;
    els.notePreview.textContent = '';
  }

  function openDocFilePreview(options) {
    const host = els.notePreview;
    if (!host) return;
    const opts = options || {};
    host.textContent = '';
    host.dataset.open = 'true';
    host.hidden = false;
    const dialog = document.createElement('div');
    dialog.className = 'note-preview-dialog';
    const head = document.createElement('div');
    head.className = 'note-preview-head';
    const title = noteEl('span', 'note-preview-title', opts.name || t('notePreviewTitle'));
    title.title = opts.name || '';
    const pathText = noteEl('span', 'note-preview-path', opts.path || '');
    pathText.title = opts.path || '';
    head.appendChild(title);
    head.appendChild(pathText);
    const openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.className = 'pane-btn';
    openButton.textContent = t('notePreviewOpenTab');
    openButton.addEventListener('click', function () {
      if (!opts.url) return;
      try { window.open(opts.url, '_blank', 'noopener'); } catch (_) { /* blocked */ }
    });
    const pathButton = document.createElement('button');
    pathButton.type = 'button';
    pathButton.className = 'pane-btn';
    pathButton.textContent = t('notePreviewCopyPath');
    pathButton.addEventListener('click', function () { copyTextToClipboard(opts.path || opts.url || ''); });
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'pane-btn';
    closeButton.textContent = t('notePreviewClose');
    closeButton.addEventListener('click', function () { closeNotePreview(); });
    head.appendChild(openButton);
    head.appendChild(pathButton);
    head.appendChild(closeButton);
    const body = document.createElement('div');
    body.className = 'note-preview-body';
    dialog.appendChild(head);
    dialog.appendChild(body);
    host.appendChild(dialog);
    // PT-19 §5.3: file memory has no content URL of its own; render the Host
    // text preview directly instead of re-fetching a file route.
    if (opts.text !== undefined && opts.text !== null) {
      const pre = document.createElement('pre');
      pre.className = 'note-preview-text';
      pre.textContent = String(opts.text);
      body.appendChild(pre);
      if (opts.message) body.appendChild(noteEl('div', 'note-preview-message', opts.message));
      return;
    }
    const kind = String(opts.kind || 'download');
    if (kind === 'image') {
      const img = document.createElement('img');
      img.src = String(opts.url || '');
      img.alt = opts.name || '';
      body.appendChild(img);
      return;
    }
    if (kind === 'pdf') {
      const frame = document.createElement('iframe');
      frame.src = String(opts.url || '');
      frame.title = opts.name || t('notePreviewTitle');
      body.appendChild(frame);
      return;
    }
    if (kind === 'html') {
      // sandbox="" blocks scripts and same-origin access: model-generated HTML
      // is previewed as inert content only.
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', '');
      frame.src = String(opts.url || '');
      frame.title = opts.name || t('notePreviewTitle');
      body.appendChild(frame);
      return;
    }
    if (kind === 'text') {
      body.appendChild(noteEl('div', 'note-preview-message', t('notePreviewLoading')));
      loadTextPreview(opts.url, body);
      return;
    }
    // Binary/unknown: honest download fallback (Host `download=1` route). File
    // memory entries carry their own explanation (binary + file-tool hint).
    body.appendChild(noteEl('div', 'note-preview-message', opts.message || t('notePreviewBinary')));
    if (opts.url) {
      const link = document.createElement('a');
      link.className = 'note-preview-download';
      link.href = String(opts.url) + (String(opts.url).indexOf('?') >= 0 ? '&' : '?') + 'download=1';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = t('notePreviewDownload');
      body.appendChild(link);
    }
  }

  async function loadTextPreview(url, body) {
    if (!url || !body) return;
    try {
      const response = await fetch(String(url), { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      body.textContent = '';
      const pre = document.createElement('pre');
      pre.className = 'note-preview-text';
      // Bound the DOM text; the Host route returns the whole file, a huge preview
      // must not freeze the window.
      pre.textContent = text.length > 400000 ? text.slice(0, 400000) + '\n…' : text;
      body.appendChild(pre);
    } catch (error) {
      body.textContent = '';
      body.appendChild(noteEl('div', 'note-preview-message', t('notePreviewFailed') + ' · ' + String((error && error.message) || error)));
    }
  }

  function addNoteUserRow(text, attachments) {
    const row = noteEl('div', 'note-msg user note-user');
    row.setAttribute('data-role', 'user');
    row.appendChild(document.createTextNode(String(text == null ? '' : text)));
    // PT-15 §4.6: the turn's attachments (names only, the host injects the real
    // files through [attachments-context] and the transcript is never rewritten).
    const names = (Array.isArray(attachments) ? attachments : []).filter(Boolean);
    if (names.length) {
      const files = noteEl('div', 'note-user-files');
      names.forEach(function (name) {
        const chip = noteEl('span', 'note-attach-chip', '');
        chip.dataset.status = 'ready';
        chip.appendChild(noteEl('span', 'note-attach-icon', '📎'));
        chip.appendChild(noteEl('span', 'note-attach-name', String(name)));
        files.appendChild(chip);
      });
      row.appendChild(files);
    }
    appendChatElement(row);
    return row;
  }

  function addNoteNotice(kind, text) {
    const row = noteEl('div', 'note-notice');
    row.dataset.kind = kind || 'info';
    row.textContent = String(text == null ? '' : text);
    if (kind === 'error') row.setAttribute('role', 'alert');
    appendChatElement(row);
    return row;
  }

  /* ---- skill-context chip (one collapsed line) ---------------------------- */

  function addSkillContextChip(event) {
    const skills = Array.isArray(event.skills) ? event.skills : [];
    const text = String(event.text || '');
    let chars = Number(event.chars);
    if (!Number.isFinite(chars) || chars <= 0) {
      if (event.budget && Number.isFinite(Number(event.budget.usedChars))) chars = Number(event.budget.usedChars);
      else if (skills.length) chars = skills.reduce(function (sum, item) { return sum + (Number(item && item.chars) || 0); }, 0);
      else chars = text.length;
    }
    const modeLabel = event.mode === 'code' ? t('notesModeCode') : t('notesModeChat');
    const labelText = skills.length
      ? tVar('noteSkillChip', { n: skills.length, chars: chars, mode: modeLabel })
      : t('noteSkillChipEmpty');
    const chip = noteEl('div', 'note-skill-chip');
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'skill-chip-head';
    head.setAttribute('aria-expanded', 'false');
    head.title = t('skillChipExpand');
    const icon = noteEl('span', 'skill-chip-icon', '🧩');
    icon.setAttribute('aria-hidden', 'true');
    const label = noteEl('span', 'skill-chip-label', labelText);
    label.title = labelText;
    const toggle = noteEl('span', 'skill-chip-toggle', '▸');
    toggle.setAttribute('aria-hidden', 'true');
    head.appendChild(icon);
    head.appendChild(label);
    head.appendChild(toggle);
    const pre = noteEl('pre', 'skill-chip-text', '');
    pre.hidden = true;
    pre.textContent = text || labelText;
    head.addEventListener('click', function () {
      const expanded = head.getAttribute('aria-expanded') !== 'true';
      applyDisclosure(head, pre, toggle, expanded);
      head.title = expanded ? t('skillChipCollapse') : t('skillChipExpand');
    });
    chip.appendChild(head);
    chip.appendChild(pre);
    appendChatElement(chip);
    return chip;
  }

  /* ---- present / files cards ---------------------------------------------- */

  function noteFileKindLabel(filePath) {
    const base = noteBasename(filePath);
    const index = base.lastIndexOf('.');
    if (index > 0 && base.length - index <= 6) return base.slice(index + 1).toUpperCase();
    return t('file');
  }

  function copyTextToClipboard(value) {
    const text = String(value == null ? '' : value);
    const finish = function () { toast(t('noteFilesCopied')); };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(finish, function () { copyTextFallback(text, finish); });
      return;
    }
    copyTextFallback(text, finish);
  }

  function copyTextFallback(value, finish) {
    try {
      const helper = document.createElement('textarea');
      helper.value = String(value == null ? '' : value);
      helper.setAttribute('readonly', 'readonly');
      helper.style.position = 'fixed';
      helper.style.left = '-9999px';
      helper.style.top = '0';
      document.body.appendChild(helper);
      helper.select();
      const copied = document.execCommand('copy');
      helper.remove();
      if (copied) finish();
      else toast(String(value));
    } catch (_) {
      toast(String(value));
    }
  }

  function renderNoteFilesRow(files) {
    const input = Array.isArray(files) ? files : [];
    const seen = Object.create(null);
    const list = [];
    input.forEach(function (file) {
      if (!file || !file.path || seen[file.path]) return;
      seen[file.path] = true;
      list.push(file);
    });
    if (!list.length) return null;
    const row = noteEl('div', 'note-files');
    const head = noteEl('div', 'note-files-head');
    head.appendChild(noteEl('span', 'note-files-title', t('noteFilesTitle')));
    const grid = noteEl('div', 'note-files-grid');
    if (list.length === 1) grid.dataset.single = 'true';
    const collapsed = list.length > 4;
    let more = null;
    if (collapsed) {
      more = document.createElement('button');
      more.type = 'button';
      more.className = 'note-files-more';
      more.setAttribute('aria-expanded', 'false');
      more.textContent = tVar('noteFilesMore', { n: list.length });
      head.appendChild(more);
    }
    list.forEach(function (file, index) {
      const info = presentFileInfo(file);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'note-file-card';
      card.dataset.preview = info.resolved && info.resolved.mode === 'preview' ? 'true' : 'false';
      card.dataset.kind = info.kind.kind;
      card.title = file.path + '\n' + (info.resolved && info.resolved.mode === 'preview'
        ? t('noteFilesOpen')
        : t('noteFilesCopyFallback'));
      card.appendChild(noteEl('span', 'note-file-name', noteBasename(file.path) || file.path));
      card.appendChild(noteEl('span', 'note-file-desc', file.description || noteFileKindLabel(file.path)));
      card.appendChild(noteEl('span', 'note-file-hint', info.resolved && info.resolved.mode === 'preview'
        ? t('noteFilesOpen')
        : t('noteFilesCopyFallback')));
      if (collapsed && index >= 4) card.hidden = true;
      card.addEventListener('click', function () { void openFileRefByPath(file.path); });
      grid.appendChild(card);
    });
    if (more) {
      more.addEventListener('click', function () {
        const expanded = more.getAttribute('aria-expanded') !== 'true';
        more.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        more.textContent = expanded ? t('noteFilesLess') : tVar('noteFilesMore', { n: list.length });
        Array.prototype.forEach.call(grid.children, function (card, index) {
          if (index >= 4) card.hidden = !expanded;
        });
      });
    }
    row.appendChild(head);
    row.appendChild(grid);
    appendChatElement(row);
    return row;
  }

  function renderNoteArtifacts(artifacts) {
    const list = (Array.isArray(artifacts) ? artifacts : []).filter(Boolean);
    if (!list.length) return null;
    const row = noteEl('div', 'note-artifacts');
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'note-artifacts-head';
    head.setAttribute('aria-expanded', 'false');
    head.textContent = tVar('noteArtifactsTitle', { n: list.length });
    const listEl = noteEl('ul', 'note-artifacts-list');
    listEl.hidden = true;
    list.forEach(function (entry) {
      const name = typeof entry === 'string'
        ? entry
        : String((entry && (entry.name || entry.path || entry.title)) || '');
      if (!name) return;
      listEl.appendChild(noteEl('li', '', name));
    });
    head.addEventListener('click', function () {
      const expanded = head.getAttribute('aria-expanded') !== 'true';
      head.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      listEl.hidden = !expanded;
    });
    row.appendChild(head);
    row.appendChild(listEl);
    appendChatElement(row);
    return row;
  }

  /* ---- todo dock (issue 4) ------------------------------------------------ */

  function applyNoteTodoCollapsed() {
    const dock = els.notesTodoDock;
    const head = els.notesTodoHead;
    const list = els.notesTodoList;
    const collapsed = Boolean(state.notes.todoCollapsed);
    if (dock) dock.dataset.collapsed = collapsed ? 'true' : 'false';
    if (head) {
      head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      head.title = collapsed ? t('noteTodoExpand') : t('noteTodoCollapse');
      const caret = head.querySelector('.notes-todo-caret');
      if (caret) caret.textContent = collapsed ? '▸' : '▾';
    }
    if (list) list.hidden = collapsed;
  }

  function renderNoteTodoDock(todos) {
    const list = normalizeTodoList(todos);
    state.notes.todo = list;
    state.notes.todoLoaded = true;
    const dock = els.notesTodoDock;
    const listEl = els.notesTodoList;
    if (dock) dock.hidden = !list.length;
    if (!dock) return;
    if (!list.length) {
      if (listEl) listEl.textContent = '';
      setText(els.notesTodoCounts, '');
      syncLiveBrief();
      return;
    }
    const counts = noteTodoCounts(list);
    const parts = [];
    if (counts.completed) parts.push(tVar('noteTodoDoneCount', { n: counts.completed }));
    if (counts.in_progress) parts.push(tVar('noteTodoActiveCount', { n: counts.in_progress }));
    if (counts.pending) parts.push(tVar('noteTodoPendingCount', { n: counts.pending }));
    setText(els.notesTodoCounts, parts.join(' · '));
    if (listEl) {
      listEl.textContent = '';
      list.forEach(function (item) {
        const row = noteEl('li', 'notes-todo-item');
        row.dataset.status = item.status;
        const statusKey = item.status === 'completed'
          ? 'noteTodoStatusCompleted'
          : (item.status === 'in_progress' ? 'noteTodoStatusInProgress' : 'noteTodoStatusPending');
        const dot = noteEl('span', 'notes-todo-dot', item.status === 'completed' ? '✓' : (item.status === 'in_progress' ? '◐' : '○'));
        dot.setAttribute('role', 'img');
        dot.setAttribute('aria-label', t(statusKey));
        row.appendChild(dot);
        row.appendChild(noteEl('span', 'notes-todo-text', item.content));
        listEl.appendChild(row);
      });
    }
    applyNoteTodoCollapsed();
    syncLiveBrief();
  }

  function clearNoteTodoDock() {
    state.notes.todo = [];
    state.notes.todoLoaded = false;
    if (els.notesTodoDock) els.notesTodoDock.hidden = true;
    if (els.notesTodoList) els.notesTodoList.textContent = '';
    setText(els.notesTodoCounts, '');
    syncLiveBrief();
  }

  function toggleNoteTodoDock() {
    if (!state.notes.todo.length) return;
    state.notes.todoCollapsed = !state.notes.todoCollapsed;
    applyNoteTodoCollapsed();
  }

  /* ---- live briefing host + elapsed timer (PT-10 §4.1/§4.5) ---------------- */

  function stopLiveBriefTimer() {
    if (state.notes.statusTimer) {
      clearInterval(state.notes.statusTimer);
      state.notes.statusTimer = 0;
    }
  }

  function startLiveBriefTimer(live) {
    stopLiveBriefTimer();
    state.notes.statusTimer = setInterval(function () {
      const current = state.notes.live;
      if (!current || current !== live || current.finished || !current.brief) return;
      current.brief.setMeta(noteBriefMetaText(Date.now() - current.startedAt, current.toolCount));
    }, 1000);
  }

  function mountLiveBrief(live) {
    const host = els.notesRunStatus;
    stopLiveBriefTimer();
    if (!host) return;
    host.textContent = '';
    host.hidden = false;
    host.setAttribute('data-kind', 'running');
    host.appendChild(live.brief.el);
    startLiveBriefTimer(live);
  }

  function clearLiveBriefHost() {
    stopLiveBriefTimer();
    const host = els.notesRunStatus;
    if (!host) return;
    host.textContent = '';
    host.hidden = true;
    host.removeAttribute('data-kind');
  }

  function noteBriefLiveMain(live) {
    const active = noteActiveTodoText(live.todos);
    if (active) return tVar('noteBriefCurrent', { text: noteClip(active, 100) });
    let running = null;
    for (let index = live.toolEvents.length - 1; index >= 0; index -= 1) {
      if (!live.toolEvents[index].finished) { running = live.toolEvents[index]; break; }
    }
    if (running) {
      const toolName = noteToolTitle(running.name);
      const summary = noteClip(noteToolSummary(running.name, running.parsed), 80);
      return summary ? tVar('noteBriefCallingWith', { name: toolName, summary: summary }) : tVar('noteBriefCalling', { name: toolName });
    }
    if (live.replyText) return t('noteBriefGenerating');
    if (live.reasoning) return t('noteBriefThinking');
    return t('noteBriefWaiting');
  }

  function refreshLiveBrief(live) {
    const current = live || state.notes.live;
    if (!current || !current.brief || current.finished) return;
    current.brief.setHead('running', noteBriefLiveMain(current), noteBriefMetaText(Date.now() - current.startedAt, current.toolCount));
    current.brief.setIdea(current.ideaText);
    current.brief.setNext(noteBriefNextLine(current.todos));
    // PT-12 §2: mirror the live turn onto the compact graph node (throttled).
    syncNotesGraphLive();
  }

  /* The todo dock calls this after every snapshot (next-step line sync). */
  function syncLiveBrief() {
    const live = state.notes.live;
    if (!live || live.finished || !live.brief) return;
    refreshLiveBrief(live);
  }

  /* ---- turn model: live NDJSON -------------------------------------------- */

  function noteReasonKind(reason) {
    const kind = String((reason && reason.kind) || (typeof reason === 'string' ? reason : '') || '').trim().toLowerCase();
    if (kind === 'completed') return 'completed';
    if (kind === 'aborted' || kind === 'cancelled' || kind === 'canceled') return 'aborted';
    if (kind === 'interrupted') return 'interrupted';
    if (kind === 'timeout' || kind === 'timed-out' || kind === 'timedout') return 'timeout';
    if (kind === 'max-tokens' || kind === 'max_tokens' || kind === 'maxtokens') return 'max-tokens';
    if (kind === 'error' || kind === 'failed') return 'error';
    return '';
  }

  var NOTE_FINAL_STATUS = {
    completed: 'done',
    aborted: 'stopped',
    interrupted: 'interrupted',
    error: 'failed',
    timeout: 'timeout',
    'max-tokens': 'max-tokens',
    '': 'stopped',
  };

  function noteReasonNoticeText(kind, reason) {
    const message = reason && reason.error && (reason.error.message || reason.error.reason)
      ? String(reason.error.message || reason.error.reason)
      : '';
    if (kind === 'error') return message ? t('noteErrorPrefix') + message : t('noteStatusFailed');
    if (kind === 'interrupted') return t('noteStatusInterrupted');
    if (kind === 'timeout') return t('noteStatusTimeout');
    if (kind === 'max-tokens') return t('noteStatusMaxTokens');
    return '';
  }

  function noteBriefFinalStatus(kind) {
    return NOTE_FINAL_STATUS[kind] || 'stopped';
  }

  function createLiveTurn() {
    return {
      startedAt: Date.now(),
      toolCount: 0,
      toolEvents: [],
      toolsByCallId: Object.create(null),
      replies: [],
      curReply: null,
      replyText: '',
      reasoning: '',
      ideaText: '',
      ideaTimer: 0,
      todos: [],
      lastPlanKey: '',
      lastPlanEvent: null,
      files: new Map(),
      brief: null,
      errorEventAdded: false,
      finished: false,
      kind: '',
      aborted: false,
    };
  }

  function ensureLiveTurn() {
    if (!state.notes.live) state.notes.live = createLiveTurn();
    const live = state.notes.live;
    if (!live.brief) {
      live.brief = createNoteBriefing({ mode: 'live' });
      mountLiveBrief(live);
      refreshLiveBrief(live);
    }
    return live;
  }

  function beginLiveTurn(force) {
    const existing = state.notes.live;
    if (!force && existing && !existing.finished) {
      // The host turn-start after the optimistic local start: reuse the same
      // briefing (one card per turn, never a second optimistic + host pair).
      clearNoteTodoDock();
      refreshLiveBrief(existing);
      return existing;
    }
    const live = createLiveTurn();
    state.notes.live = live;
    clearNoteTodoDock();
    ensureLiveTurn();
    // PT-12 §2: a fresh turn starts on the active node immediately (waiting).
    syncNotesGraphLive();
    return live;
  }

  /* §4.4: identical todo snapshots never repeat a line. */
  function livePlanEvent(live, todos) {
    const list = Array.isArray(todos) ? todos : [];
    if (!list.length) return null;
    live.todos = list;
    const key = noteBriefPlanKey(list);
    if (live.lastPlanKey === key && live.lastPlanEvent) return live.lastPlanEvent;
    live.lastPlanKey = key;
    live.lastPlanEvent = live.brief.addEvent(noteBriefEventFromPlan(list));
    return live.lastPlanEvent;
  }

  function updateLiveIdea(live) {
    if (!live || !live.brief) return;
    const line = noteReplaceDoubleStars(noteLastParagraphFirstLine(noteStripSignature(live.reasoning)));
    live.ideaText = line ? noteClip(line, 120) : '';
    live.brief.setIdea(live.ideaText);
  }

  function ensureLiveReply(live) {
    if (!live.curReply) {
      live.curReply = createNoteReplyRow();
      live.replies.push(live.curReply);
      live.replyText = '';
      appendChatElement(live.curReply.el);
    }
    return live.curReply;
  }

  /* §4.2: only the last paragraph's first line ("approach"), <=4 updates/s. */
  function applyLiveReasoning(delta) {
    const live = ensureLiveTurn();
    if (live.finished) return;
    const text = String(delta == null ? '' : delta);
    if (!text) return;
    live.reasoning += text;
    live.curReply = null;
    live.replyText = '';
    if (!live.ideaTimer) {
      updateLiveIdea(live);
      live.ideaTimer = setTimeout(function () {
        live.ideaTimer = 0;
        if (!live.finished) updateLiveIdea(live);
      }, 250);
    }
    refreshLiveBrief(live);
  }

  function applyLiveReply(text, isFinal) {
    const live = ensureLiveTurn();
    if (live.finished) return;
    const value = String(text == null ? '' : text);
    if (isFinal && !value.trim()) return;
    const record = ensureLiveReply(live);
    live.replyText = isFinal ? value : live.replyText + value;
    renderNoteReplyText(record, live.replyText);
    refreshLiveBrief(live);
  }

  function applyLiveToolCall(event) {
    const live = ensureLiveTurn();
    if (live.finished) return;
    const name = String(event.name || 'tool');
    const parsed = noteParseArguments(event.arguments);
    const callId = String(event.callId || '');
    live.toolCount += 1;
    let handle = null;
    if (name === 'todo_write') {
      // H3 fallback: the tool arguments already carry the full plan.
      const todos = noteTodoArgs(parsed);
      if (todos) {
        handle = livePlanEvent(live, todos);
        renderNoteTodoDock(todos);
      }
    }
    if (!handle) handle = live.brief.addEvent(noteBriefEventFromToolCall(name, parsed));
    const info = { callId: callId, name: name, parsed: parsed, handle: handle, finished: false };
    live.toolEvents.push(info);
    if (callId) live.toolsByCallId[callId] = info;
    // PT-08 semantics kept: text that resumes after a tool call starts a new
    // reply bubble instead of growing the previous one.
    live.curReply = null;
    live.replyText = '';
    refreshLiveBrief(live);
  }

  function applyLiveToolResult(event) {
    const live = state.notes.live;
    if (!live || !live.brief || live.finished) return;
    const callId = String(event.callId || '');
    let info = callId ? live.toolsByCallId[callId] : null;
    if (!info) {
      // Defensive pairing: very old frames may omit the callId.
      for (let index = live.toolEvents.length - 1; index >= 0; index -= 1) {
        if (!live.toolEvents[index].finished) { info = live.toolEvents[index]; break; }
      }
    }
    const result = { text: event.text, isError: event.isError, error: event.error };
    if (info) {
      live.brief.applyResult(info.handle, result);
      info.finished = true;
      if (info.name === 'present' && !event.isError) {
        notePresentFiles(info.parsed).forEach(function (file) { live.files.set(file.path, file); });
      }
      if (info.name === 'todo_write') {
        const todos = noteTodoArgs(info.parsed);
        if (todos) {
          live.todos = todos;
          renderNoteTodoDock(todos);
        }
      }
      refreshLiveBrief(live);
      return;
    }
    // E11: a result whose call frame never arrived still degrades to one line.
    live.brief.addEvent(noteBriefEventFromToolResult('tool_result', { ok: false, value: null, text: '' }, result));
    refreshLiveBrief(live);
  }

  function applyLiveTodoWrite(todos) {
    const live = ensureLiveTurn();
    if (live.finished) return;
    const list = normalizeTodoList(todos);
    if (list.length) livePlanEvent(live, list);
    else live.todos = [];
    renderNoteTodoDock(list);
    refreshLiveBrief(live);
  }

  function applyLiveCitations() {
    const live = state.notes.live;
    if (!live || !live.curReply) return;
    renderNoteReplyText(live.curReply, live.replyText);
  }

  /* §4.5: converge the live turn into the chat-log card, then empty the host. */
  function finishLiveTurn(reason, options) {
    const live = state.notes.live;
    if (!live || live.finished) return;
    const opts = options || {};
    live.finished = true;
    const kind = opts.kind || noteReasonKind(reason);
    live.kind = kind;
    const elapsed = Math.max(0, Date.now() - (live.startedAt || Date.now()));
    const toolCount = opts.toolCount != null ? Math.max(0, Number(opts.toolCount) || 0) : live.toolCount;
    live.toolEvents.forEach(function (info) {
      if (info.finished) return;
      info.finished = true;
      info.handle.setMeta(t('noteBriefStopped'), 'stopped');
    });
    if (live.ideaTimer) {
      clearTimeout(live.ideaTimer);
      live.ideaTimer = 0;
    }
    stopLiveBriefTimer();
    if (live.brief) updateLiveIdea(live);
    // A failed turn-end may arrive without an `error` frame; the failure reason
    // still has to be visible, so it becomes the red event line.
    const errorMessage = reason && reason.error ? String(reason.error.message || reason.error.reason || '') : '';
    if (kind === 'error' && !live.errorEventAdded && errorMessage && live.brief) {
      live.brief.addEvent(noteBriefEventFromError(noteReasonNoticeText(kind, reason)));
      live.errorEventAdded = true;
    }
    const status = noteBriefFinalStatus(kind);
    const hasContent = Boolean(live.brief && (live.brief.events.length || live.lastPlanKey));
    // §4.5: completed/stopped turns with nothing to show leave only the reply;
    // failed/interrupted/timeout/max-tokens turns keep the error card visible.
    const keep = (status === 'done' || status === 'stopped') ? hasContent : true;
    const files = Array.from(live.files.values());
    if (files.length) renderNoteFilesRow(files);
    if (live.brief) {
      if (!keep) {
        removeChatElement(live.brief.el);
      } else {
        live.brief.finish(status, elapsed, toolCount);
        const parent = els.notesChatLog;
        if (parent) {
          const firstReply = live.replies.length ? live.replies[0].el : null;
          if (firstReply && firstReply.parentNode === parent) parent.insertBefore(live.brief.el, firstReply);
          else parent.appendChild(live.brief.el);
          scrollNotesChat();
        }
      }
    }
    clearLiveBriefHost();
    // PT-12 §2: the turn no longer runs on the node; clear its live badge and
    // refresh the graph shortly after the Host has written the turn workScene.
    clearNotesGraphLive();
    scheduleNotesGraphTurnRefresh();
  }

  function handleLiveError(event) {
    const message = String((event && event.message) || '');
    const timeout = /timed out|timeout/i.test(message);
    const kind = timeout ? 'timeout' : 'error';
    const live = state.notes.live;
    if (live && live.brief) {
      // The Host can emit the same failure twice (note-sessions catch + route
      // catch). Only the first error frame becomes the red event row; later
      // frames only refresh the converged state and never touch the DOM tree.
      if (!live.errorEventAdded) {
        live.brief.addEvent(noteBriefEventFromError(message));
        live.errorEventAdded = true;
      }
      if (!live.finished) {
        finishLiveTurn(event.reason || { kind: kind }, { kind: kind });
      } else {
        // Already converged (card may live in the chat log, or already removed
        // for a clean turn): update the detached/original node only, no append.
        live.brief.finish(noteBriefFinalStatus(kind), Math.max(0, Date.now() - live.startedAt), live.toolCount);
      }
      clearNotesGraphLive();
      return;
    }
    // No live turn: keep the existing notice path.
    clearNotesGraphLive();
    const notice = timeout
      ? t('noteStatusTimeout')
      : t('noteErrorPrefix') + (message || t('notesFailed'));
    addNoteNotice('error', notice);
  }

  /* Single live-event dispatcher: protocol noise is intentionally ignored. */
  function applyStreamEvent(event) {
    if (!event || !event.type) return;
    switch (String(event.type)) {
      case 'skill-context':
        addSkillContextChip(event);
        break;
      case 'turn-start':
        beginLiveTurn(false);
        break;
      case 'reasoning-delta':
        applyLiveReasoning(event.text);
        break;
      case 'text-delta':
        applyLiveReply(event.text, false);
        break;
      case 'assistant-final':
        applyLiveReply(event.text, true);
        break;
      case 'tool-call':
        applyLiveToolCall(event);
        break;
      case 'tool-result':
        applyLiveToolResult(event);
        break;
      case 'todo-write':
        applyLiveTodoWrite(event.todos);
        break;
      case 'citations':
        applyLiveCitations();
        break;
      case 'naming':
        // PT-15 §4.7: the Host names the node (and fills an empty parent edge
        // label) just before `done`. The frame may arrive after `turn-end`; it
        // never renders into the chat transcript.
        applyNamingEvent(event);
        break;
      case 'turn-end':
        ensureLiveTurn();
        finishLiveTurn(event.reason, {
          toolCount: Number.isFinite(Number(event.toolCount)) ? Number(event.toolCount) : null,
        });
        break;
      case 'error':
        handleLiveError(event);
        break;
      case 'done':
        // Usage stays hidden; the stream close is the only signal.
        break;
      default:
        // request-header / user-message / accepted / session / graph-context /
        // unknown future frames: never render protocol noise.
        break;
    }
  }

  /* ---- history transcript: the same row constructors ---------------------- */

  function noteBriefTimeValue(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null;
      // Host event times may be epoch seconds or epoch milliseconds.
      return value > 0 && value < 1e11 ? value * 1000 : value;
    }
    const text = String(value).trim();
    if (!text) return null;
    const numeric = Number(text);
    if (Number.isFinite(numeric)) return numeric > 0 && numeric < 1e11 ? numeric * 1000 : numeric;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function newTranscriptContext() {
    return {
      brief: null,
      toolCount: 0,
      pendingCalls: [],
      files: new Map(),
      replies: [],
      turnEnd: null,
      lastPlanKey: '',
      lastPlanEvent: null,
      errorEventAdded: false,
      firstTime: null,
      endTime: null,
    };
  }

  function transcriptTrackTime(ctx, message) {
    const value = noteBriefTimeValue(message && message.time);
    if (value === null) return;
    if (ctx.firstTime === null) ctx.firstTime = value;
    ctx.endTime = value;
  }

  /* The card is created lazily: a turn with 0 events and no plan never gets one.
   * It is inserted before the first reply so history order matches live order. */
  function transcriptEnsureBrief(ctx) {
    if (ctx.brief) return ctx.brief;
    const brief = createNoteBriefing({ mode: 'history' });
    ctx.brief = brief;
    const parent = els.notesChatLog;
    if (!parent) return brief;
    const firstReply = ctx.replies.length ? ctx.replies[0].el : null;
    if (firstReply && firstReply.parentNode === parent) parent.insertBefore(brief.el, firstReply);
    else parent.appendChild(brief.el);
    return brief;
  }

  function addTranscriptPlanEvent(ctx, todos) {
    const list = Array.isArray(todos) ? todos : [];
    if (!list.length) return null;
    const key = noteBriefPlanKey(list);
    if (ctx.lastPlanKey === key && ctx.lastPlanEvent) return ctx.lastPlanEvent;
    ctx.lastPlanKey = key;
    ctx.lastPlanEvent = transcriptEnsureBrief(ctx).addEvent(noteBriefEventFromPlan(list));
    return ctx.lastPlanEvent;
  }

  function addTranscriptReply(ctx, text) {
    const value = String(text == null ? '' : text);
    if (!value.trim()) return;
    const record = createNoteReplyRow();
    renderNoteReplyText(record, value);
    appendChatElement(record.el);
    ctx.replies.push(record);
  }

  function addTranscriptToolCall(ctx, message) {
    const name = String(message.name || 'tool');
    const parsed = noteParseArguments(message.arguments);
    transcriptEnsureBrief(ctx);
    ctx.toolCount += 1;
    let handle = null;
    if (name === 'todo_write') {
      const todos = noteTodoArgs(parsed);
      if (todos) handle = addTranscriptPlanEvent(ctx, todos);
    }
    if (!handle) handle = ctx.brief.addEvent(noteBriefEventFromToolCall(name, parsed));
    ctx.pendingCalls.push({ name: name, parsed: parsed, handle: handle, finished: false });
  }

  function addTranscriptToolResult(ctx, message) {
    const info = ctx.pendingCalls.shift();
    const result = { text: message.text, isError: message.isError, error: message.error };
    if (info) {
      ctx.brief.applyResult(info.handle, result);
      info.finished = true;
      if (info.name === 'present' && !message.isError) {
        notePresentFiles(info.parsed).forEach(function (file) { ctx.files.set(file.path, file); });
      }
      return;
    }
    // A tool/result without a stored tool/call (cut-off history) -> one line.
    transcriptEnsureBrief(ctx).addEvent(noteBriefEventFromToolResult('tool_result', { ok: false, value: null, text: '' }, result));
  }

  function flushTranscriptTurn(ctx) {
    if (!ctx) return;
    ctx.pendingCalls.forEach(function (info) {
      if (info.finished) return;
      info.finished = true;
      info.handle.setMeta(t('noteBriefStopped'), 'stopped');
    });
    ctx.pendingCalls = [];
    const kind = ctx.turnEnd ? noteReasonKind(ctx.turnEnd) : '';
    const status = kind ? noteBriefFinalStatus(kind) : 'stopped';
    const elapsed = (ctx.firstTime !== null && ctx.endTime !== null && ctx.endTime >= ctx.firstTime)
      ? (ctx.endTime - ctx.firstTime)
      : null;
    const files = Array.from(ctx.files.values());
    if (files.length) renderNoteFilesRow(files);
    if (ctx.brief) {
      // History turn-end reasons carry the failure message; show it as the red
      // event line instead of a duplicate notice.
      if (kind === 'error' && !ctx.errorEventAdded) {
        const message = ctx.turnEnd && ctx.turnEnd.error
          ? String(ctx.turnEnd.error.message || ctx.turnEnd.error.reason || '')
          : '';
        if (message) {
          ctx.brief.addEvent(noteBriefEventFromError(noteReasonNoticeText('error', ctx.turnEnd)));
          ctx.errorEventAdded = true;
        }
      }
      ctx.brief.finish(status, elapsed, ctx.toolCount);
      return;
    }
    // No card existed. Failures still need to be visible: keep the PT-08 notice
    // path for 0-event failed turns (a card would have carried it otherwise).
    if (status !== 'done' && status !== 'stopped') {
      const notice = noteReasonNoticeText(kind, ctx.turnEnd);
      if (notice) addNoteNotice(kind === 'error' ? 'error' : 'warn', notice);
    }
  }

  function renderTranscript(messages) {
    if (!els.notesChatLog) return;
    els.notesChatLog.textContent = '';
    let ctx = newTranscriptContext();
    let latestTodo = null;
    (messages || []).forEach(function (message) {
      if (!message || !message.role) return;
      switch (message.role) {
        case 'user':
          flushTranscriptTurn(ctx);
          ctx = newTranscriptContext();
          transcriptTrackTime(ctx, message);
          addNoteUserRow(message.text);
          break;
        case 'assistant':
          transcriptTrackTime(ctx, message);
          addTranscriptReply(ctx, message.text);
          break;
        case 'tool-call':
          transcriptTrackTime(ctx, message);
          addTranscriptToolCall(ctx, message);
          break;
        case 'tool':
          transcriptTrackTime(ctx, message);
          addTranscriptToolResult(ctx, message);
          break;
        case 'todo': {
          transcriptTrackTime(ctx, message);
          const todos = normalizeTodoList(message.todos);
          if (todos.length) {
            latestTodo = todos;
            addTranscriptPlanEvent(ctx, todos);
          }
          break;
        }
        case 'turn-end':
          transcriptTrackTime(ctx, message);
          ctx.turnEnd = message.reason || null;
          flushTranscriptTurn(ctx);
          ctx = newTranscriptContext();
          break;
        default:
          // Unknown historical roles are ignored (old data must not throw).
          break;
      }
    });
    flushTranscriptTurn(ctx);
    if (latestTodo) renderNoteTodoDock(latestTodo);
    else clearNoteTodoDock();
    // §4.6: workScene.artifacts stay a small collapsible list, and only when
    // present-file cards did not already show this turn's files.
    const scene = state.notes.detail && state.notes.detail.workScene;
    const artifacts = scene && Array.isArray(scene.artifacts) ? scene.artifacts : [];
    const hasFileCards = Boolean(els.notesChatLog && els.notesChatLog.querySelector('.note-files'));
    if (artifacts.length && !state.notes.live && !hasFileCards) renderNoteArtifacts(artifacts);
  }

  /* PT-15 §4.5: the selection chip is a transient injection surface. Starting an
   * injection (create root/child, add-to-current, send) clears it immediately;
   * the failed/409 paths restore it so the user can retry, and the explicit
   * close button is always available. */
  function clearNotesSelection() {
    if (!state.notes.selection) {
      renderNotesSelection();
      return;
    }
    state.notes.selection = null;
    renderNotesSelection();
  }

  function renderNotesSelection() {
    if (!els.notesSelection) return;
    const selection = state.notes.selection;
    if (!selection || !selection.text) {
      els.notesSelection.hidden = true;
      els.notesSelection.textContent = '';
      return;
    }
    els.notesSelection.hidden = false;
    els.notesSelection.textContent = '';
    const head = document.createElement('div');
    head.className = 'sel-head';
    const body = document.createElement('span');
    body.className = 'sel-text';
    body.textContent = '「' + selection.text.slice(0, 220) + '」';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'sel-close';
    close.textContent = '×';
    close.title = t('notesClearSelectionTitle');
    close.setAttribute('aria-label', t('notesClearSelectionTitle'));
    close.addEventListener('click', function () { clearNotesSelection(); });
    head.appendChild(body);
    head.appendChild(close);
    const actions = document.createElement('div');
    actions.className = 'sel-actions';
    const useButton = document.createElement('button');
    useButton.type = 'button';
    useButton.textContent = t('notesUseSelection');
    useButton.addEventListener('click', function () {
      if (els.notesInput) {
        els.notesInput.value = (els.notesInput.value ? els.notesInput.value + '\n\n' : '') + '> ' + selection.text;
        resizeNotesInput();
        els.notesInput.focus();
      }
    });
    const clearButton = document.createElement('button');
    clearButton.type = 'button';
    clearButton.textContent = t('notesClearSelection');
    clearButton.addEventListener('click', function () { clearNotesSelection(); });
    actions.appendChild(useButton);
    actions.appendChild(clearButton);
    els.notesSelection.appendChild(head);
    els.notesSelection.appendChild(actions);
  }

  /* ---- composer autosize (§4.2) ------------------------------------------- */

  function notesInputMaxHeight() {
    const viewport = Number(window.innerHeight) || 0;
    const fromViewport = viewport > 0 ? Math.round(viewport * 0.4) : 360;
    return Math.max(64, Math.min(fromViewport, 360));
  }

  /* Grow with content up to min(40vh, 360px). Past the cap the textarea scrolls
   * internally and the value is never truncated or rewritten. */
  function resizeNotesInput() {
    const input = els.notesInput;
    if (!input) return;
    const maxHeight = notesInputMaxHeight();
    state.notes.inputMaxHeight = maxHeight;
    input.style.maxHeight = maxHeight + 'px';
    input.style.height = 'auto';
    const style = window.getComputedStyle(input);
    // The stylesheet uses border-box: scrollHeight already includes padding but
    // not the border, so add the vertical border back before clamping.
    const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
    const contentHeight = input.scrollHeight || 0;
    const natural = contentHeight + (style.boxSizing === 'border-box' ? borderY : 0);
    input.style.height = Math.max(0, Math.min(natural, maxHeight)) + 'px';
    input.style.overflowY = natural > maxHeight ? 'auto' : 'hidden';
  }

  function resetNotesInput() {
    if (!els.notesInput) return;
    els.notesInput.value = '';
    els.notesInput.style.height = '';
    resizeNotesInput();
  }

  function updateNotesNodeTitle(note, session) {
    if (!els.notesNodeTitle || !note) return;
    if (session && session.approval) state.notes.sessionApproval = String(session.approval);
    const approval = (session && session.approval) || state.notes.sessionApproval || 'never';
    setText(els.notesNodeTitle, (note.title || note.id) + ' · session ' + String(note.sessionId || '').slice(0, 18) + '… · approval=' + approval);
  }

  async function openNote(noteId) {
    if (!notesAvailable() || !noteId) return false;
    try {
      const data = await apiFetch(notesBase() + '/' + encodeURIComponent(noteId));
      const note = data && data.note;
      if (!note) return false;
      state.notes.activeId = note.id;
      state.notes.activeRootId = note.kind === 'root' ? note.id : (note.rootId || note.id);
      state.notes.detail = note;
      state.notes.mode = readNoteMode(note.id);
      state.notes.skillSelection = readNoteSkills(note.id);
      state.notes.live = null;
      state.notes.harnessUrl = (data.session && data.session.harnessUrl) || '';
      clearLiveBriefHost();
      // PT-12 §2: switching notes clears the old node's live badge; the selected
      // node/archive/deleted metadata is merged from the detail response.
      clearNotesGraphLive();
      mergeNoteGraphMeta(note);
      syncNoteModeUi();
      updateNotesNodeTitle(note, data.session);
      renderTranscript(data.transcript && data.transcript.messages);
      // PT-15 §4.6: restore this note root's attachments (host detail is the
      // source of truth; older hosts omit the field and simply show none).
      state.notes.attachments = normalizeAttachmentList(
        Array.isArray(data.attachments) ? data.attachments : (Array.isArray(note.attachments) ? note.attachments : []),
      );
      renderNoteAttachments();
      // PT-19 §5.3: restore this note's file memory. The note detail carries the
      // public list; an older host without it falls back to the dedicated GET
      // (404/405 degrades to the "unavailable" hint and never blocks sending).
      applyNotesFileMemoryFromNote(data, note);
      if (els.notesInput) {
        els.notesInput.disabled = false;
        resizeNotesInput();
        els.notesInput.focus();
      }
      // PT-12 §2: highlight the opened note in both graph surfaces (compact
      // sidebar + full graph tab) and refresh their badge metadata.
      syncNotesGraphMeta();
      syncNotesGraphSelection();
      setText(els.notesStatus, (data.session && data.session.active ? t('notesActive') : t('notesReady')));
      return true;
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
      return false;
    }
  }

  function setNoteStreaming(streaming) {
    state.notes.streaming = streaming;
    if (els.notesInput) els.notesInput.disabled = streaming;
    if (els.notesSend) els.notesSend.disabled = streaming;
    if (els.notesStop) els.notesStop.hidden = !streaming;
    if (els.notesStatus && streaming) setText(els.notesStatus, t('notesGenerating'));
  }

  /* ==========================================================================
   * PT-15 §4.6: composer attachments (multi-file input).
   *
   * Host contract: GET/POST/DELETE
   *   /paper-translator/api/library/documents/<docId>/notes/<noteId>/attachments
   * POST carries the raw bytes in the body with `?name=<urlencoded>`; the note
   * detail response lists `attachments: [{name,bytes,type,url}]`. Uploads are
   * idempotent by name (the host overwrites), the send path awaits every pending
   * upload, and a host without the route degrades to a warning instead of
   * blocking the turn.
   * ========================================================================== */

  function noteAttachmentsBase(noteId) {
    return notesBase() + '/' + encodeURIComponent(noteId || state.notes.activeId) + '/attachments';
  }

  function sanitizeAttachmentName(name) {
    const refs = notesRefs();
    if (refs && typeof refs.sanitizeAttachmentName === 'function') return refs.sanitizeAttachmentName(name);
    return String(name == null ? '' : name).replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 120);
  }

  function normalizeAttachmentList(list) {
    const refs = notesRefs();
    const normalized = refs && typeof refs.normalizeAttachments === 'function'
      ? refs.normalizeAttachments(list)
      : (Array.isArray(list) ? list : []).map(function (entry) {
        return entry && entry.name
          ? { name: String(entry.name), bytes: Number(entry.bytes) || 0, type: String(entry.type || ''), url: String(entry.url || ''), path: String(entry.path || '') }
          : null;
      }).filter(Boolean);
    return normalized.map(function (entry) {
      return {
        name: entry.name,
        bytes: entry.bytes,
        type: entry.type,
        url: entry.url,
        path: entry.path,
        status: 'ready',
        error: '',
        file: null,
      };
    });
  }

  function attachmentApiMissing(error) {
    return Boolean(error && (error.status === 404 || error.status === 405));
  }

  function attachmentErrorText(error) {
    if (attachmentApiMissing(error)) return t('notesAttachUnavailable');
    return String((error && error.message) || error || t('notesFailed'));
  }

  function setNotesAttachStatus(text, kind) {
    if (!els.notesAttachStatus) return;
    setText(els.notesAttachStatus, text || '');
    if (kind) els.notesAttachStatus.dataset.kind = kind;
    else els.notesAttachStatus.removeAttribute('data-kind');
  }

  function attachmentStatusSummary() {
    const pending = state.notes.attachments.filter(function (entry) {
      return entry.status === 'uploading' || entry.status === 'queued';
    }).length;
    if (pending) return { text: tVar('notesAttachUploading', { n: pending }), kind: '' };
    const failed = state.notes.attachments.filter(function (entry) { return entry.status === 'error'; });
    if (failed.length) return { text: failed[0].error || t('notesFailed'), kind: 'error' };
    return { text: '', kind: '' };
  }

  function renderNoteAttachments() {
    const host = els.notesAttachChips;
    const row = els.notesAttachRow;
    const list = state.notes.attachments;
    if (host) host.textContent = '';
    if (row) row.hidden = !list.length;
    if (host) {
      list.forEach(function (entry) {
        const chip = document.createElement('span');
        chip.className = 'note-attach-chip';
        chip.dataset.status = entry.status || 'ready';
        chip.dataset.name = entry.name;
        if (entry.error) chip.title = entry.error;
        const icon = noteEl('span', 'note-attach-icon', entry.status === 'uploading' ? '⏳' : (entry.status === 'error' ? '⚠' : '📎'));
        icon.setAttribute('aria-hidden', 'true');
        const name = document.createElement('button');
        name.type = 'button';
        name.className = 'note-attach-name';
        name.textContent = entry.name;
        name.title = entry.error || entry.name;
        name.addEventListener('click', function () { void openNoteAttachment(entry); });
        const size = noteEl('span', 'note-attach-size', formatSize(entry.bytes));
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'note-attach-remove';
        remove.textContent = '×';
        remove.title = t('notesAttachRemove');
        remove.setAttribute('aria-label', t('notesAttachRemove') + ': ' + entry.name);
        remove.addEventListener('click', function () { void removeNoteAttachment(entry); });
        chip.appendChild(icon);
        chip.appendChild(name);
        chip.appendChild(size);
        chip.appendChild(remove);
        host.appendChild(chip);
      });
    }
    const summary = attachmentStatusSummary();
    setNotesAttachStatus(summary.text, summary.kind);
  }

  function addNoteAttachmentFiles(fileList) {
    const files = Array.prototype.slice.call(fileList || []).filter(function (file) { return file && file.name; });
    if (!files.length) return;
    const refs = notesRefs();
    const max = (refs && refs.MAX_ATTACHMENTS) || 20;
    let over = 0;
    files.forEach(function (file) {
      if (state.notes.attachments.length >= max) { over += 1; return; }
      const name = sanitizeAttachmentName(file.name) || ('file-' + Date.now());
      const entry = {
        name: name,
        bytes: Number(file.size) || 0,
        type: String(file.type || ''),
        url: '',
        path: '',
        file: file,
        status: 'queued',
        error: '',
      };
      const existing = state.notes.attachments.findIndex(function (item) { return item.name === name; });
      if (existing >= 0) state.notes.attachments[existing] = entry;
      else state.notes.attachments.push(entry);
    });
    if (over) addNoteNotice('warn', tVar('notesAttachTooMany', { n: max, extra: over }));
    renderNoteAttachments();
    if (state.notes.activeId) void uploadPendingNoteAttachments();
  }

  /** Upload one queued/failed entry. Returns {status, unsupported?, error?}. */
  async function uploadNoteAttachment(entry) {
    const noteId = state.notes.activeId;
    if (!entry || !entry.file) return { status: 'queued' };
    if (!noteId) {
      entry.status = 'queued';
      renderNoteAttachments();
      return { status: 'queued' };
    }
    entry.status = 'uploading';
    entry.error = '';
    renderNoteAttachments();
    try {
      const data = await apiFetch(noteAttachmentsBase(noteId) + '?name=' + encodeURIComponent(entry.name), {
        method: 'POST',
        headers: { 'Content-Type': entry.type || 'application/octet-stream' },
        body: entry.file,
      });
      if (state.notes.activeId !== noteId) return { status: 'stale' };
      const attachment = data && data.attachment;
      entry.status = 'ready';
      entry.url = String((attachment && attachment.url) || entry.url || '');
      entry.path = String((attachment && attachment.path) || entry.path || '');
      entry.bytes = Number(attachment && attachment.bytes) || entry.bytes;
      entry.file = null;
      entry.error = '';
      renderNoteAttachments();
      return { status: 'ready' };
    } catch (error) {
      entry.status = 'error';
      entry.error = attachmentErrorText(error);
      renderNoteAttachments();
      return { status: 'error', unsupported: attachmentApiMissing(error), error: entry.error };
    }
  }

  async function uploadPendingNoteAttachments() {
    const pending = state.notes.attachments.filter(function (entry) {
      return entry.file && (entry.status === 'queued' || entry.status === 'error');
    });
    for (let index = 0; index < pending.length; index += 1) {
      const entry = pending[index];
      if (state.notes.attachments.indexOf(entry) < 0) continue;
      await uploadNoteAttachment(entry);
    }
  }

  /**
   * Send preflight: every attachment must be uploaded before the turn starts.
   * A host without the attachment route is a degraded (warn + continue) case so
   * a normal chat message still works; real upload failures block the send.
   */
  async function ensureNoteAttachmentsForSend() {
    if (!state.notes.attachments.length) return true;
    const pending = state.notes.attachments.filter(function (entry) {
      return entry.file && entry.status !== 'ready';
    });
    for (let index = 0; index < pending.length; index += 1) {
      const entry = pending[index];
      if (state.notes.attachments.indexOf(entry) < 0) continue;
      const result = await uploadNoteAttachment(entry);
      if (result.status === 'ready' || result.status === 'stale') continue;
      if (result.unsupported) {
        addNoteNotice('warn', t('notesAttachUnavailable'));
        continue;
      }
      showNotice(tVar('notesAttachFailed', { name: entry.name, msg: entry.error || '' }), 'error');
      return false;
    }
    return true;
  }

  async function removeNoteAttachment(entry) {
    if (!entry || state.notes.attachBusy) return;
    state.notes.attachBusy = true;
    try {
      if (entry.status === 'ready' && state.notes.activeId) {
        try {
          await apiFetch(noteAttachmentsBase() + '?name=' + encodeURIComponent(entry.name), { method: 'DELETE' });
        } catch (error) {
          if (attachmentApiMissing(error)) {
            addNoteNotice('warn', t('notesAttachUnavailable'));
          } else if (error && (error.status === 401 || error.status === 403)) {
            throw error;
          } else {
            showNotice(String((error && error.message) || error), 'error');
            return;
          }
        }
      }
      state.notes.attachments = state.notes.attachments.filter(function (item) { return item !== entry; });
      renderNoteAttachments();
      showToast(t('notesAttachDeleted'));
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
    } finally {
      state.notes.attachBusy = false;
    }
  }

  /* Attachment click: open the read-only content URL in a tab; a failed/queued
   * upload retries instead (the chip keeps the local File object). */
  function openNoteAttachment(entry) {
    if (!entry) return;
    if (entry.status === 'uploading') return;
    if (entry.status === 'queued' || entry.status === 'error') {
      if (entry.file) void uploadNoteAttachment(entry);
      return;
    }
    if (entry.url) {
      try { window.open(entry.url, '_blank', 'noopener'); return; } catch (_) { /* popup blocked */ }
    }
    if (entry.path && state.docId) {
      try {
        window.open(API + '/library/documents/' + encodeURIComponent(state.docId)
          + '/files/content?path=' + encodeURIComponent(entry.path), '_blank', 'noopener');
        return;
      } catch (_) { /* fall through to copy */ }
    }
    copyTextToClipboard(entry.name);
  }

  function wireNoteAttachmentUi() {
    if (els.notesAttach) {
      els.notesAttach.title = t('notesAttachAddTitle');
      els.notesAttach.addEventListener('click', function () {
        if (els.notesAttachInput) els.notesAttachInput.click();
      });
    }
    if (els.notesAttachInput) {
      els.notesAttachInput.addEventListener('change', function () {
        // Snapshot before clearing: Chromium empties the FileList on value reset.
        const snapshot = Array.prototype.slice.call(els.notesAttachInput.files || []);
        try { els.notesAttachInput.value = ''; } catch (_) { /* ignore */ }
        addNoteAttachmentFiles(snapshot);
      });
    }
    const composer = els.notesComposer;
    if (!composer) return;
    const hasFiles = function (event) {
      const types = event && event.dataTransfer && event.dataTransfer.types;
      if (!types) return false;
      for (let index = 0; index < types.length; index += 1) {
        if (String(types[index]).toLowerCase() === 'files') return true;
      }
      return false;
    };
    ['dragenter', 'dragover'].forEach(function (type) {
      composer.addEventListener(type, function (event) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        composer.classList.add('drag-over');
      });
    });
    ['dragleave', 'dragend'].forEach(function (type) {
      composer.addEventListener(type, function () { composer.classList.remove('drag-over'); });
    });
    composer.addEventListener('drop', function (event) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      composer.classList.remove('drag-over');
      addNoteAttachmentFiles(event.dataTransfer.files);
    });
  }

  /* ==========================================================================
   * PT-19 §5.3: per-note file memory (persistent uploads).
   *
   * Host contract (CONTRACT §5.2):
   *   GET    .../notes/<noteId>/file-memory
   *            -> {ok:true, memory:[{id,name,bytes,mime,createdAt,preview,path?}], count}
   *   POST   .../notes/<noteId>/file-memory?name=<urlencoded>   (raw body)
   *            -> {ok:true, entry:{...}} (a full `memory` list is also accepted)
   *   DELETE .../notes/<noteId>/file-memory?memoryId=<id>
   *
   * This is durable memory of the note node (child notes inherit it on the
   * Host); the composer attachments above stay per-turn and independent. The
   * note detail response may already carry `fileMemory`, which is preferred so
   * opening a note stays a single request. A Host without the routes (404/405)
   * degrades to an "unavailable" hint: uploads/deletes are skipped and a normal
   * send is never blocked or delayed by file memory.
   * ========================================================================== */

  var FILE_MEMORY_LIMIT = 100;

  function noteFileMemoryBase(noteId) {
    return notesBase() + '/' + encodeURIComponent(noteId || state.notes.activeId) + '/file-memory';
  }

  function fileMemoryApiMissing(error) {
    return Boolean(error && (error.status === 404 || error.status === 405));
  }

  function normalizeFileMemoryEntry(entry) {
    if (!entry || !entry.id) return null;
    return {
      id: String(entry.id),
      name: String(entry.name || entry.id),
      bytes: Number(entry.bytes) || 0,
      mime: String(entry.mime || entry.type || ''),
      createdAt: String(entry.createdAt || ''),
      preview: String(entry.preview || ''),
      // The Host may expose the on-disk location as `path` (CONTRACT §5.2) or
      // as `absolutePath` (lib/file-memory list()); accept every alias.
      path: String(entry.path || entry.absolutePath || entry.filePath || entry.storedPath || ''),
    };
  }

  /* Public list from the Host; entries without an id are dropped and duplicate
   * ids (note lists can be merged by the Host) keep the first occurrence. */
  function normalizeFileMemoryList(list) {
    const seen = Object.create(null);
    const normalized = [];
    (Array.isArray(list) ? list : []).forEach(function (entry) {
      const item = normalizeFileMemoryEntry(entry);
      if (!item || seen[item.id]) return;
      seen[item.id] = true;
      normalized.push(item);
    });
    return normalized;
  }

  function setFileMemoryStatus(text, kind) {
    state.notes.fileMemoryStatusText = String(text == null ? '' : text);
    state.notes.fileMemoryStatusKind = String(kind || '');
    if (!els.notesMemoryStatus) return;
    setText(els.notesMemoryStatus, state.notes.fileMemoryStatusText);
    if (state.notes.fileMemoryStatusKind) els.notesMemoryStatus.dataset.kind = state.notes.fileMemoryStatusKind;
    else els.notesMemoryStatus.removeAttribute('data-kind');
  }

  function resetNotesFileMemory() {
    state.notes.fileMemory = [];
    state.notes.fileMemoryLoaded = false;
    state.notes.fileMemoryBusy = false;
    state.notes.fileMemoryApiMissing = false;
    state.notes.fileMemoryNoteId = '';
    state.notes.fileMemoryRequestToken = (state.notes.fileMemoryRequestToken || 0) + 1;
    state.notes.fileMemoryStatusText = '';
    state.notes.fileMemoryStatusKind = '';
    renderNotesFileMemory();
  }

  function renderFileMemoryChip(entry) {
    const chip = noteEl('span', 'notes-memory-chip');
    chip.dataset.memoryId = entry.id;
    chip.dataset.name = entry.name;
    chip.dataset.status = entry.status || 'ready';
    if (entry.error) chip.title = entry.error;
    const icon = noteEl('span', 'notes-memory-icon', entry.status === 'uploading' ? '⏳' : (entry.status === 'error' ? '⚠' : '📌'));
    icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'notes-memory-name';
    name.textContent = entry.name;
    name.title = entry.preview ? noteClip(entry.preview, 160) : entry.name;
    name.addEventListener('click', function () { openFileMemoryEntry(entry); });
    const size = noteEl('span', 'notes-memory-size', formatSize(entry.bytes));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'notes-memory-remove';
    remove.textContent = '×';
    remove.title = t('notesMemoryDelete');
    remove.setAttribute('aria-label', t('notesMemoryDelete') + ': ' + entry.name);
    remove.addEventListener('click', function () { void deleteFileMemoryEntry(entry); });
    chip.appendChild(icon);
    chip.appendChild(name);
    chip.appendChild(size);
    chip.appendChild(remove);
    return chip;
  }

  function renderNotesFileMemory() {
    const list = Array.isArray(state.notes.fileMemory) ? state.notes.fileMemory : [];
    const active = Boolean(state.notes.activeId);
    const atLimit = list.length >= FILE_MEMORY_LIMIT;
    if (els.notesMemory) els.notesMemory.hidden = !active;
    if (els.notesMemoryCount) {
      setText(els.notesMemoryCount, active ? tVar('notesMemoryCount', { n: list.length, max: FILE_MEMORY_LIMIT }) : '');
    }
    if (els.notesMemoryUpload) {
      els.notesMemoryUpload.disabled = !active || state.notes.fileMemoryBusy
        || state.notes.fileMemoryApiMissing || atLimit;
    }
    if (els.notesMemoryInput) {
      els.notesMemoryInput.disabled = !active || state.notes.fileMemoryBusy || state.notes.fileMemoryApiMissing;
    }
    if (els.notesMemoryRefresh) els.notesMemoryRefresh.disabled = !active || state.notes.fileMemoryBusy;
    if (els.notesMemoryList) {
      els.notesMemoryList.textContent = '';
      list.forEach(function (entry) { els.notesMemoryList.appendChild(renderFileMemoryChip(entry)); });
    }
    if (els.notesMemoryEmpty) {
      const empty = active && !list.length && !state.notes.fileMemoryBusy && !state.notes.fileMemoryApiMissing;
      els.notesMemoryEmpty.hidden = !empty;
      setText(els.notesMemoryEmpty, active ? t('notesMemoryEmpty') : t('notesMemoryNeedNote'));
    }
    if (els.notesMemoryStatus) {
      setText(els.notesMemoryStatus, state.notes.fileMemoryStatusText || '');
      if (state.notes.fileMemoryStatusKind) els.notesMemoryStatus.dataset.kind = state.notes.fileMemoryStatusKind;
      else els.notesMemoryStatus.removeAttribute('data-kind');
    }
  }

  function upsertFileMemoryEntry(entry) {
    const normalized = normalizeFileMemoryEntry(entry);
    if (!normalized) return null;
    const index = state.notes.fileMemory.findIndex(function (item) { return item.id === normalized.id; });
    if (index >= 0) state.notes.fileMemory[index] = Object.assign({}, state.notes.fileMemory[index], normalized);
    else state.notes.fileMemory.push(normalized);
    return normalized;
  }

  /* Uploads/deletes change the node workScene on the Host (memory entries are
   * graph artifacts); re-read the graph through the existing refresh function.
   * A graph failure must never fail the memory operation itself. */
  function refreshFileMemoryGraph() {
    try {
      refreshNotesGraph();
      return true;
    } catch (error) {
      setFileMemoryStatus(tVar('notesMemoryGraphRefreshFailed', {
        msg: String((error && error.message) || error),
      }), 'warn');
      return false;
    }
  }

  /* Note detail is the preferred source; fall back to the dedicated GET for an
   * older Host that does not put `fileMemory` on the detail response. */
  function applyNotesFileMemoryFromNote(data, note) {
    const noteId = String((note && note.id) || state.notes.activeId || '');
    if (!noteId) {
      resetNotesFileMemory();
      return;
    }
    state.notes.fileMemoryNoteId = noteId;
    state.notes.fileMemoryRequestToken = (state.notes.fileMemoryRequestToken || 0) + 1;
    const list = data && Array.isArray(data.fileMemory)
      ? data.fileMemory
      : (note && Array.isArray(note.fileMemory) ? note.fileMemory : null);
    if (list) {
      state.notes.fileMemory = normalizeFileMemoryList(list);
      state.notes.fileMemoryLoaded = true;
      state.notes.fileMemoryApiMissing = false;
      state.notes.fileMemoryStatusText = '';
      state.notes.fileMemoryStatusKind = '';
      renderNotesFileMemory();
      return;
    }
    state.notes.fileMemory = [];
    state.notes.fileMemoryLoaded = false;
    state.notes.fileMemoryApiMissing = false;
    renderNotesFileMemory();
    void loadNotesFileMemory(noteId);
  }

  async function loadNotesFileMemory(noteId) {
    const target = String(noteId || state.notes.activeId || '');
    if (!target) {
      resetNotesFileMemory();
      return { ok: false, empty: true };
    }
    if (state.notes.activeId && state.notes.activeId !== target) return { ok: false, stale: true };
    const token = (state.notes.fileMemoryRequestToken || 0) + 1;
    state.notes.fileMemoryRequestToken = token;
    state.notes.fileMemoryNoteId = target;
    setFileMemoryStatus(t('notesMemoryLoading'), '');
    renderNotesFileMemory();
    try {
      const data = await apiFetch(noteFileMemoryBase(target));
      if (token !== state.notes.fileMemoryRequestToken || state.notes.activeId !== target) {
        return { ok: false, stale: true };
      }
      state.notes.fileMemory = normalizeFileMemoryList(data && data.memory);
      state.notes.fileMemoryLoaded = true;
      state.notes.fileMemoryApiMissing = false;
      setFileMemoryStatus('', '');
      renderNotesFileMemory();
      return { ok: true, count: state.notes.fileMemory.length };
    } catch (error) {
      if (token !== state.notes.fileMemoryRequestToken || state.notes.activeId !== target) {
        return { ok: false, stale: true };
      }
      if (fileMemoryApiMissing(error)) {
        state.notes.fileMemoryApiMissing = true;
        setFileMemoryStatus(t('notesMemoryUnavailable'), 'warn');
      } else {
        setFileMemoryStatus(tVar('notesMemoryLoadFailed', {
          msg: String((error && error.message) || error),
        }), 'error');
      }
      renderNotesFileMemory();
      return { ok: false, unsupported: fileMemoryApiMissing(error), error: error };
    }
  }

  /**
   * Upload files into the active note's memory (POST ?name=, raw body). Every
   * failure is contained here: the per-turn composer/send path never awaits it.
   * Returns {ok, uploaded, failed, unsupported}.
   */
  async function uploadFileMemoryFiles(fileList) {
    const files = Array.prototype.slice.call(fileList || []).filter(function (file) {
      return file && file.name;
    });
    const noteId = state.notes.activeId;
    if (!files.length || !noteId) return { ok: false, uploaded: 0, failed: 0 };
    if (state.notes.fileMemoryBusy) return { ok: false, uploaded: 0, failed: 0, busy: true };
    if (state.notes.fileMemoryApiMissing) {
      setFileMemoryStatus(t('notesMemoryUnavailable'), 'warn');
      renderNotesFileMemory();
      return { ok: false, uploaded: 0, failed: 0, unsupported: true };
    }
    const room = Math.max(0, FILE_MEMORY_LIMIT - state.notes.fileMemory.length);
    if (!room) {
      setFileMemoryStatus(tVar('notesMemoryLimit', { max: FILE_MEMORY_LIMIT }), 'warn');
      renderNotesFileMemory();
      return { ok: false, uploaded: 0, failed: 0, limit: true };
    }
    const accepted = files.slice(0, room);
    if (files.length > accepted.length) {
      setFileMemoryStatus(tVar('notesMemoryLimit', { max: FILE_MEMORY_LIMIT }), 'warn');
    }
    state.notes.fileMemoryBusy = true;
    setFileMemoryStatus(tVar('notesMemoryUploading', { n: accepted.length }), '');
    renderNotesFileMemory();
    let uploaded = 0;
    let failed = 0;
    let needsReload = false;
    try {
      for (let index = 0; index < accepted.length; index += 1) {
        const file = accepted[index];
        if (state.notes.activeId !== noteId) break;
        const name = sanitizeAttachmentName(file.name) || ('file-' + Date.now() + '-' + index);
        // An empty file is rejected by the Host (400); report it without a round
        // trip so the rest of the batch still uploads.
        if (!Number(file.size)) {
          failed += 1;
          setFileMemoryStatus(tVar('notesMemoryEmptyFile', { name: name }), 'error');
          renderNotesFileMemory();
          continue;
        }
        try {
          const data = await apiFetch(noteFileMemoryBase(noteId) + '?name=' + encodeURIComponent(name), {
            method: 'POST',
            headers: { 'Content-Type': String(file.type || 'application/octet-stream') },
            body: file,
          });
          if (state.notes.activeId !== noteId) break;
          // The Host returns the authoritative visible list (it may include
          // entries inherited from a parent note) alongside the new entry; prefer
          // the list and fall back to the single entry for older hosts.
          if (data && Array.isArray(data.memory)) state.notes.fileMemory = normalizeFileMemoryList(data.memory);
          else if (normalizeFileMemoryEntry(data && data.entry)) upsertFileMemoryEntry(data.entry);
          else needsReload = true;
          uploaded += 1;
          renderNotesFileMemory();
        } catch (error) {
          if (state.notes.activeId !== noteId) break;
          failed += 1;
          if (fileMemoryApiMissing(error)) {
            state.notes.fileMemoryApiMissing = true;
            setFileMemoryStatus(t('notesMemoryUnavailable'), 'warn');
            renderNotesFileMemory();
            return { ok: false, uploaded: uploaded, failed: failed, unsupported: true };
          }
          // 409 = the root's 50-entry cap (CONTRACT §5.2); retrying cannot help.
          if (error && error.status === 409) {
            setFileMemoryStatus(tVar('notesMemoryLimit', { max: FILE_MEMORY_LIMIT }), 'warn');
            renderNotesFileMemory();
            return { ok: false, uploaded: uploaded, failed: failed, limit: true };
          }
          setFileMemoryStatus(tVar('notesMemoryUploadFailed', {
            name: name,
            msg: String((error && error.message) || error || t('notesFailed')),
          }), 'error');
          renderNotesFileMemory();
        }
      }
      if (uploaded && needsReload && state.notes.activeId === noteId) await loadNotesFileMemory(noteId);
      if (uploaded && !failed) setFileMemoryStatus(t('notesMemoryUploaded'), 'ok');
      if (uploaded) refreshFileMemoryGraph();
      return { ok: failed === 0 && uploaded > 0, uploaded: uploaded, failed: failed };
    } finally {
      state.notes.fileMemoryBusy = false;
      if (state.notes.activeId === noteId) renderNotesFileMemory();
    }
  }

  async function deleteFileMemoryEntry(entry) {
    const noteId = state.notes.activeId;
    if (!entry || !entry.id || !noteId) return { ok: false };
    if (state.notes.fileMemoryBusy) return { ok: false, busy: true };
    if (state.notes.fileMemoryApiMissing) {
      setFileMemoryStatus(t('notesMemoryUnavailable'), 'warn');
      renderNotesFileMemory();
      return { ok: false, unsupported: true };
    }
    state.notes.fileMemoryBusy = true;
    setFileMemoryStatus(t('notesMemoryDeleting'), '');
    renderNotesFileMemory();
    try {
      const data = await apiFetch(noteFileMemoryBase(noteId) + '?memoryId=' + encodeURIComponent(entry.id), {
        method: 'DELETE',
      });
      if (state.notes.activeId !== noteId) return { ok: false, stale: true };
      // The response carries the authoritative visible list (an inherited entry
      // may still be visible through the parent); fall back to a local filter.
      if (data && Array.isArray(data.memory)) state.notes.fileMemory = normalizeFileMemoryList(data.memory);
      else state.notes.fileMemory = state.notes.fileMemory.filter(function (item) { return item.id !== entry.id; });
      setFileMemoryStatus(t('notesMemoryDeleted'), 'ok');
      refreshFileMemoryGraph();
      showToast(t('notesMemoryDeleted'));
      return { ok: true };
    } catch (error) {
      if (state.notes.activeId !== noteId) return { ok: false, stale: true };
      if (fileMemoryApiMissing(error)) {
        state.notes.fileMemoryApiMissing = true;
        setFileMemoryStatus(t('notesMemoryUnavailable'), 'warn');
      } else {
        setFileMemoryStatus(tVar('notesMemoryDeleteFailed', {
          name: entry.name,
          msg: String((error && error.message) || error),
        }), 'error');
      }
      return { ok: false, unsupported: fileMemoryApiMissing(error), error: error };
    } finally {
      state.notes.fileMemoryBusy = false;
      if (state.notes.activeId === noteId) renderNotesFileMemory();
    }
  }

  /* Chip click: the Host preview text when available, otherwise the honest
   * binary hint (the note agent can read the real file with file tools). */
  function openFileMemoryEntry(entry) {
    if (!entry || !entry.id) return;
    const name = String(entry.name || entry.id);
    const path = String(entry.path || '');
    if (entry.preview) {
      openDocFilePreview({
        name: name,
        path: path || name,
        kind: 'text',
        text: entry.preview,
        message: t('notesMemoryPreviewTruncated'),
      });
      return;
    }
    openDocFilePreview({
      name: name,
      path: path || name,
      kind: 'download',
      message: t('notesMemoryBinaryHint'),
    });
  }

  function wireNoteMemoryUi() {
    if (els.notesMemory) els.notesMemory.setAttribute('aria-label', t('notesMemoryTitle'));
    if (els.notesMemoryTitle) setText(els.notesMemoryTitle, t('notesMemoryTitle'));
    if (els.notesMemoryUpload) {
      setText(els.notesMemoryUpload, t('notesMemoryUpload'));
      els.notesMemoryUpload.title = t('notesMemoryUploadTitle');
      els.notesMemoryUpload.addEventListener('click', function () {
        if (els.notesMemoryInput) els.notesMemoryInput.click();
      });
    }
    if (els.notesMemoryInput) {
      els.notesMemoryInput.addEventListener('change', function () {
        // Snapshot before clearing: Chromium empties the FileList on reset.
        const snapshot = Array.prototype.slice.call(els.notesMemoryInput.files || []);
        try { els.notesMemoryInput.value = ''; } catch (_) { /* ignore */ }
        void uploadFileMemoryFiles(snapshot);
      });
    }
    if (els.notesMemoryRefresh) {
      els.notesMemoryRefresh.title = t('notesMemoryRefreshTitle');
      els.notesMemoryRefresh.addEventListener('click', function () {
        if (!state.notes.activeId) return;
        void loadNotesFileMemory(state.notes.activeId);
      });
    }
    renderNotesFileMemory();
  }

  /* ---- end PT-19 §5.3 file-memory helpers ---------------------------------- */

  async function sendNoteMessage(textOverride) {
    const preferredMode = state.notes.mode;
    const preferredSelection = state.notes.skillSelection;
    // PT-15 §4.5: keep the pre-send selection so the busy/failed paths can
    // restore it as a retry surface (the send itself clears the chip).
    const persistedSelection = state.notes.selection;
    if (!state.notes.activeId) {
      await createNoteRoot(state.notes.selection);
      if (!state.notes.activeId) return;
      // A new note opens in its stored mode (default chat); preserve the mode and
      // selection the user picked in the composer before the note existed.
      state.notes.mode = preferredMode;
      state.notes.skillSelection = preferredSelection;
      persistNoteMode(state.notes.activeId, preferredMode);
      persistNoteSkills(state.notes.activeId, preferredSelection);
      syncNoteModeUi();
    }
    if (state.notes.streaming) return;
    const text = String(textOverride !== undefined ? textOverride : (els.notesInput ? els.notesInput.value : '')).trim();
    if (!text) return;
    // PT-15 §4.6: a turn must never start before this note's attachments are
    // uploaded; a missing host route degrades to a warning instead of blocking.
    const attachmentsOk = await ensureNoteAttachmentsForSend();
    if (!attachmentsOk) return;
    // Code mode resolves the explicit multi-select first so a stale persisted
    // pick degrades to auto instead of a host 400.
    if (state.notes.mode === 'code' && !state.notes.skillOptionsLoaded) {
      await loadNoteSkillOptions(false);
      syncNoteSkillUi();
    }
    const skills = noteSkillsForSend();
    if (els.notesInput && textOverride === undefined) resetNotesInput();
    const turnAttachmentNames = state.notes.attachments.map(function (entry) { return entry.name; });
    const userBubble = addNoteUserRow(text, turnAttachmentNames);
    // §4.5: the injection is under way; the selection chip has done its job.
    clearNotesSelection();
    setNoteStreaming(true);
    beginLiveTurn(true);
    const controller = new AbortController();
    state.notes.abort = controller;
    const payload = { text: text, mode: state.notes.mode };
    if (skills !== null) payload.skills = skills;
    try {
      const response = await fetch(notesBase() + '/' + encodeURIComponent(state.notes.activeId) + '/messages', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (response.status === 409) {
        // Busy: the host rejected the concurrent turn. Keep the selection and
        // restore the draft instead of surfacing a raw HTTP status.
        removeChatElement(userBubble);
        state.notes.live = null;
        clearLiveBriefHost();
        clearNotesGraphLive();
        if (textOverride === undefined && els.notesInput) {
          els.notesInput.value = text;
          resizeNotesInput();
        }
        state.notes.selection = persistedSelection || (textOverride === undefined ? null : { text: text });
        renderNotesSelection();
        addNoteNotice('info', t('notesBusy'));
        showToast(t('notesBusy'));
        return;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      if (!response.body) throw new Error(t('notesFailed'));
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); } catch (_) { continue; }
          applyStreamEvent(event);
        }
      }
    } catch (error) {
      if (!(error && error.name === 'AbortError')) {
        const live = state.notes.live;
        if (!live || !live.finished) {
          handleLiveError({ message: String((error && error.message) || error) });
        }
        // §4.5: a failed injection keeps the selection for retry (and the chip
        // stays closable).
        if (persistedSelection) {
          state.notes.selection = persistedSelection;
          renderNotesSelection();
        }
      }
    } finally {
      state.notes.abort = null;
      setNoteStreaming(false);
      const live = state.notes.live;
      if (live && !live.finished) {
        finishLiveTurn(live.aborted ? { kind: 'aborted' } : { kind: 'interrupted' });
      }
      if (els.notesStatus) setText(els.notesStatus, t('notesReady'));
      void loadNotes();
    }
  }

  async function stopNoteMessage() {
    if (!state.notes.activeId) return;
    // E2: give local feedback immediately, before the host confirms the abort.
    const live = state.notes.live;
    if (live && !live.finished) {
      live.aborted = true;
      finishLiveTurn({ kind: 'aborted' });
    }
    // PT-12 §2: a stopped turn has no live badge even if the Host lingers.
    clearNotesGraphLive();
    setNoteStreaming(false);
    try {
      await apiFetch(notesBase() + '/' + encodeURIComponent(state.notes.activeId) + '/stop', { method: 'POST' });
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
    }
    if (state.notes.abort) {
      try { state.notes.abort.abort(); } catch (_) { /* ignore */ }
    }
    setNoteStreaming(false);
  }

  function openNoteHarness() {
    const url = state.notes.harnessUrl || window.location.origin + '/';
    try { window.open(url, '_blank'); } catch (_) { /* ignore */ }
  }

  function clearCompareMenu() {
    const existing = document.querySelector('.cmp-menu');
    if (existing) existing.remove();
  }

  function showCompareMenu(detail) {
    clearCompareMenu();
    const menu = document.createElement('div');
    menu.className = 'cmp-menu';
    const x = Number(detail && detail.x) || 120;
    const y = Number(detail && detail.y) || 120;
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - 220)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - 240)) + 'px';
    const seed = noteSeedFromSelection(detail);
    const selectionText = (detail && detail.text) || (seed && seed.quote) || '';
    /* PT-15 §4.5: every menu action is an injection that ends the front-end
     * component: the menu closes (the wrapper below) and the selection chip is
     * cleared when the action has consumed it. `加入当前随笔` re-seeds the chip so
     * the send path can restore it on a busy/failed turn. */
    const actions = [
      { label: t('notesMenuWrite'), run: function () {
        openNotesPanel();
        clearNotesSelection();
        void createNoteRoot(seed);
      } },
      { label: t('notesMenuQuickMark'), run: function () {
        openNotesPanel();
        clearNotesSelection();
        void createNoteChild(seed);
      } },
      { label: t('notesMenuAsk'), run: function () {
        openNotesPanel();
        clearNotesSelection();
        void createNoteRoot(seed).then(function (note) {
          if (note && selectionText) void sendNoteMessage('请针对下面这段选中的论文内容给出解释或回答：\n\n> ' + selectionText);
        });
      } },
      { label: t('notesMenuAddToCurrent'), run: function () {
        openNotesPanel();
        state.notes.selection = { text: selectionText, sentenceIds: (detail && detail.sentenceIds) || [], pairId: detail && detail.pairId };
        renderNotesSelection();
        if (!selectionText) return;
        const inject = function () { void sendNoteMessage('补充选中内容：\n\n> ' + selectionText); };
        if (state.notes.activeId) inject();
        else void createNoteRoot(seed).then(function (note) { if (note) inject(); });
      } },
      { sep: true },
      { label: t('notesMenuStartWithSelection'), run: function () {
        openNotesPanel();
        clearNotesSelection();
        void createNoteRoot(seed).then(function (note) {
          if (note && selectionText) void sendNoteMessage(selectionText);
        });
      } },
    ];
    actions.forEach(function (action) {
      if (action.sep) {
        const sep = document.createElement('div');
        sep.className = 'menu-sep';
        menu.appendChild(sep);
        return;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.addEventListener('click', function () {
        // The menu is part of the injection component: it must never survive the
        // action, even when the action itself throws synchronously.
        clearCompareMenu();
        try {
          action.run();
        } catch (error) {
          showNotice(String((error && error.message) || error), 'error');
        }
        // Defensive late close: an action may have opened another floating pane.
        clearCompareMenu();
      });
      menu.appendChild(button);
    });
    document.body.appendChild(menu);
  }

  function onCompareSelection(event) {
    const detail = (event && event.detail) || null;
    // PT-15 §4.4: while the graph console waits for a quote, the next selection
    // is delivered to it instead of becoming a composer chip.
    if (state.notes.capture) {
      if (detail && detail.text) finishCaptureSelection(detail);
      return;
    }
    state.notes.selection = detail && detail.text ? detail : null;
    renderNotesSelection();
  }

  function onCompareContextMenu(event) {
    const detail = (event && event.detail) || {};
    showCompareMenu(detail);
  }

  /* ------------------------------------------------------------- graph pane */

  function graphBase() {
    return API + '/library/documents/' + encodeURIComponent(state.docId) + '/graph';
  }

  function graphSection(title) {
    const section = document.createElement('div');
    section.className = 'graph-section';
    const heading = document.createElement('h4');
    heading.textContent = title;
    section.appendChild(heading);
    return section;
  }

  function graphLine(parent, label, value) {
    if (!value) return;
    const line = document.createElement('div');
    line.className = 'g-line';
    line.textContent = label ? label + ': ' + value : value;
    parent.appendChild(line);
  }

  /* PT-08 §C1/§C3 issue 1: the graph tab mounts U2's window.PTGraphView. The
   * module owns data fetching, layout, interaction and the inspector; workbench
   * only supplies apiFetch, the "open in note" callback and the toolbar actions
   * (refresh re-fetches through the module, export stays on /graph/export). */

  function destroyGraphView() {
    if (state.graphView) {
      try { state.graphView.destroy(); } catch (_) { /* module already disposed */ }
      state.graphView = null;
    }
    state.graphViewDocId = '';
    if (els.graphView) els.graphView.textContent = '';
  }

  function openNoteFromGraph(nodeId) {
    const noteId = String(nodeId || '').trim();
    if (!noteId) return;
    setFilesPaneVisible(true);
    setSidebarPanel('notes');
    // PT-12 §2: the full graph can show tombstones; opening a deleted note would
    // 404, so explain the recovery path instead (restore from the graph menu).
    if (noteDeletedInMeta(noteId)) {
      addNoteNotice('warn', t('notesNodeDeleted'));
      setText(els.notesGraphStatus, t('notesNodeDeleted'));
      return;
    }
    void loadNotes().then(function () { return openNote(noteId); }).catch(function (error) {
      showNotice(String((error && error.message) || error), 'error');
    });
  }

  function mountGraphView() {
    if (!state.docId) {
      setText(els.graphSummary, t('graphNeedDoc'));
      destroyGraphView();
      return null;
    }
    if (state.graphView && state.graphViewDocId === state.docId) return state.graphView;
    destroyGraphView();
    if (!els.graphView) return null;
    if (!window.PTGraphView || typeof window.PTGraphView.mount !== 'function') {
      const fallback = document.createElement('div');
      fallback.className = 'graph-view-fallback';
      fallback.textContent = t('graphUnavailable');
      els.graphView.appendChild(fallback);
      setText(els.graphSummary, t('graphUnavailable'));
      return null;
    }
    try {
      state.graphView = window.PTGraphView.mount(els.graphView, {
        docId: state.docId,
        fetchJson: apiFetch,
        lang: UI_LANG === 'en' ? 'en' : 'zh-CN',
        mode: 'full',
        onOpenNote: function (noteId) { openNoteFromGraph(noteId); },
        // PT-12 §2: any successful graph mutation invalidates the notes metadata
        // (titles/archive/tombstones) shown by the compact pane.
        onMutate: function () { void loadNotes(); },
        onError: function (error) { setText(els.graphSummary, String((error && error.message) || error)); },
      });
      state.graphViewDocId = state.docId;
      // The full graph shares the note metadata; opening a node here must also
      // mark it current in both graph surfaces.
      syncNotesGraphMeta();
      syncNotesGraphSelection();
      setText(els.graphSummary, '');
      return state.graphView;
    } catch (error) {
      setText(els.graphSummary, String((error && error.message) || error));
      return null;
    }
  }

  async function loadGraph() {
    if (!state.docId) {
      setText(els.graphSummary, t('graphNeedDoc'));
      destroyGraphView();
      return;
    }
    const view = mountGraphView();
    if (!view) return;
    try {
      await view.refresh();
    } catch (error) {
      setText(els.graphSummary, String((error && error.message) || error));
    }
  }

  async function exportGraphFile() {
    if (!state.docId) return;
    try {
      const data = await apiFetch(graphBase() + '/export');
      const blob = new Blob([JSON.stringify(data.graph, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'graph-' + state.docId + '.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
    }
  }

  /* ---------------------------------------------------------- evidence pane */

  function evidenceBase() {
    return API + '/library/documents/' + encodeURIComponent(state.docId) + '/evidence';
  }

  async function loadEvidence(query) {
    if (!state.docId) {
      setText(els.evidenceSummary, t('evidenceNeedDoc'));
      return;
    }
    try {
      const suffix = query ? '/query?query=' + encodeURIComponent(query) : '';
      const data = await apiFetch(evidenceBase() + suffix);
      if (query) {
        state.evidence = { items: (data && data.items) || [], counts: data && data.counts, search: query };
      } else {
        const evidence = (data && data.evidence) || {};
        state.evidence = { items: evidence.items || [], counts: evidence.counts, warnings: evidence.warnings };
      }
      renderEvidence();
    } catch (error) {
      setText(els.evidenceSummary, String((error && error.message) || error));
    }
  }

  function renderEvidence() {
    if (!els.evidenceList) return;
    els.evidenceList.textContent = '';
    const evidence = state.evidence;
    if (!evidence) {
      setText(els.evidenceSummary, t('evidenceEmpty'));
      return;
    }
    setText(els.evidenceSummary, (evidence.counts?.entries ?? evidence.items.length) + ' 条 · ' + (evidence.counts?.bytes ?? 0) + 'B');
    if (!evidence.items.length) {
      const empty = document.createElement('div');
      empty.className = 'file-empty';
      empty.textContent = t('evidenceEmpty');
      els.evidenceList.appendChild(empty);
      return;
    }
    evidence.items.forEach(function (item) {
      const row = document.createElement('div');
      row.className = 'graph-node';
      const kind = document.createElement('span');
      kind.className = 'g-kind';
      kind.textContent = item.kind || '?';
      const title = document.createElement('span');
      title.className = 'g-title';
      title.textContent = item.title || item.id;
      title.title = item.id;
      const id = document.createElement('span');
      id.className = 'g-snap';
      id.textContent = item.id.slice(0, 10) + '…';
      row.appendChild(kind);
      row.appendChild(title);
      row.appendChild(id);
      row.addEventListener('click', function () { void openEvidenceItem(item.id); });
      els.evidenceList.appendChild(row);
    });
  }

  async function openEvidenceItem(evidenceId) {
    if (!evidenceId || !els.evidenceDetail) return;
    try {
      const data = await apiFetch(evidenceBase() + '/' + encodeURIComponent(evidenceId));
      const entry = data.entry || {};
      const detail = els.evidenceDetail;
      detail.textContent = '';
      const head = graphSection((entry.title || entry.id) + ' · ' + (entry.kind || ''));
      graphLine(head, 'id', entry.id);
      graphLine(head, t('evidenceHash'), entry.hash);
      graphLine(head, t('evidenceBytes'), String(entry.bytes ?? ''));
      graphLine(head, t('evidenceSource'), JSON.stringify(entry.source || {}));
      graphLine(head, t('evidenceTags'), (entry.tags || []).join(', '));
      detail.appendChild(head);
      if (Array.isArray(entry.refs) && entry.refs.length) {
        const refs = graphSection(t('evidenceLinks') + ' (' + entry.refs.length + ')');
        entry.refs.forEach(function (ref) {
          const line = document.createElement('div');
          line.className = 'g-line evidence-cite';
          line.textContent = ref;
          line.addEventListener('click', function () { void openEvidenceItem(ref); });
          refs.appendChild(line);
        });
        detail.appendChild(refs);
      }
      if (data.blob && data.blob.text) {
        const body = graphSection(t('evidenceBody'));
        const pre = document.createElement('pre');
        pre.className = 'evidence-pre';
        pre.textContent = data.blob.encoding === 'base64' ? '[base64 ' + data.blob.bytes + 'B]' : data.blob.text;
        body.appendChild(pre);
        detail.appendChild(body);
      }
      setText(els.evidenceSummary, (entry.id || '') + ' · ' + (entry.bytes ?? 0) + 'B');
    } catch (error) {
      setText(els.evidenceSummary, String((error && error.message) || error));
    }
  }

  async function openEvidenceTab(evidenceId) {
    setFilesPaneVisible(true);
    setSidebarPanel('evidence');
    if (evidenceId) await openEvidenceItem(evidenceId);
  }

  async function addEvidenceFromSelection() {
    if (!state.docId) return;
    const selection = state.notes.selection;
    const text = selection && selection.text ? String(selection.text) : '';
    if (!text) {
      showNotice(t('evidenceNeedSelection'), 'error');
      return;
    }
    try {
      const noteId = state.notes.activeId || '';
      const data = await apiFetch(evidenceBase(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'quote',
          title: text.slice(0, 80),
          text,
          tags: selection.pairId ? ['pair:' + selection.pairId] : [],
          noteId,
          source: { noteId, quote: text.slice(0, 4000), pairId: selection.pairId || null },
        }),
      });
      showToast(t('evidenceAdded'));
      await loadEvidence();
      if (data && data.id) await openEvidenceItem(data.id);
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
    }
  }

  async function exportEvidenceFile() {
    if (!state.docId) return;
    try {
      const data = await apiFetch(evidenceBase() + '/export');
      const blob = new Blob([JSON.stringify(data.tree, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'evidence-' + state.docId + '.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    } catch (error) {
      showNotice(String((error && error.message) || error), 'error');
    }
  }

  /* ------------------------------------------------------ skill dock pane */

  function skillsBase() {
    return API + '/skills';
  }

  function utf8Bytes(text) {
    try { return new TextEncoder().encode(String(text || '')).length; } catch (_) { return String(text || '').length; }
  }

  function skillScopeLabel(scope) {
    return scope === 'base' ? 'base' : 'workflow';
  }

  function setSkillsStatus(text) {
    setText(els.skillsStatus, text || '');
  }

  /* Skills API may 404/500 until the host is reloaded: degrade to a readable
   * empty state, never throw out of the pane render path. */
  function skillsUnavailableText(error) {
    if (error && (error.status === 401 || error.status === 403)) return t('authFailed');
    return String((error && error.message) || error || '') || t('skillsUnavailable');
  }

  /* 404/405 on the skills routes means the host has not been reloaded yet;
   * show the friendly "API unavailable" hint instead of a raw route error. */
  function skillsApiMissing(error) {
    return Boolean(error && (error.status === 404 || error.status === 405));
  }

  function renderSkillsList() {
    if (!els.skillsList) return;
    els.skillsList.textContent = '';
    if (state.skills.error) {
      const box = document.createElement('div');
      box.className = 'file-empty';
      box.textContent = state.skills.error;
      els.skillsList.appendChild(box);
      return;
    }
    if (!state.skills.items.length) {
      const empty = document.createElement('div');
      empty.className = 'file-empty';
      empty.textContent = t('skillsEmpty');
      els.skillsList.appendChild(empty);
      return;
    }
    state.skills.items.forEach(function (item) {
      const row = document.createElement('div');
      row.className = 'skill-row'
        + (state.skills.selectedId === item.id && !state.skills.creating ? ' active' : '')
        + (item.enabled ? '' : ' off');
      row.title = item.title || item.id;
      const scope = document.createElement('span');
      scope.className = 'skill-scope' + (item.scope === 'workflow' ? ' workflow' : '');
      scope.textContent = skillScopeLabel(item.scope);
      const main = document.createElement('span');
      main.className = 'skill-main';
      const title = document.createElement('span');
      title.className = 'skill-title';
      title.textContent = item.title || item.id;
      const meta = document.createElement('span');
      meta.className = 'skill-meta';
      const bits = [item.id];
      if (Number.isFinite(Number(item.bytes))) bits.push(Number(item.bytes) + ' B');
      if (item.updatedAt) bits.push(new Date(item.updatedAt).toLocaleString());
      meta.textContent = bits.join(' · ');
      main.appendChild(title);
      main.appendChild(meta);
      row.appendChild(scope);
      row.appendChild(main);
      if (item.builtin) {
        const builtin = document.createElement('span');
        builtin.className = 'skill-builtin';
        builtin.textContent = t('skillsBuiltin');
        row.appendChild(builtin);
      }
      const toggle = document.createElement('label');
      toggle.className = 'skill-toggle';
      toggle.title = t('skillsEnabledLabel');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(item.enabled);
      checkbox.setAttribute('aria-label', t('skillsEnabledLabel') + ': ' + (item.title || item.id));
      checkbox.addEventListener('click', function (event) { event.stopPropagation(); });
      checkbox.addEventListener('change', function () { void toggleSkillEnabled(item, checkbox); });
      toggle.appendChild(checkbox);
      row.appendChild(toggle);
      row.addEventListener('click', function () { void selectSkill(item.id); });
      els.skillsList.appendChild(row);
    });
  }

  function showSkillsEditor(visible) {
    if (els.skillsEditorEmpty) els.skillsEditorEmpty.hidden = Boolean(visible);
    if (els.skillsForm) els.skillsForm.hidden = !visible;
  }

  function clearSkillEditor() {
    state.skills.selectedId = '';
    state.skills.detail = null;
    state.skills.creating = false;
    state.skills.fromComposer = false;
    showSkillsEditor(false);
    if (els.skillsEditorEmpty) els.skillsEditorEmpty.textContent = t('skillsSelectHint');
    setText(els.skillsFormStatus, '');
    renderSkillsList();
  }

  function fillSkillEditor(skill) {
    showSkillsEditor(true);
    setText(els.skillsFormStatus, '');
    if (els.skillsTitle) els.skillsTitle.value = skill.title || '';
    if (els.skillsDesc) els.skillsDesc.value = skill.description || '';
    if (els.skillsScope) els.skillsScope.value = skill.scope === 'base' ? 'base' : 'workflow';
    if (els.skillsEnabled) els.skillsEnabled.checked = Boolean(skill.enabled);
    if (els.skillsContent) els.skillsContent.value = skill.content || '';
    if (els.skillsId) {
      const bits = [t('skillsIdLabel') + ': ' + (skill.id || '')];
      if (skill.builtin) bits.push(t('skillsBuiltin'));
      if (skill.updatedAt) bits.push(new Date(skill.updatedAt).toLocaleString());
      setText(els.skillsId, bits.join(' · '));
    }
    if (els.skillsDelete) els.skillsDelete.hidden = false;
  }

  function startNewSkill() {
    state.skills.fromComposer = false;
    state.skills.selectedId = '';
    state.skills.detail = null;
    state.skills.creating = true;
    showSkillsEditor(true);
    if (els.skillsTitle) els.skillsTitle.value = '';
    if (els.skillsDesc) els.skillsDesc.value = '';
    if (els.skillsScope) els.skillsScope.value = 'workflow';
    if (els.skillsEnabled) els.skillsEnabled.checked = true;
    if (els.skillsContent) els.skillsContent.value = '';
    if (els.skillsId) setText(els.skillsId, t('skillsIdLabel') + ': (new)');
    if (els.skillsDelete) els.skillsDelete.hidden = true;
    setText(els.skillsFormStatus, '');
    renderSkillsList();
    if (els.skillsTitle) els.skillsTitle.focus();
  }

  /* PT-07 §B2: the notes composer skill dropdown has a "＋ New skill…" entry.
     It switches to the Skills tab and enters the new-skill editor; after a
     successful create the new (enabled workflow) skill is selected. */
  function startNewSkillFromComposer() {
    setFilesPaneVisible(true);
    setSidebarPanel('skills');
    startNewSkill();
    state.skills.fromComposer = true;
    if (els.skillsTitle) {
      try { els.skillsTitle.scrollIntoView({ block: 'nearest' }); } catch (_) { /* ignore */ }
      els.skillsTitle.focus();
    }
  }

  async function loadSkills() {
    if (!els.skillsList || state.skills.loading) return;
    state.skills.loading = true;
    try {
      const data = await apiFetch(skillsBase());
      state.skills.meta = data || null;
      state.skills.items = Array.isArray(data && data.skills) ? data.skills.slice() : [];
      state.skills.error = '';
      state.skills.loaded = true;
      renderSkillsList();
      const bits = [];
      if (Number.isFinite(Number(data && data.count))) bits.push(t('skillsCount') + ': ' + Number(data.count));
      if (Number.isFinite(Number(data && data.base))) bits.push('base: ' + Number(data.base));
      if (Number.isFinite(Number(data && data.workflow))) bits.push('workflow: ' + Number(data.workflow));
      setSkillsStatus(bits.join(' · '));
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      state.skills.loaded = false;
      state.skills.items = [];
      state.skills.error = skillsApiMissing(error) ? t('skillsUnavailable') : skillsUnavailableText(error);
      renderSkillsList();
      setSkillsStatus(state.skills.error);
    } finally {
      state.skills.loading = false;
      syncSkillsPreviewPicker();
    }
  }

  async function selectSkill(skillId) {
    if (!skillId) {
      clearSkillEditor();
      return;
    }
    state.skills.selectedId = skillId;
    state.skills.creating = false;
    state.skills.fromComposer = false;
    renderSkillsList();
    try {
      const data = await apiFetch(skillsBase() + '/' + encodeURIComponent(skillId));
      const skill = data && data.skill;
      if (!skill) throw new Error(t('skillsLoadFailed'));
      state.skills.detail = skill;
      fillSkillEditor(skill);
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      showNotice(skillsUnavailableText(error), 'error');
      clearSkillEditor();
    }
  }

  async function toggleSkillEnabled(item, checkbox) {
    if (!item || !item.id) return;
    const next = !item.enabled;
    checkbox.disabled = true;
    try {
      await apiFetch(skillsBase() + '/' + encodeURIComponent(item.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      item.enabled = next;
      toast(t('skillsSaved'));
      await loadSkills();
      refreshNoteSkillOptionsIfCode();
      postSync('skills');
    } catch (error) {
      checkbox.checked = Boolean(item.enabled);
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      showNotice(String((error && error.message) || error), 'error');
    } finally {
      checkbox.disabled = false;
      renderSkillsList();
    }
  }

  async function saveSkill() {
    if (state.skills.saving) return;
    const title = String(els.skillsTitle ? els.skillsTitle.value : '').trim();
    const description = String(els.skillsDesc ? els.skillsDesc.value : '').trim();
    const scope = els.skillsScope && els.skillsScope.value === 'base' ? 'base' : 'workflow';
    const enabled = Boolean(els.skillsEnabled && els.skillsEnabled.checked);
    const content = String(els.skillsContent ? els.skillsContent.value : '');
    if (!title || title.length > 120) {
      setText(els.skillsFormStatus, t('skillsRequiredTitle'));
      return;
    }
    if (!content || content.length > 200000) {
      setText(els.skillsFormStatus, t('skillsRequiredContent'));
      return;
    }
    const creating = state.skills.creating;
    const skillId = state.skills.selectedId;
    // PT-07 §B2: remember whether the editor was entered from the notes
    // composer so the created skill can be selected in the dropdown afterwards.
    const fromComposer = Boolean(state.skills.fromComposer);
    state.skills.fromComposer = false;
    if (!creating && !skillId) {
      setText(els.skillsFormStatus, t('skillsSelectHint'));
      return;
    }
    state.skills.saving = true;
    if (els.skillsSave) {
      els.skillsSave.disabled = true;
      setText(els.skillsSave, t('skillsSaving'));
    }
    setText(els.skillsFormStatus, '');
    try {
      const payload = { title: title, description: description, scope: scope, enabled: enabled, content: content };
      const path = creating ? skillsBase() : skillsBase() + '/' + encodeURIComponent(skillId);
      const data = await apiFetch(path, {
        method: creating ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const skill = (data && data.skill) || null;
      const savedId = (skill && skill.id) || skillId;
      state.skills.creating = false;
      state.skills.selectedId = savedId;
      toast(t('skillsSaved'));
      await loadSkills();
      if (savedId) await selectSkill(savedId);
      if (fromComposer && savedId) {
        // New skill created from the composer picker: refresh the workflow list
        // and append it to the explicit selection (base skills are always in).
        await loadNoteSkillOptions(true);
        if (state.notes.mode === 'code') appendSkillToComposerSelection(savedId);
      } else {
        refreshNoteSkillOptionsIfCode();
      }
      postSync('skills');
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      const message = String((error && error.message) || error || t('skillsLoadFailed'));
      setText(els.skillsFormStatus, message);
      showNotice(message, 'error');
    } finally {
      state.skills.saving = false;
      if (els.skillsSave) {
        els.skillsSave.disabled = false;
        setText(els.skillsSave, t('skillsSave'));
      }
    }
  }

  async function deleteSkill() {
    const skillId = state.skills.selectedId;
    if (!skillId) return;
    const title = (state.skills.detail && state.skills.detail.title) || skillId;
    if (typeof window.confirm === 'function' && !window.confirm(t('skillsConfirmDelete') + '\n' + title)) return;
    try {
      await apiFetch(skillsBase() + '/' + encodeURIComponent(skillId), { method: 'DELETE' });
      toast(t('skillsDeleted'));
      clearSkillEditor();
      await loadSkills();
      refreshNoteSkillOptionsIfCode();
      postSync('skills');
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      showNotice(String((error && error.message) || error), 'error');
    }
  }

  async function restoreBuiltinSkills() {
    try {
      const data = await apiFetch(skillsBase() + '/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const restored = Array.isArray(data && data.restored) ? data.restored : [];
      toast(restored.length ? t('skillsRestored') + ' × ' + restored.length : t('skillsRestoreNone'));
      await loadSkills();
      refreshNoteSkillOptionsIfCode();
      postSync('skills');
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      showNotice(String((error && error.message) || error), 'error');
    }
  }

  /* PT-08 §C3 issue 5: the skills dock preview narrows the workflow set with the
   * same multi-select semantics as the composer: null = auto (legacy `{mode}`
   * body), an explicit array = `{mode, skills}` for POST /api/skills/preview. */
  function skillPreviewItems() {
    return (Array.isArray(state.skills.items) ? state.skills.items : [])
      .filter(function (item) { return item && item.scope === 'workflow' && item.enabled; })
      .map(function (item) { return { id: item.id, title: item.title || item.id }; });
  }

  function pruneSkillPreviewSelection() {
    const selection = state.skills.previewSelection;
    if (selection === null) return null;
    const known = Object.create(null);
    skillPreviewItems().forEach(function (item) { known[item.id] = true; });
    const next = selection.filter(function (id) { return Boolean(known[id]); });
    if (selection.length && !next.length) return null;
    return next;
  }

  function ensureSkillsPreviewPicker() {
    if (!els.skillsPreviewPicker || !window.PTSkillPicker || typeof window.PTSkillPicker.create !== 'function') return null;
    if (state.skills.previewPicker) return state.skills.previewPicker;
    try {
      state.skills.previewPicker = window.PTSkillPicker.create({
        container: els.skillsPreviewPicker,
        lang: UI_LANG,
        label: t('skillsPreviewPickerLabel'),
        items: skillPreviewItems(),
        selected: state.skills.previewSelection,
        allowAll: true,
        onChange: function (selection) {
          state.skills.previewSelection = normalizeSkillSelection(selection);
          syncSkillsPreviewPicker();
        },
      });
    } catch (error) {
      state.skills.previewPicker = null;
      if (window.console && console.warn) console.warn('[workbench] preview skill picker unavailable:', error && error.message);
    }
    return state.skills.previewPicker;
  }

  function syncSkillsPreviewPicker() {
    state.skills.previewSelection = pruneSkillPreviewSelection();
    const picker = ensureSkillsPreviewPicker();
    if (!picker) return;
    picker.setItems(skillPreviewItems());
    picker.setSelected(state.skills.previewSelection);
  }

  /* null = auto / omit `skills`; array (possibly empty) = explicit subset. */
  function skillPreviewSelectionForSend() {
    const selection = state.skills.previewSelection;
    if (!Array.isArray(selection)) return null;
    const items = skillPreviewItems();
    const valid = selection.filter(function (id) {
      return items.some(function (item) { return item.id === id; });
    });
    if (selection.length && !valid.length) {
      state.skills.previewSelection = null;
      syncSkillsPreviewPicker();
      showToast(t('notesSkillFallback'));
      return null;
    }
    return valid;
  }

  function renderSkillPreview() {
    const preview = state.skills.preview;
    const hasText = Boolean(preview.text);
    const skills = Array.isArray(preview.skills) ? preview.skills : [];
    const ids = skills.map(function (item) { return item && item.id; }).filter(Boolean);
    const chars = Number.isFinite(Number(preview.chars)) ? Number(preview.chars) : String(preview.text || '').length;
    if (els.skillsPreviewText) {
      els.skillsPreviewText.hidden = !hasText;
      els.skillsPreviewText.value = preview.text || '';
    }
    // PT-07 §B2: injection has no character/token budget; show the injected
    // character count and "no limit" instead of a budget/clipping warning.
    if (els.skillsPreviewMeta) {
      const bits = [];
      if (hasText) {
        bits.push(t('skillsPreviewInjected') + ' ' + chars + ' ' + t('skillsPreviewChars')
          + ' · ' + t('skillsPreviewUnlimited'));
        if (ids.length) bits.push(ids.join(', '));
      }
      setText(els.skillsPreviewMeta, bits.join(' · '));
    }
    if (els.skillsPreviewWarn) {
      els.skillsPreviewWarn.hidden = true;
      els.skillsPreviewWarn.textContent = '';
    }
    if (els.skillsPreviewEmpty) {
      els.skillsPreviewEmpty.hidden = hasText;
      if (!hasText) els.skillsPreviewEmpty.textContent = preview.error || t('skillsPreviewEmpty');
    }
    if (els.skillsPreviewBytes) {
      const bits = [];
      if (preview.error) {
        bits.push(preview.error);
      } else if (hasText) {
        bits.push(preview.mode === 'code' ? t('skillsPreviewModeCode') : t('skillsPreviewModeChat'));
        bits.push(Number(preview.bytes) + ' bytes');
      }
      setText(els.skillsPreviewBytes, bits.join(' · '));
    }
  }

  async function previewSkillContext() {
    const mode = els.skillsPreviewMode && els.skillsPreviewMode.value === 'code' ? 'code' : 'chat';
    if (els.skillsPreviewRun) els.skillsPreviewRun.disabled = true;
    const selection = skillPreviewSelectionForSend();
    const body = { mode: mode };
    if (selection !== null) body.skills = selection;
    try {
      const data = await apiFetch(skillsBase() + '/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const context = (data && data.context) || {};
      const text = String(context.text || '');
      const chars = context.budget && Number.isFinite(Number(context.budget.usedChars))
        ? Number(context.budget.usedChars)
        : text.length;
      state.skills.preview = {
        mode: mode,
        text: text,
        chars: chars,
        bytes: Number(context.bytes) || utf8Bytes(text),
        error: '',
        loaded: true,
        skills: Array.isArray(context.skills) ? context.skills : [],
      };
      renderSkillPreview();
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      state.skills.preview = {
        mode: mode,
        text: '',
        chars: 0,
        bytes: 0,
        error: skillsApiMissing(error) ? t('skillsUnavailable') : skillsUnavailableText(error),
        loaded: true,
        skills: [],
      };
      renderSkillPreview();
    } finally {
      if (els.skillsPreviewRun) els.skillsPreviewRun.disabled = false;
    }
  }

  /* -------------------------------------------------------------- wiring */

  function onReaderMessage(event) {
    if (!event || event.origin !== window.location.origin) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'pt:reader-ready') {
      state.readerReady = true;
      clearTimeout(state.readerTimer);
      clearNotice();
      if (typeof data.compare === 'boolean') state.compare = data.compare;
      if (Number.isFinite(Number(data.zoomSrc))) state.zoomSrc = Number(data.zoomSrc);
      if (Number.isFinite(Number(data.zoomTgt))) state.zoomTgt = Number(data.zoomTgt);
      syncCompareUi();
      syncStatus();
      queueViewerSave({ compare: state.compare, zoomSrc: state.zoomSrc, zoomTgt: state.zoomTgt });
      return;
    }
    if (data.type === 'pt:compare-state') {
      if (typeof data.on === 'boolean') state.compare = data.on;
      // Compatibility: older readers piggy-backed zoom fields on this message.
      if (Number.isFinite(Number(data.zoomSrc))) state.zoomSrc = Number(data.zoomSrc);
      if (Number.isFinite(Number(data.zoomTgt))) state.zoomTgt = Number(data.zoomTgt);
      syncCompareUi();
      syncStatus();
      queueViewerSave({ compare: state.compare, zoomSrc: state.zoomSrc, zoomTgt: state.zoomTgt });
      return;
    }
    if (data.type === 'pt:zoom-state') {
      if (Number.isFinite(Number(data.src))) state.zoomSrc = Number(data.src);
      if (Number.isFinite(Number(data.tgt))) state.zoomTgt = Number(data.tgt);
      syncCompareUi();
      syncStatus();
      queueViewerSave({ zoomSrc: state.zoomSrc, zoomTgt: state.zoomTgt });
    }
  }

  function wireButtons() {
    if (els.compare) {
      els.compare.addEventListener('click', function () {
        // Contract §1: while the job is still running the control only reports
        // progress; toggling would have to mount a half-built compare view.
        if (isTranslating() && state.frameKind !== 'reader') {
          toast(translatingText());
          return;
        }
        state.compare = !state.compare;
        syncCompareUi();
        queueViewerSave({ compare: state.compare });
        if (compareActive() && window.PTCompare) {
          try {
            window.PTCompare.setMode(state.compare ? 'compare' : 'single');
            // Keep the mounted renderer: update the frame identity to the new mode
            // so syncFrame does not remount the whole document just to flip
            // compare/single (renderer.setMode() already rebuilt the panes).
            state.frameSrc = 'compare:' + readerJobId() + ':' + (state.compare ? 'dual' : 'single');
          } catch (_) {
            // A failed live mode switch must fall back to the normal remount path.
            state.frameSrc = '';
          }
          syncFrame();
          syncHeader();
          syncStatus();
        } else if (state.readerReady) {
          sendToFrame({ type: 'pt:set-compare', on: state.compare });
        }
      });
    }
    if (els.autoAlign) {
      els.autoAlign.addEventListener('click', function () {
        // PT-17 §4.2: persistence is local to this window; reader.html reads the
        // same key on its next load (no live cross-window sync is required).
        state.autoAlign = !state.autoAlign;
        persistAutoAlign(state.autoAlign);
        syncCompareUi();
        if (compareActive() && window.PTCompare && typeof window.PTCompare.setAutoAlign === 'function') {
          try { window.PTCompare.setAutoAlign(state.autoAlign); } catch (_) { /* renderer keeps old mode */ }
        }
      });
    }
    window.addEventListener('pt-compare-select', function () {
      syncStatus();
    });
    if (els.zoomSrc) {
      els.zoomSrc.addEventListener('input', function () {
        state.zoomSrc = Number(els.zoomSrc.value) || 100;
        syncCompareUi();
        queueViewerSave({ zoomSrc: state.zoomSrc });
        if (compareActive() && window.PTCompare) window.PTCompare.setZoom(state.zoomSrc, state.zoomTgt);
        else if (state.readerReady) sendToFrame({ type: 'pt:set-zoom', src: state.zoomSrc });
      });
    }
    if (els.zoomTgt) {
      els.zoomTgt.addEventListener('input', function () {
        state.zoomTgt = Number(els.zoomTgt.value) || 100;
        syncCompareUi();
        queueViewerSave({ zoomTgt: state.zoomTgt });
        if (compareActive() && window.PTCompare) window.PTCompare.setZoom(state.zoomSrc, state.zoomTgt);
        else if (state.readerReady) sendToFrame({ type: 'pt:set-zoom', tgt: state.zoomTgt });
      });
    }
    if (els.refresh) els.refresh.addEventListener('click', function () { bumpVersion(); });
    if (els.translate) els.translate.addEventListener('click', function () { void startTranslation(); });
    if (els.file) els.file.addEventListener('click', function () {
      setFilesPaneVisible(true);
      if (els.paneTitle) setText(els.paneTitle, t('files'));
      void loadFiles(state.filePath);
      void loadOutputs();
    });
    if (els.sidebarToggle) els.sidebarToggle.addEventListener('click', function () { toggleSidebar(); });
    if (els.back) els.back.addEventListener('click', function () {
      state.fileView = null;
      state.frameSrc = '';
      syncFrame();
      syncHeader();
      syncStatus();
    });
    if (els.filesUp) els.filesUp.addEventListener('click', function () {
      var parts = String(state.filePath || '').split('/').filter(Boolean);
      parts.pop();
      void loadFiles(parts.join('/'));
    });
    if (els.filesRefresh) els.filesRefresh.addEventListener('click', function () {
      void loadFiles(state.filePath);
      void loadOutputs();
    });
    if (els.filesNewdir) els.filesNewdir.addEventListener('click', function () { void createWorkspaceFolder(); });
    if (els.filesUpload) els.filesUpload.addEventListener('change', function () {
      // Snapshot the live FileList before clearing the input: in Chromium the
      // FileList empties as soon as input.value is reset, which would silently
      // upload nothing (same root cause as the console library upload bug).
      var snapshot = Array.prototype.slice.call(els.filesUpload.files || []);
      try { els.filesUpload.value = ''; } catch (_) { /* ignore */ }
      void uploadFilesToWorkspace(snapshot);
    });
    if (els.frame) els.frame.addEventListener('load', function () {
      // The reader announces itself via postMessage; PDF/source frames do not.
      if (state.frameKind !== 'reader') { state.readerReady = false; syncCompareUi(); }
    });
    if (els.tabFiles) els.tabFiles.addEventListener('click', function () { setSidebarPanel('files'); });
    if (els.tabNotes) els.tabNotes.addEventListener('click', function () { openNotesPanel(); });
    if (els.tabGraph) els.tabGraph.addEventListener('click', function () {
      setFilesPaneVisible(true);
      setSidebarPanel('graph');
    });
    if (els.graphRefresh) els.graphRefresh.addEventListener('click', function () { void loadGraph(); });
    if (els.graphExport) els.graphExport.addEventListener('click', function () { void exportGraphFile(); });
    if (els.tabEvidence) els.tabEvidence.addEventListener('click', function () {
      setFilesPaneVisible(true);
      setSidebarPanel('evidence');
    });
    if (els.tabSkills) els.tabSkills.addEventListener('click', function () {
      setFilesPaneVisible(true);
      setSidebarPanel('skills');
    });
    if (els.skillsRefresh) els.skillsRefresh.addEventListener('click', function () { void loadSkills(); });
    if (els.skillsNew) els.skillsNew.addEventListener('click', function () { startNewSkill(); });
    if (els.skillsRestore) els.skillsRestore.addEventListener('click', function () { void restoreBuiltinSkills(); });
    if (els.skillsSave) els.skillsSave.addEventListener('click', function () { void saveSkill(); });
    if (els.skillsDelete) els.skillsDelete.addEventListener('click', function () { void deleteSkill(); });
    if (els.skillsPreviewRun) els.skillsPreviewRun.addEventListener('click', function () { void previewSkillContext(); });
    if (els.skillsForm) els.skillsForm.addEventListener('submit', function (event) { event.preventDefault(); });
    if (els.evidenceRefresh) els.evidenceRefresh.addEventListener('click', function () { void loadEvidence(); });
    if (els.evidenceAdd) els.evidenceAdd.addEventListener('click', function () { void addEvidenceFromSelection(); });
    if (els.evidenceExport) els.evidenceExport.addEventListener('click', function () { void exportEvidenceFile(); });
    if (els.evidenceSearch) {
      let searchTimer = null;
      els.evidenceSearch.addEventListener('input', function () {
        clearTimeout(searchTimer);
        const value = els.evidenceSearch.value.trim();
        searchTimer = setTimeout(function () { void loadEvidence(value); }, 250);
      });
    }
    if (els.notes) {
      els.notes.addEventListener('click', function () {
        openNotesPanel();
        void createNoteRoot(state.notes.selection);
      });
    }
    if (els.notesNew) els.notesNew.addEventListener('click', function () { void createNoteRoot(state.notes.selection); });
    if (els.notesRefresh) els.notesRefresh.addEventListener('click', function () { void loadNotes(); });
    // PT-12 §2: compact graph toolbar. The expand action is the always-visible
    // way to the full graph tab (the module's own bar also has an expand button
    // wired through the mount onExpand callback).
    if (els.notesGraphExpand) els.notesGraphExpand.addEventListener('click', function () { expandNotesGraph(); });
    if (els.notesGraphRefresh) els.notesGraphRefresh.addEventListener('click', function () {
      void loadNotes();
      refreshNotesGraph();
    });
    if (els.notesSend) els.notesSend.addEventListener('click', function () { void sendNoteMessage(); });
    if (els.notesStop) els.notesStop.addEventListener('click', function () { void stopNoteMessage(); });
    if (els.notesHarness) els.notesHarness.addEventListener('click', function () { openNoteHarness(); });
    if (els.noteModeChat) els.noteModeChat.addEventListener('click', function () { setNoteMode('chat', true); });
    if (els.noteModeCode) els.noteModeCode.addEventListener('click', function () { setNoteMode('code', true); });
    // §4.3: todo dock header toggles the list (dock itself is default expanded).
    if (els.notesTodoHead) els.notesTodoHead.addEventListener('click', function () { toggleNoteTodoDock(); });
    if (els.notesInput) {
      els.notesInput.addEventListener('input', function () { resizeNotesInput(); });
      els.notesInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void sendNoteMessage();
        }
      });
    }
    // §4.2: a viewport resize recomputes the composer max height / current size.
    window.addEventListener('resize', debounce(function () { resizeNotesInput(); }, 120));
    // PT-15 §4.4: the notes graph panel's width/drawer mode follows the pane.
    window.addEventListener('resize', debounce(function () {
      ensureNotesGraphRoom();
      applyNotesGraphLayout(false);
      ensureNotesGraphMounted();
    }, 160));
    window.addEventListener('pt-compare-selection', onCompareSelection);
    window.addEventListener('pt-compare-contextmenu', onCompareContextMenu);
    // PT-15 §4.4: graph mutations from any producer (compact console, full tab
    // module, popped-out window through BroadcastChannel) refresh this window.
    window.addEventListener('pt-graph-changed', onGraphChangedEvent);
    if (els.captureCancel) {
      els.captureCancel.addEventListener('click', function () { finishCaptureSelection(null); });
    }
    document.addEventListener('click', function (event) {
      if (!event.target || !event.target.closest || !event.target.closest('.cmp-menu')) clearCompareMenu();
      // PT-15 §4.6: a click on the preview backdrop (not the dialog) closes it.
      if (els.notePreview && !els.notePreview.hidden && event.target === els.notePreview) closeNotePreview();
    });
    window.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (els.notePreview && !els.notePreview.hidden) { closeNotePreview(); return; }
      if (state.notes.capture) { finishCaptureSelection(null); return; }
      clearCompareMenu();
    });
    window.addEventListener('message', onReaderMessage);
    document.addEventListener('visibilitychange', function () {
      // A window that becomes visible again must re-read the host immediately;
      // cross-window invalidations may have been missed while it was hidden.
      if (!document.hidden) scheduleExternalRefresh('', true);
    });
  }

  var SIDEBAR_DEFAULT_WIDTH = 420;
  var SIDEBAR_MIN_WIDTH = 280;
  var SIDEBAR_MAX_WIDTH = 1200;

  function wireSplitter() {
    if (!els.splitter) return;
    var dragging = false;
    function setFromX(clientX) {
      var width = window.innerWidth - clientX;
      width = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.min(width, Math.round(window.innerWidth * 0.62))));
      state.sidebarWidth = width;
      applySidebarWidth();
      // PT-15 §4.4: the graph panel re-measures against the resized notes pane.
      if (els.notesPanel && !els.notesPanel.hidden) applyNotesGraphLayout(false);
    }
    // Discoverability: the handle carries the drag/reset hint as tooltip and as
    // its accessible name (it is a focusable separator).
    els.splitter.setAttribute('title', t('sidebarResizeTitle') + '（' + t('sidebarResizeReset') + '）');
    els.splitter.setAttribute('aria-label', t('sidebarResizeTitle'));
    els.splitter.setAttribute('role', 'separator');
    els.splitter.setAttribute('aria-orientation', 'vertical');
    els.splitter.addEventListener('pointerdown', function (event) {
      dragging = true;
      els.splitter.classList.add('dragging');
      // A drag must track the pointer 1:1; the 220ms collapse transition would
      // otherwise lag behind and feel rubber-banded.
      if (els.main) els.main.classList.add('resizing');
      try { els.splitter.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
      event.preventDefault();
    });
    els.splitter.addEventListener('pointermove', function (event) {
      if (!dragging) return;
      setFromX(event.clientX);
    });
    function stop() {
      if (!dragging) return;
      dragging = false;
      els.splitter.classList.remove('dragging');
      if (els.main) els.main.classList.remove('resizing');
      queueViewerSave({ sidebarWidth: state.sidebarWidth });
    }
    els.splitter.addEventListener('pointerup', stop);
    els.splitter.addEventListener('pointercancel', stop);
    els.splitter.addEventListener('lostpointercapture', stop);
    els.splitter.addEventListener('dblclick', function () {
      state.sidebarWidth = SIDEBAR_DEFAULT_WIDTH;
      applySidebarWidth();
      queueViewerSave({ sidebarWidth: state.sidebarWidth });
    });
    els.splitter.addEventListener('keydown', function (event) {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return;
      event.preventDefault();
      if (event.key === 'Home') state.sidebarWidth = SIDEBAR_DEFAULT_WIDTH;
      else state.sidebarWidth += event.key === 'ArrowLeft' ? 24 : -24;
      state.sidebarWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, state.sidebarWidth));
      applySidebarWidth();
      queueViewerSave({ sidebarWidth: state.sidebarWidth });
    });
  }

  function wireGeometry() {
    function saveGeometry() {
      if (!state.viewerKey) return;
      var geometry = {
        width: Math.round(window.outerWidth) || undefined,
        height: Math.round(window.outerHeight) || undefined,
        left: Math.round(window.screenX) || 0,
        top: Math.round(window.screenY) || 0,
      };
      Object.keys(geometry).forEach(function (key) { if (geometry[key] === undefined) delete geometry[key]; });
      queueViewerSave(geometry);
    }
    // The layout itself is percentage/flex based, so a resize re-fits the PDF
    // iframe and the compare panes without any JS measuring: there are no stale
    // fixed pixel heights to update. Only window geometry is persisted.
    window.addEventListener('resize', debounce(saveGeometry, 600));
    window.addEventListener('beforeunload', function () {
      try { flushViewerSave(true); } catch (_) { /* ignore */ }
    });
  }

  async function boot() {
    applySidebarWidth();
    // Restore the persisted collapse state before the first paint, without
    // persisting it again (no user action happened yet).
    setSidebarVisible(!readSidebarCollapsed(), { persist: false });
    wireButtons();
    wireSplitter();
    wireGeometry();
    wireCrossWindowSync();
    // PT-15 §4.4/§4.6: graph-panel geometry + composer attachment wiring.
    state.notes.graphWidth = readNotesGraphWidth();
    wireNotesGraphPanel();
    wireNoteAttachmentUi();
    // PT-19 §5.3: composer-adjacent persistent file memory (per-note).
    wireNoteMemoryUi();
    applyNotesGraphLayout(false);
    syncNoteModeUi();
    resetNotesInput();
    applyNoteTodoCollapsed();
    clearLiveBriefHost();
    syncSkillsPreviewPicker();
    if (els.skillsEditorEmpty) setText(els.skillsEditorEmpty, t('skillsSelectHint'));
    if (els.skillsPreviewEmpty) setText(els.skillsPreviewEmpty, t('skillsPreviewEmpty'));
    // Enabling the width transition only after the initial layout settles stops
    // the sidebar from sliding on every reload/window open.
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (els.main) els.main.classList.remove('no-anim');
      });
    });
    // health.defaults is the shared fallback for translation options.
    void loadHealthDefaults();

    // PT-07 §C3: ask the host for the process-scoped active view before loading
    // anything. When the endpoint exists it is the ONLY authority for which
    // paper this window shows (the URL doc/job may be a stale restored value);
    // the URL params remain the fallback for older hosts (404/405).
    var probeStatus = 'error';
    var probePayload = null;
    try {
      probePayload = await fetchActiveView();
      probeStatus = 'ok';
    } catch (error) {
      if (error && (error.status === 401 || error.status === 403)) handleAuthFailure(error);
      probeStatus = activeViewApiMissing(error) ? 'missing' : 'error';
    }
    if (probeStatus === 'ok') {
      applyActiveViewPayload(probePayload);
      updateUrlForActiveView();
      if (!state.viewerKey) {
        // Authoritative empty view: honest empty state (no "missing/retry"
        // error). The plugin-global skills tab stays reachable.
        state.viewEmpty = true;
        renderAll();
        scheduleActiveViewPoll();
        if (skillsParam) {
          setFilesPaneVisible(true);
          setSidebarPanel('skills');
        }
        return;
      }
    } else {
      // Old host or a transient failure: keep the pre-PT-07 URL behavior so the
      // window still opens the paper it was asked for.
      setViewTarget(urlDocParam, urlJobParam);
      if (!state.viewerKey) {
        showNotice(t('missingText'), 'error', t('retry'), function () { window.location.reload(); });
        setText(els.emptyTitle, t('missing'));
        setText(els.emptyText, t('missingText'));
        syncHeader();
        syncStatus();
        return;
      }
    }
    setText(els.statusText, t('loading'));
    await loadViewerState();
    applySidebarWidth();
    await loadData(true);
    renderAll();
    state.lastSig = state.lastSig || buildViewSignature();
    schedulePoll();
    scheduleActiveViewPoll();
    if (notesParam && notesAvailable()) {
      openNotesPanel();
      void createNoteRoot(null);
    } else if (notesParam) {
      showNotice(t('notesNeedDoc'), 'error');
    } else if (graphParam && state.docId) {
      setFilesPaneVisible(true);
      setSidebarPanel('graph');
    } else if (evidenceParam && state.docId) {
      setFilesPaneVisible(true);
      setSidebarPanel('evidence');
    } else if (skillsParam) {
      // Skill dock is plugin-global: it opens without a library document.
      setFilesPaneVisible(true);
      setSidebarPanel('skills');
    }
  }

  void boot();
})();
