/**
 * PT-08 C1 / PT-12 A — document note-graph visualization module (U2 / graph-ui).
 *
 * Self-contained, no build step, single file. Everything it needs lives in
 * graph-view.css and is scoped under .pt-gv (dialog/menu/toast/overlay are
 * body-level siblings styled by the same file).
 *
 *   var view = window.PTGraphView.mount(containerEl, {
 *     docId: 'doc-...',
 *     fetchJson: apiFetch,          // (path, options?) => Promise<json>
 *     onOpenNote: function (noteId) {},   // optional: "在随笔中打开"
 *     onError: function (error) {},       // optional
 *     lang: 'zh-CN' | 'en',               // optional
 *     mode: 'full' | 'compact',           // PT-12: compact = sidebar mini graph
 *     storageKey: 'pt.compactGraph',      // optional compact fit/zoom preference
 *     onSelectNode: function (id) {},     // compact single click (no inspector)
 *     onExpand: function () {},           // compact "expand" (host switches tab)
 *     onMutate: function (info) {},       // {op,nodeId?,edgeId?,result} after a write
 *     showDeleted: false,                 // initial tombstone visibility
 *     live: true                          // show live status badges (compact)
 *   });
 *   view.refresh(); view.focusNode(id); view.destroy(); view.element;
 *   view.setCurrent(id); view.setShowDeleted(bool); view.getShowDeleted();
 *   view.setNoteMeta(map); view.setLiveStatus(status|null); view.expand();
 *   view.deleteNode(id); view.restoreNode(id); view.purgeNode(id);
 *   view.renameNode(id);
 *   view.reparentNode(id); view.removeEdge(edgeId);
 *   view.openAudit(nodeId); view.refreshAudit(nodeId);
 *
 * Data (host is the single authority, see docs/architecture/reader-notes.md §3.7):
 *   GET  <base>/graph/export          -> {ok, graph:{nodes,edges,snapshots,...}, summary}
 *   GET  <base>/graph/nodes/<id>      -> {ok, node, incoming, outgoing, context, snapshots}
 *   GET  <base>/graph/edges/<id>      -> {ok, edge, snapshots}        (not needed: export carries edges)
 *   GET  <base>/graph/audit?nodeId=&limit=20  -> {ok, entries, hasMore, next, warnings}
 *   GET  /paper-translator/api/graph-ui-prefs -> {ok, prefs:{skipDeleteConfirm}}
 *   PUT  /paper-translator/api/graph-ui-prefs  body {skipDeleteConfirm:boolean}
 *   POST <base>/graph/patches         body {ops:[...]}  (updateNode / removeNode /
 *        restoreNode / purgeNode / removeEdge / reparentNode; see PT-11 lib/graph.js)
 *
 * PT-12 client-side visibility: /graph/export carries the raw graph (tombstoned
 * nodes plus removed/dangling edges) and the visible summary. Deleted nodes and
 * removed/dangling edges are hidden by default and shown as tombstones when
 * `showDeleted` is on; an edge whose endpoint node is missing from the export is
 * never drawn.
 *
 * Security: every model/user supplied string is written with textContent (or
 * SVG createElementNS + textContent). There is no innerHTML in this file. Host
 * writes are explicit GraphPatch ops (rename/delete/restore/reparent/removeEdge).
 */
(function (global) {
  'use strict';

  var doc = global && global.document;
  if (!doc) return;

  var API_PREFIX = '/paper-translator/api';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  // Graph drawing constants (deterministic layered layout: rank = depth, top-down).
  var NODE_W = 176;
  var NODE_H = 48;
  var COL_GAP = 212;      // horizontal distance between leaf slots
  var RANK_STEP = 104;    // vertical distance between depth ranks
  var WORLD_PAD = 44;
  var MIN_SCALE = 0.08;
  var MAX_SCALE = 2.4;
  var FIT_MAX_SCALE = 1.35;
  // Fit must keep node labels roughly legible even in a ~420px sidebar; when the
  // whole graph would shrink below this, the view is centred at a readable scale
  // and the user pans / clicks nodes (which auto-zooms) to inspect the rest.
  var FIT_MIN_READABLE = 0.34;
  var READABLE_SCALE = 0.9;
  var FIT_PADDING = 26;

  var INSTANCE_SEQ = 0;

  var EDGE_TYPES = ['parent', 'branch', 'selection', 'quote', 'reply', 'reference', 'embed'];

  // Single source of truth for edge colour/dash; used for both SVG attributes
  // and the legend samples (kept in JS because markers need the same colour).
  var EDGE_STYLES = {
    parent:    { color: '#2f6feb', dash: '',           width: 1.7 },
    branch:    { color: '#7c3aed', dash: '7 3',        width: 1.6 },
    selection: { color: '#0d9488', dash: '',           width: 1.6 },
    quote:     { color: '#b45309', dash: '2 3',        width: 1.6 },
    reply:     { color: '#db2777', dash: '',           width: 1.6 },
    reference: { color: '#64748b', dash: '1 4',        width: 1.4 },
    embed:     { color: '#ea580c', dash: '9 3 2 3',    width: 1.4 }
  };

  // Edges that express the document hierarchy (the host keeps them acyclic);
  // reference/embed are cross links and never decide the layout.
  var HIERARCHY_TYPES = { parent: true, branch: true, selection: true, quote: true, reply: true };
  // PT-12: the host's STRUCTURE_EDGE_TYPES (lib/graph.js) also treats `embed` as
  // a tree edge for parent-chain/descendant walks; delete/prune/reparent
  // computations must use the host's set so the UI preview matches the server.
  var STRUCTURE_EDGE_TYPES = { parent: true, branch: true, selection: true, quote: true, reply: true, embed: true };
  var TYPE_RANK = { parent: 0, branch: 1, selection: 2, quote: 3, reply: 4, reference: 5, embed: 6 };

  // PT-12: removal policy values understood by the PT-11 host, audit page size,
  // reason/live-label budgets enforced by the host and by the compact layout.
  var REMOVE_POLICIES = { refuse: true, cascade: true, prune: true };
  var AUDIT_LIMIT = 20;
  var MAX_REASON = 500;
  var MAX_LIVE_LABEL = 40;
  var PREF_SAVE_DELAY = 260;
  // PT-20: host process-local graph UI preferences ("本次启动不再提示" /
  // "don't ask again until restart"). A UI convenience only, never graph truth.
  var GRAPH_UI_PREFS_PATH = API_PREFIX + '/graph-ui-prefs';

  var DICT = {
    'zh-CN': {
      overlayTitle: '图 · 大图审阅',
      collapse: '收起',
      canvasLabel: '随笔图。可拖拽平移、滚轮缩放，点击节点或边查看详情。',
      loading: '正在加载图…',
      loadFailed: '图加载失败',
      loadFailedHint: '请检查连接后重试。',
      retry: '重试',
      refresh: '刷新',
      refreshFailed: '刷新失败',
      fetchUnavailable: '未提供 fetchJson，无法读取图数据。',
      needDoc: '尚未选择文档。',
      fit: '适应',
      fitTitle: '适应窗口',
      reset: '重置',
      resetTitle: '重置视图（清除过滤并适应窗口）',
      zoomIn: '放大',
      zoomOut: '缩小',
      zoomHint: '整图较大时会保持可读缩放；点击/双击节点自动放大，滚轮可继续缩放。',
      expand: '展开',
      expandTitle: '展开大图',
      searchPlaceholder: '搜索节点标题',
      searchLabel: '搜索节点',
      searchMatches: '命中 {n}',
      searchNone: '无匹配',
      rootFilterLabel: '按根过滤',
      rootFilterAll: '全部根（{n}）',
      orphanGroup: '独立节点组',
      legend: '图例',
      stats: '{nodes} 节点 · {edges} 边 · {roots} 根',
      statsFiltered: '显示 {shown}/{total} 节点 · {edges} 边',
      statsDangling: ' · {n} 悬空边已隐藏',
      statsOrphan: ' · {n} 条边引用缺失节点已隐藏',
      emptyTitle: '这张图还没有节点',
      emptyText: '在「随笔」里新建或打开随笔节点后，这里会自动出现节点与边。',
      warnings: '图数据警告',
      node: '节点',
      edge: '边',
      close: '关闭',
      openNote: '在随笔中打开',
      centerNode: '居中',
      rename: '改名',
      renameSave: '保存',
      renameCancel: '取消',
      renameEmpty: '标题不能为空。',
      renameSaving: '保存中…',
      renameSaved: '已保存',
      renameFailed: '保存失败：{msg}',
      detailLoading: '正在加载节点详情…',
      detailFailed: '节点详情加载失败，已显示导出图里的基础信息。',
      sectionMeta: '基本信息',
      fieldId: 'id',
      fieldKind: '类型',
      fieldRoot: '根',
      fieldSession: '会话',
      fieldSnapshot: '快照',
      fieldCreated: '创建',
      fieldUpdated: '更新',
      // PT-15 §4.3: the user/agent-facing edge relation label.
      fieldEdgeLabel: '关系',
      edgeLabelMenu: '关系标签',
      kindRoot: '根节点',
      kindNote: '随笔节点',
      kindRootShort: '根',
      kindNoteShort: '笔',
      sectionScene: '工作场景 workScene',
      fieldObjective: 'objective',
      fieldLastAssistant: 'lastAssistant',
      fieldArtifacts: 'artifacts',
      fieldSelection: 'selection',
      fieldQuote: 'quote',
      fieldSentenceIds: 'sentenceIds',
      fieldPairId: 'pairId',
      fieldPage: 'page',
      none: '无',
      sectionContext: '父链 context',
      contextLocal: '父链（本地推导，host 未提供 context）',
      contextBytes: 'host 注入的父链 context · {n} 字节',
      noContext: '没有父链（根节点），或 host 未提供 context。',
      sectionNodeEdges: '相邻节点与边',
      noNodeEdges: '没有相邻边。',
      incoming: '入边',
      outgoing: '出边',
      edgeDangling: '悬空',
      edgeInfo: '边详情',
      sectionTransition: 'transition',
      sectionDelta: 'delta',
      sectionChecksum: 'checksum',
      sectionSnapshots: '快照引用',
      baseSnapshot: 'baseSnapshot',
      childSnapshot: 'childSnapshot',
      hasSnapshot: '含快照',
      deletedNeighbor: '该节点已软删除，不在图中。',
      nodeUnavailable: '节点不在当前图中（可能已软删除）。',
      edgeUnavailable: '边不在当前图中（可能悬空）。',
      snapshotBytes: '{n} B',
      snapshotAt: '创建于 {time}',
      menuCenter: '居中显示',
      menuDetails: '查看详情',
      menuOpen: '在随笔中打开',
      edgeType_parent: '父边',
      edgeType_branch: '分支',
      edgeType_selection: '选段',
      edgeType_quote: '引文',
      edgeType_reply: '回复',
      edgeType_reference: '引用',
      edgeType_embed: '嵌入',
      edgeAria: '{type}：{from} → {to}',
      legendNodes: '节点',
      unknownType: '未知类型',
      /* PT-12: compact bar, tombstones, live/archived badges, mutations, audit */
      showDeleted: '显示已删除',
      showDeletedTitle: '显示/隐藏已删除节点（墓碑样式）',
      compactExpand: '展开图谱',
      compactExpandTitle: '在图 tab 中展开完整图谱',
      archivedBadge: '归',
      archivedTitle: '已归档节点',
      deletedBadge: '已删除',
      deletedTitle: '已删除节点（墓碑）',
      liveTitle: '实时状态',
      nodeDeletedHidden: '该节点已删除；打开「显示已删除」后可查看并恢复。',
      nodeNotDeleted: '该节点未被删除。',
      mutationDone: '操作成功',
      allDeletedHint: '所有节点都已删除。打开「显示已删除」可查看墓碑并恢复。',
      statsDeleted: ' · {n} 个已删除节点',
      fieldDeletedAt: '删除时间',
      fieldDeletedBy: '删除者',
      fieldDeletedReason: '删除原因',
      fieldRemoved: '已移除',
      menuDelete: '删除节点…',
      menuRename: '改名…',
      menuRestore: '恢复节点…',
      menuPurge: '永久移除…',
      menuMove: '移动到父节点…',
      menuAudit: '显示审计',
      dialogClose: '关闭对话框',
      reasonLabel: '原因（可选，≤500 字）',
      cancel: '取消',
      deleteTitle: '删除节点',
      deleteLeafHint: '该节点没有可见后代。删除是软删除（墓碑），之后可通过「显示已删除」恢复。',
      deleteChildrenHint: '该节点有 {n} 个可见后代节点。请选择删除策略：',
      policyRefuse: '拒绝（不删除）',
      policyRefuseHint: '选择「拒绝」不会提交：有后代时必须选择级联删除或剪枝。',
      policyCascade: '级联删除整棵子树',
      policyPrune: '剪枝：保留所选后代',
      policyPruneHint: '勾选要保留的后代；保留的边界节点会重新挂到被删节点的父节点。默认全部删除。',
      policyPruneRootHint: '根节点或没有存活父节点的节点不支持剪枝，请使用级联删除。',
      deleteSummary: '将删除 {n} 个节点，保留 {m} 个。',
      deleteConfirm: '删除',
      deleting: '删除中…',
      deleteDone: '已删除 {n} 个节点',
      deleteFailed: '删除失败：{msg}',
      /* PT-20: process-local "don't ask again" + permanent purge of a tombstone */
      deleteSkipConfirm: '本次启动不再提示',
      deleteSkipConfirmHint: '勾选并成功删除后，本次插件启动内在删除没有可见子节点的节点时不再弹窗；重启后恢复提示。',
      purgeTitle: '永久移除节点',
      purgeBody: '永久移除「{title}」？将同时删除该节点的 {n} 条关联边，且不可恢复。',
      purgeConfirm: '永久移除',
      purging: '移除中…',
      purgeDone: '已永久移除节点',
      purgeFailed: '永久移除失败：{msg}',
      nodeNotPurged: '只有已删除（墓碑）节点可以永久移除。',
      purgeRootBlocked: '根节点不能永久移除（其目录承载会话与附件）。',
      restoreTitle: '恢复节点',
      restoreBody: '恢复「{title}」？恢复后节点会重新出现在图中。',
      restoreIncludeDescendants: '同时恢复全部后代',
      restoreConfirm: '恢复',
      restoring: '恢复中…',
      restoreDone: '已恢复节点',
      restoreFailed: '恢复失败：{msg}',
      reparentTitle: '移动到父节点',
      reparentBody: '为「{title}」选择新的父节点：',
      reparentParentLabel: '新父节点',
      reparentNoCandidates: '没有可选的父节点（已排除自身、后代、已删除节点与当前父节点）。',
      reparentRootBlocked: '根节点不能移动。',
      reparentConfirm: '移动',
      reparenting: '移动中…',
      reparentDone: '已移动节点',
      reparentFailed: '移动失败：{msg}',
      removeEdgeTitle: '删除边',
      removeEdgeBody: '删除边「{from} → {to}」（{type}）？',
      removeEdgeStructureHint: '这是结构边：删除后父链会断开，节点本身仍保留。',
      removeEdgeConfirm: '删除边',
      removingEdge: '删除中…',
      removeEdgeDone: '已删除边',
      removeEdgeFailed: '删除边失败：{msg}',
      auditTitle: '最近审计',
      auditLoading: '正在加载审计记录…',
      auditEmpty: '暂无审计记录。',
      auditFailed: '审计加载失败：{msg}',
      auditRefresh: '刷新审计',
      auditMore: '还有更早的记录（最多显示 20 条）',
      auditWarnings: '审计警告：{msg}',
      actorUser: '用户',
      actorAgent: '助手',
      actorSystem: '系统',
      auditTargetNode: '节点 {ids}',
      auditTargetEdge: '边 {ids}',
      mutateFailed: '操作失败：{msg}',
      mutationInvalid: '服务返回的图变动响应异常',
      mutationRejected: '图变动被拒绝',
      savingLabel: '保存中…'
    },
    en: {
      overlayTitle: 'Graph · expanded review',
      collapse: 'Collapse',
      canvasLabel: 'Note graph. Drag to pan, scroll to zoom; click a node or edge for details.',
      loading: 'Loading graph…',
      loadFailed: 'Could not load the graph',
      loadFailedHint: 'Check the connection and retry.',
      retry: 'Retry',
      refresh: 'Refresh',
      refreshFailed: 'Refresh failed',
      fetchUnavailable: 'No fetchJson was provided; graph data is unavailable.',
      needDoc: 'No document selected.',
      fit: 'Fit',
      fitTitle: 'Fit to window',
      reset: 'Reset',
      resetTitle: 'Reset view (clear filters and fit)',
      zoomIn: 'Zoom in',
      zoomOut: 'Zoom out',
      zoomHint: 'Large graphs stay at a readable scale; click/double-click a node to zoom in, or scroll to zoom.',
      expand: 'Expand',
      expandTitle: 'Expand to a large overlay',
      searchPlaceholder: 'Search node titles',
      searchLabel: 'Search nodes',
      searchMatches: '{n} match(es)',
      searchNone: 'No match',
      rootFilterLabel: 'Filter by root',
      rootFilterAll: 'All roots ({n})',
      orphanGroup: 'orphan group',
      legend: 'Legend',
      stats: '{nodes} nodes · {edges} edges · {roots} roots',
      statsFiltered: 'showing {shown}/{total} nodes · {edges} edges',
      statsDangling: ' · {n} dangling edge(s) hidden',
      statsOrphan: ' · {n} edge(s) with missing endpoints hidden',
      emptyTitle: 'This graph has no nodes yet',
      emptyText: 'Create or open note nodes in “Notes”; their nodes and edges appear here.',
      warnings: 'Graph data warnings',
      node: 'Node',
      edge: 'Edge',
      close: 'Close',
      openNote: 'Open in notes',
      centerNode: 'Center',
      rename: 'Rename',
      renameSave: 'Save',
      renameCancel: 'Cancel',
      renameEmpty: 'Title must not be empty.',
      renameSaving: 'Saving…',
      renameSaved: 'Saved',
      renameFailed: 'Save failed: {msg}',
      detailLoading: 'Loading node details…',
      detailFailed: 'Node details failed to load; showing export data only.',
      sectionMeta: 'Basics',
      fieldId: 'id',
      fieldKind: 'kind',
      fieldRoot: 'root',
      fieldSession: 'session',
      fieldSnapshot: 'snapshot',
      fieldCreated: 'created',
      fieldUpdated: 'updated',
      // PT-15 §4.3: the user/agent-facing edge relation label.
      fieldEdgeLabel: 'relation',
      edgeLabelMenu: 'Relation label',
      kindRoot: 'root node',
      kindNote: 'note node',
      kindRootShort: 'root',
      kindNoteShort: 'note',
      sectionScene: 'Work scene (workScene)',
      fieldObjective: 'objective',
      fieldLastAssistant: 'lastAssistant',
      fieldArtifacts: 'artifacts',
      fieldSelection: 'selection',
      fieldQuote: 'quote',
      fieldSentenceIds: 'sentenceIds',
      fieldPairId: 'pairId',
      fieldPage: 'page',
      none: 'none',
      sectionContext: 'Parent chain context',
      contextLocal: 'Parent chain (derived locally; the host returned no context)',
      contextBytes: 'host-injected parent chain context · {n} bytes',
      noContext: 'No parent chain (root node), or the host returned no context.',
      sectionNodeEdges: 'Adjacent nodes and edges',
      noNodeEdges: 'No adjacent edges.',
      incoming: 'incoming',
      outgoing: 'outgoing',
      edgeDangling: 'dangling',
      edgeInfo: 'Edge',
      sectionTransition: 'transition',
      sectionDelta: 'delta',
      sectionChecksum: 'checksum',
      sectionSnapshots: 'Snapshot references',
      baseSnapshot: 'baseSnapshot',
      childSnapshot: 'childSnapshot',
      hasSnapshot: 'has snapshot',
      deletedNeighbor: 'This node was soft-deleted and is not drawn.',
      nodeUnavailable: 'Node is not in the current graph (possibly soft-deleted).',
      edgeUnavailable: 'Edge is not in the current graph (possibly dangling).',
      snapshotBytes: '{n} B',
      snapshotAt: 'created {time}',
      menuCenter: 'Center in view',
      menuDetails: 'Show details',
      menuOpen: 'Open in notes',
      edgeType_parent: 'parent',
      edgeType_branch: 'branch',
      edgeType_selection: 'selection',
      edgeType_quote: 'quote',
      edgeType_reply: 'reply',
      edgeType_reference: 'reference',
      edgeType_embed: 'embed',
      edgeAria: '{type}: {from} → {to}',
      legendNodes: 'Nodes',
      unknownType: 'unknown type',
      /* PT-12: compact bar, tombstones, live/archived badges, mutations, audit */
      showDeleted: 'Show deleted',
      showDeletedTitle: 'Show or hide deleted (tombstone) nodes',
      compactExpand: 'Expand graph',
      compactExpandTitle: 'Open the full graph in the graph tab',
      archivedBadge: 'arch',
      archivedTitle: 'Archived note',
      deletedBadge: 'Deleted',
      deletedTitle: 'Deleted node (tombstone)',
      liveTitle: 'Live status',
      nodeDeletedHidden: 'This node is deleted; turn on “Show deleted” to inspect or restore it.',
      nodeNotDeleted: 'This node is not deleted.',
      mutationDone: 'Done',
      allDeletedHint: 'Every node is deleted. Turn on “Show deleted” to see tombstones and restore them.',
      statsDeleted: ' · {n} deleted node(s)',
      fieldDeletedAt: 'deleted at',
      fieldDeletedBy: 'deleted by',
      fieldDeletedReason: 'deleted reason',
      fieldRemoved: 'removed',
      menuDelete: 'Delete node…',
      menuRename: 'Rename…',
      menuRestore: 'Restore node…',
      menuPurge: 'Purge permanently…',
      menuMove: 'Move to parent…',
      menuAudit: 'Show audit',
      dialogClose: 'Close dialog',
      reasonLabel: 'Reason (optional, ≤ 500 chars)',
      cancel: 'Cancel',
      deleteTitle: 'Delete node',
      deleteLeafHint: 'This node has no visible descendants. Deleting is a soft delete (tombstone) that can be restored via “Show deleted”.',
      deleteChildrenHint: 'This node has {n} visible descendant(s). Choose a delete policy:',
      policyRefuse: 'Refuse (delete nothing)',
      policyRefuseHint: '“Refuse” does not submit: with descendants you must pick cascade or prune.',
      policyCascade: 'Cascade: delete the whole subtree',
      policyPrune: 'Prune: keep selected descendants',
      policyPruneHint: 'Check the descendants to keep; kept boundary nodes are re-parented to this node’s parent. Default: delete all.',
      policyPruneRootHint: 'Root nodes (or nodes without a surviving parent) cannot be pruned; use cascade.',
      deleteSummary: 'Will delete {n} node(s), keep {m}.',
      deleteConfirm: 'Delete',
      deleting: 'Deleting…',
      deleteDone: 'Deleted {n} node(s)',
      deleteFailed: 'Delete failed: {msg}',
      /* PT-20: process-local "don't ask again" + permanent purge of a tombstone */
      deleteSkipConfirm: 'Don’t ask again until restart',
      deleteSkipConfirmHint: 'Check this and complete a delete: leaf-only deletes stop asking for the rest of this plugin run (a restart brings the dialog back).',
      purgeTitle: 'Purge node permanently',
      purgeBody: 'Purge “{title}” permanently? Its {n} incident edge(s) will be deleted too; this cannot be undone.',
      purgeConfirm: 'Purge permanently',
      purging: 'Purging…',
      purgeDone: 'Node purged',
      purgeFailed: 'Purge failed: {msg}',
      nodeNotPurged: 'Only deleted (tombstoned) nodes can be purged.',
      purgeRootBlocked: 'Root nodes cannot be purged (their folder hosts sessions and attachments).',
      restoreTitle: 'Restore node',
      restoreBody: 'Restore “{title}”? It will reappear in the graph.',
      restoreIncludeDescendants: 'Also restore every descendant',
      restoreConfirm: 'Restore',
      restoring: 'Restoring…',
      restoreDone: 'Node restored',
      restoreFailed: 'Restore failed: {msg}',
      reparentTitle: 'Move to parent',
      reparentBody: 'Pick a new parent for “{title}”:',
      reparentParentLabel: 'New parent',
      reparentNoCandidates: 'No candidate parent (self, descendants, deleted nodes and the current parent are excluded).',
      reparentRootBlocked: 'Root nodes cannot be moved.',
      reparentConfirm: 'Move',
      reparenting: 'Moving…',
      reparentDone: 'Node moved',
      reparentFailed: 'Move failed: {msg}',
      removeEdgeTitle: 'Delete edge',
      removeEdgeBody: 'Delete edge “{from} → {to}” ({type})?',
      removeEdgeStructureHint: 'This is a structure edge: deleting it breaks the parent chain (the nodes stay).',
      removeEdgeConfirm: 'Delete edge',
      removingEdge: 'Deleting…',
      removeEdgeDone: 'Edge deleted',
      removeEdgeFailed: 'Delete edge failed: {msg}',
      auditTitle: 'Recent audit',
      auditLoading: 'Loading audit entries…',
      auditEmpty: 'No audit entries yet.',
      auditFailed: 'Audit failed to load: {msg}',
      auditRefresh: 'Refresh audit',
      auditMore: 'Older entries exist (latest 20 shown)',
      auditWarnings: 'Audit warnings: {msg}',
      actorUser: 'user',
      actorAgent: 'agent',
      actorSystem: 'system',
      auditTargetNode: 'node {ids}',
      auditTargetEdge: 'edge {ids}',
      mutateFailed: 'Operation failed: {msg}',
      mutationInvalid: 'Unexpected graph mutation response',
      mutationRejected: 'Graph mutation rejected',
      savingLabel: 'Saving…'
    }
  };

  /* --------------------------------------------------------------- helpers */

  function isObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function str(value) {
    return value === null || value === undefined ? '' : String(value);
  }

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function el(tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    var node = doc.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (name) {
        if (attrs[name] !== null && attrs[name] !== undefined) node.setAttribute(name, String(attrs[name]));
      });
    }
    return node;
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function appendAll(parent, children) {
    for (var i = 0; i < children.length; i += 1) {
      if (children[i]) parent.appendChild(children[i]);
    }
    return parent;
  }

  // The host returns nodes/edges as objects keyed by id, but tolerate arrays
  // (and tolerate a bare array item that forgot its id).
  function entityList(value) {
    if (Array.isArray(value)) return value.filter(isObject);
    if (isObject(value)) {
      return Object.keys(value).map(function (key) {
        var item = value[key];
        if (!isObject(item)) return null;
        if (item.id === undefined || item.id === null || item.id === '') {
          var copy = {};
          Object.keys(item).forEach(function (k) { copy[k] = item[k]; });
          copy.id = key;
          return copy;
        }
        return item;
      }).filter(Boolean);
    }
    return [];
  }

  function indexById(list) {
    var map = {};
    (list || []).forEach(function (item) {
      if (item && item.id !== undefined && item.id !== null && item.id !== '') map[String(item.id)] = item;
    });
    return map;
  }

  function compareStrings(a, b) {
    var left = str(a);
    var right = str(b);
    return left < right ? -1 : left > right ? 1 : 0;
  }

  function compareNodes(a, b) {
    var created = compareStrings(a && a.createdAt, b && b.createdAt);
    if (created !== 0) return created;
    return compareStrings(a && a.id, b && b.id);
  }

  function prettyJson(value) {
    try {
      return JSON.stringify(value, null, 2);
    } catch (error) {
      return str(value);
    }
  }

  function formatBytes(bytes) {
    var n = Number(bytes);
    if (!isFinite(n) || n < 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function formatTime(value) {
    var text = str(value);
    if (!text) return '';
    var time = Date.parse(text);
    if (!isFinite(time)) return text;
    try {
      return new Date(time).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
    } catch (error) {
      return new Date(time).toLocaleString();
    }
  }

  function errorMessage(error) {
    if (!error) return 'unknown error';
    var message = str(error.message || error);
    return message.length > 400 ? message.slice(0, 400) + '…' : message;
  }

  function resolveLang(explicit) {
    var value = str(explicit);
    if (!value && doc.documentElement) value = str(doc.documentElement.lang);
    return value.toLowerCase().indexOf('en') === 0 ? 'en' : 'zh-CN';
  }

  function setHidden(node, hidden) {
    if (!node) return;
    node.hidden = Boolean(hidden);
    node.setAttribute('aria-hidden', hidden ? 'true' : 'false');
  }

  function requestFrame(fn) {
    if (typeof global.requestAnimationFrame === 'function') return global.requestAnimationFrame(fn);
    return global.setTimeout(fn, 16);
  }

  function cancelFrame(id) {
    if (!id) return;
    if (typeof global.cancelAnimationFrame === 'function') global.cancelAnimationFrame(id);
    else global.clearTimeout(id);
  }

  /* ------------------------------------------------------------ the module */

  function mount(container, options) {
    if (!container || !container.nodeType) throw new Error('PTGraphView.mount: a container element is required');
    if (container.__ptGraphView && typeof container.__ptGraphView.destroy === 'function') {
      try { container.__ptGraphView.destroy(); } catch (error) { /* replaced below */ }
    }
    var instance = createView(container, options || {});
    container.__ptGraphView = instance;
    return instance;
  }

  function createView(container, options) {
    var uid = 'ptgv' + (++INSTANCE_SEQ);
    var lang = resolveLang(options.lang);
    var dict = DICT[lang] || DICT['zh-CN'];
    var docId = str(options.docId).trim();
    var basePath = API_PREFIX + '/library/documents/' + encodeURIComponent(docId) + '/graph';
    var fetchJson = typeof options.fetchJson === 'function' ? options.fetchJson : null;
    var onOpenNote = typeof options.onOpenNote === 'function' ? options.onOpenNote : null;
    var onError = typeof options.onError === 'function' ? options.onError : null;
    // PT-12 options (all optional; omitted => the pre-PT-12 full graph tab).
    var mode = options.mode === 'compact' ? 'compact' : 'full';
    var compact = mode === 'compact';
    var storageKey = compact && typeof options.storageKey === 'string' ? str(options.storageKey).trim() : '';
    var onSelectNode = typeof options.onSelectNode === 'function' ? options.onSelectNode : null;
    var onExpand = typeof options.onExpand === 'function' ? options.onExpand : null;
    var onMutate = typeof options.onMutate === 'function' ? options.onMutate : null;
    var liveEnabled = options.live === undefined ? true : Boolean(options.live);

    var destroyed = false;
    var instance = null;

    var state = {
      raw: false,
      loading: false,
      error: null,
      model: null,
      // PT-12: raw graph (tombstones included) + the currently drawn subsets.
      rawNodes: [],
      rawNodeById: {},
      rawEdges: [],
      rawEdgeById: {},
      showDeleted: options.showDeleted === true,
      nodes: [],
      byId: {},
      edges: [],
      edgeById: {},
      edgeExtras: {},
      snapshots: {},
      counts: { nodes: 0, roots: 0, edges: 0, references: 0, dangling: 0, deleted: 0, removed: 0 },
      warnings: [],
      hiddenEdges: 0,
      layout: null,
      nodeEls: {},
      tagEls: {},
      edgeEls: {},
      edgeHitEls: {},
      adjNodes: {},
      adjEdges: {},
      selection: null,
      detail: null,
      renaming: false,
      search: '',
      matches: [],
      matchIndex: -1,
      rootFilter: '',
      pendingFocus: '',
      loadSeq: 0,
      autoFit: true,
      tx: 0,
      ty: 0,
      k: 1,
      expanded: false,
      narrow: false,
      wide: false,
      // PT-12 live/current/archive/audit state.
      live: liveEnabled,
      liveStatus: null,
      noteMeta: {},
      currentId: '',
      audit: { nodeId: '', loading: false, entries: [], hasMore: false, warnings: [], error: null, seq: 0 },
      dialog: null,
      prefsApplied: false,
      // PT-20: host process-local delete preference (read once on mount).
      deletePrefs: { loaded: false, skipConfirm: false }
    };

    var loadChain = Promise.resolve(true);
    var searchTimer = 0;
    var toastTimer = 0;
    var resizeRaf = 0;
    var prefSaveTimer = 0;
    var drag = null;
    var hoverKey = '';
    var hotEls = [];
    var prevOverflow = '';
    var dialogRestoreFocus = null;
    var storage = null;
    try {
      storage = global.localStorage || null;
    } catch (storageError) {
      storage = null;
    }

    /* ----------------------------------------------------------- i18n/DOM */

    function t(key, vars) {
      var template = dict[key];
      if (template === undefined) template = DICT['zh-CN'][key];
      if (template === undefined) template = key;
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return vars && Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
      });
    }

    function edgeTypeLabel(type) {
      var raw = str(type) || 'reference';
      var translated = dict['edgeType_' + raw];
      if (translated === undefined) translated = DICT['zh-CN']['edgeType_' + raw];
      return translated === undefined ? raw : translated;
    }

    function edgeStyle(type) {
      return EDGE_STYLES[type] || EDGE_STYLES.reference;
    }

    function edgeStyleType(type) {
      return EDGE_STYLES[type] ? type : 'reference';
    }

    var root = el('div', 'pt-gv');
    root.setAttribute('data-pt-graph-view', '1');
    root.setAttribute('data-lang', lang);
    root.setAttribute('data-mode', mode);
    root.classList.toggle('pt-gv--compact', compact);

    /* toolbar */
    var bar = el('div', 'pt-gv__bar');

    function mkButton(glyph, label, title) {
      var button = el('button', 'pt-gv__btn');
      button.type = 'button';
      button.setAttribute('aria-label', label);
      button.title = title || label;
      var icon = el('span', 'pt-gv__btn-icon', glyph);
      icon.setAttribute('aria-hidden', 'true');
      var text = el('span', 'pt-gv__btn-label', label);
      appendAll(button, [icon, text]);
      return button;
    }

    var fitBtn = mkButton('⛶', t('fit'), t('fitTitle'));
    var resetBtn = mkButton('↺', t('reset'), t('resetTitle'));
    var expandBtn = mkButton('⤢', compact ? t('compactExpand') : t('expand'), compact ? t('compactExpandTitle') : t('expandTitle'));
    var legendBtn = mkButton('≣', t('legend'), t('legend'));
    legendBtn.setAttribute('aria-expanded', 'true');
    var refreshBtn = mkButton('⟳', t('refresh'), t('refresh'));
    var showDeletedBtn = mkButton('▧', t('showDeleted'), t('showDeletedTitle'));
    showDeletedBtn.setAttribute('aria-pressed', state.showDeleted ? 'true' : 'false');

    var searchWrap = el('div', 'pt-gv__search');
    var searchInput = doc.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'pt-gv__search-input';
    searchInput.placeholder = t('searchPlaceholder');
    searchInput.setAttribute('aria-label', t('searchLabel'));
    searchInput.autocomplete = 'off';
    var searchCount = el('span', 'pt-gv__search-count');
    appendAll(searchWrap, [searchInput, searchCount]);

    var rootSelect = doc.createElement('select');
    rootSelect.className = 'pt-gv__root-filter';
    rootSelect.setAttribute('aria-label', t('rootFilterLabel'));
    rootSelect.title = t('rootFilterLabel');

    var stats = el('span', 'pt-gv__stats');
    stats.setAttribute('aria-live', 'polite');

    var errorChip = el('button', 'pt-gv__error-chip', t('refreshFailed'));
    errorChip.type = 'button';
    errorChip.hidden = true;
    errorChip.addEventListener('click', function () { void refresh(); });

    if (compact) {
      // Compact bar per PT-12 §1.3: Fit / reset / search / show-deleted /
      // refresh / expand. The legend, root filter and stats are full-mode only.
      appendAll(bar, [fitBtn, resetBtn, searchWrap, showDeletedBtn, refreshBtn, expandBtn, errorChip]);
    } else {
      appendAll(bar, [fitBtn, resetBtn, expandBtn, searchWrap, rootSelect, legendBtn, showDeletedBtn, refreshBtn, errorChip, stats]);
    }

    /* canvas / world */
    var main = el('div', 'pt-gv__main');
    var canvas = el('div', 'pt-gv__canvas');
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-label', t('canvasLabel'));
    canvas.setAttribute('data-pan', 'idle');

    var world = el('div', 'pt-gv__world');

    var stateLayer = el('div', 'pt-gv__state');
    stateLayer.setAttribute('aria-live', 'polite');

    var zoomBox = el('div', 'pt-gv__zoom');
    var zoomOutBtn = el('button', 'pt-gv__icon-btn', '−');
    zoomOutBtn.type = 'button';
    zoomOutBtn.title = t('zoomOut');
    zoomOutBtn.setAttribute('aria-label', t('zoomOut'));
    var zoomLabel = el('span', 'pt-gv__zoom-label', '100%');
    zoomLabel.title = t('zoomHint');
    var zoomInBtn = el('button', 'pt-gv__icon-btn', '+');
    zoomInBtn.type = 'button';
    zoomInBtn.title = t('zoomIn');
    zoomInBtn.setAttribute('aria-label', t('zoomIn'));
    appendAll(zoomBox, [zoomOutBtn, zoomLabel, zoomInBtn]);

    var legend = el('div', 'pt-gv__legend');
    var legendHead = el('div', 'pt-gv__legend-head');
    legendHead.appendChild(el('span', 'pt-gv__legend-title', t('legend')));
    var legendClose = el('button', 'pt-gv__icon-btn', '×');
    legendClose.type = 'button';
    legendClose.title = t('close');
    legendClose.setAttribute('aria-label', t('close'));
    legendHead.appendChild(legendClose);
    var legendBody = el('div', 'pt-gv__legend-body');
    appendAll(legend, [legendHead, legendBody]);

    var warnBox = el('details', 'pt-gv__warnbox');
    warnBox.hidden = true;
    var warnSummary = el('summary', 'pt-gv__warn-summary');
    var warnList = el('ul', 'pt-gv__warn-list');
    appendAll(warnBox, [warnSummary, warnList]);

    // Compact hides the legend entirely (no DOM, not just display:none).
    if (compact) appendAll(canvas, [world, stateLayer, zoomBox, warnBox]);
    else appendAll(canvas, [world, stateLayer, zoomBox, legend, warnBox]);

    /* inspector */
    var inspector = el('aside', 'pt-gv__inspector');
    inspector.hidden = true;
    inspector.setAttribute('aria-label', t('node'));
    var inspectorInner = el('div', 'pt-gv__inspector-inner');
    inspector.appendChild(inspectorInner);

    appendAll(main, [canvas, inspector]);
    appendAll(root, [bar, main]);

    /* full-window overlay */
    var overlay = el('div', 'pt-gv__overlay');
    overlay.hidden = true;
    var overlayPanel = el('div', 'pt-gv__overlay-panel');
    overlayPanel.setAttribute('role', 'dialog');
    overlayPanel.setAttribute('aria-modal', 'true');
    overlayPanel.setAttribute('aria-label', t('overlayTitle'));
    var overlayHead = el('div', 'pt-gv__overlay-head');
    overlayHead.appendChild(el('span', 'pt-gv__overlay-title', t('overlayTitle')));
    var overlayClose = el('button', 'pt-gv__btn pt-gv__btn--small', t('collapse'));
    overlayClose.type = 'button';
    overlayHead.appendChild(overlayClose);
    var overlayBody = el('div', 'pt-gv__overlay-body');
    appendAll(overlayPanel, [overlayHead, overlayBody]);
    overlay.appendChild(overlayPanel);

    /* context menu */
    var menu = el('div', 'pt-gv__menu');
    menu.hidden = true;
    menu.setAttribute('role', 'menu');

    /* toast */
    var toastBox = el('div', 'pt-gv__toast');
    toastBox.setAttribute('role', 'status');
    toastBox.setAttribute('aria-live', 'polite');

    /* PT-12 modal dialog host (mutation/restore/reparent/rename/audit) */
    var dialogBackdrop = el('div', 'pt-gv__dialog-backdrop');
    dialogBackdrop.hidden = true;
    var dialogPanel = el('div', 'pt-gv__dialog-panel');
    dialogPanel.setAttribute('role', 'dialog');
    dialogPanel.setAttribute('aria-modal', 'true');
    var dialogHead = el('div', 'pt-gv__dialog-head');
    var dialogTitleEl = el('span', 'pt-gv__dialog-title');
    dialogTitleEl.id = uid + '-dialog-title';
    dialogPanel.setAttribute('aria-labelledby', dialogTitleEl.id);
    var dialogCloseBtn = iconButton('×', t('dialogClose'), function () { closeDialog(); });
    appendAll(dialogHead, [dialogTitleEl, dialogCloseBtn]);
    var dialogBodyEl = el('div', 'pt-gv__dialog-body');
    var dialogFootEl = el('div', 'pt-gv__dialog-foot');
    appendAll(dialogPanel, [dialogHead, dialogBodyEl, dialogFootEl]);
    dialogBackdrop.appendChild(dialogPanel);

    /* attach */
    clearNode(container);
    container.appendChild(root);
    doc.body.appendChild(overlay);
    doc.body.appendChild(menu);
    doc.body.appendChild(toastBox);
    doc.body.appendChild(dialogBackdrop);

    /* ------------------------------------------------------------- helpers */

    function reportError(error) {
      if (!onError) return;
      try { onError(error); } catch (ignored) { /* user callback must not break UI */ }
    }

    function toast(message) {
      if (destroyed || !message) return;
      toastBox.textContent = String(message);
      toastBox.classList.add('is-visible');
      if (toastTimer) global.clearTimeout(toastTimer);
      toastTimer = global.setTimeout(function () {
        toastTimer = 0;
        toastBox.classList.remove('is-visible');
      }, 2600);
    }

    function callFetch(path, fetchOptions) {
      if (!fetchJson) return Promise.reject(new Error(t('fetchUnavailable')));
      return Promise.resolve().then(function () {
        return fetchJson(path, fetchOptions);
      });
    }

    function nodeTitle(node, fallbackId) {
      if (node && node.title) return String(node.title);
      if (node && node.id) return String(node.id);
      return str(fallbackId);
    }

    function selectedNode() {
      if (!state.selection || state.selection.type !== 'node') return null;
      return state.byId[state.selection.id] || null;
    }

    /* ------------------------------------------------------ PT-12 mutations */

    /* PT-20: process-local delete preference ("本次启动不再提示"). It lives in the
     * HOST process (memory only), so every graph window of this plugin run shares
     * it and a plugin reload / process exit resets it. A failed read or write only
     * degrades to asking again; it never blocks the delete itself. */
    function loadDeletePrefs() {
      if (state.deletePrefs.loaded) return Promise.resolve(state.deletePrefs.skipConfirm);
      return callFetch(GRAPH_UI_PREFS_PATH).then(function (payload) {
        var prefs = payload && isObject(payload.prefs) ? payload.prefs : {};
        state.deletePrefs.skipConfirm = prefs.skipDeleteConfirm === true;
        state.deletePrefs.loaded = true;
        return state.deletePrefs.skipConfirm;
      }).catch(function () {
        state.deletePrefs.loaded = true;
        return state.deletePrefs.skipConfirm;
      });
    }

    function saveDeletePrefs(skip) {
      var next = skip === true;
      state.deletePrefs.skipConfirm = next;
      state.deletePrefs.loaded = true;
      return callFetch(GRAPH_UI_PREFS_PATH, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skipDeleteConfirm: next })
      }).catch(function (error) {
        // Best-effort only: this window keeps the behavior the user just chose.
        reportError(error);
        return null;
      });
    }

    function mutationErrorText(error) {
      var code = error && error.code ? str(error.code) : '';
      var message = errorMessage(error);
      return code ? code + '：' + message : message;
    }

    /** Successful graph write: hand the host its callback, then reload the graph. */
    function notifyMutate(info) {
      if (!onMutate) return;
      try {
        onMutate(info);
      } catch (error) {
        reportError(error);
      }
    }

    /** POST one GraphPatch and reject with the structured host error. */
    function postPatch(ops) {
      return callFetch(basePath + '/patches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ops: ops })
      }).then(function (payload) {
        if (payload && payload.ok === false) {
          var error = new Error(str(payload.error) || t('mutationRejected'));
          if (payload.code) error.code = str(payload.code);
          if (payload.details) error.details = payload.details;
          if (payload.children) error.children = payload.children;
          throw error;
        }
        return payload;
      });
    }

    /**
     * Shared mutation epilogue: toast, onMutate, graph reload, audit refresh.
     * Returns a promise that resolves once the reload (if any) settled.
     */
    function finishMutation(info, successText) {
      toast(successText);
      notifyMutate(info);
      return requestLoad().then(function (ok) {
        if (destroyed || !ok) return;
        var ids = [];
        if (info && info.nodeId) ids.push(str(info.nodeId));
        var affected = info && info.result && info.result.affected;
        if (affected && Array.isArray(affected.nodes)) {
          affected.nodes.forEach(function (id) {
            if (ids.indexOf(str(id)) === -1) ids.push(str(id));
          });
        }
        maybeRefreshAudit(ids);
      });
    }

    function maybeRefreshAudit(nodeIds) {
      if (!Array.isArray(nodeIds) || !nodeIds.length) return;
      var current = state.audit.nodeId;
      if (current && nodeIds.indexOf(current) !== -1) void fetchAudit(current, true);
      if (state.dialog && state.dialog.auditNodeId && nodeIds.indexOf(state.dialog.auditNodeId) !== -1) {
        void fetchAudit(state.dialog.auditNodeId, true);
      }
    }

    /** Mutation submit button busy state with a restore of the previous disabled flags. */
    function makeBusyController(buttons) {
      return function busy(on) {
        buttons.forEach(function (button) {
          if (!button) return;
          if (on) {
            button.__ptWasDisabled = Boolean(button.disabled);
            button.disabled = true;
          } else {
            button.disabled = Boolean(button.__ptWasDisabled);
          }
        });
      };
    }

    function updateLayoutMode() {
      var width = root.clientWidth || (container && container.clientWidth) || 0;
      var narrow = width > 0 && width < 560;
      var wide = width >= 760;
      if (narrow !== state.narrow) {
        state.narrow = narrow;
        root.classList.toggle('pt-gv--narrow', narrow);
      }
      if (wide !== state.wide) {
        state.wide = wide;
        root.classList.toggle('pt-gv--wide', wide);
      }
      // The overlay reparents the toolbar/canvas into a body-level panel, so the
      // responsive classes must also live on that panel (CSS vars are defined on
      // it as well).
      if (overlayPanel) {
        overlayPanel.setAttribute('data-mode', mode);
        overlayPanel.classList.toggle('pt-gv--wide', wide);
        overlayPanel.classList.toggle('pt-gv--narrow', narrow);
      }
    }

    /* ------------------------------------------------------- data normalize */

    function normalizeNode(raw, publicNode) {
      var merged = {};
      var source = raw && isObject(raw) ? raw : {};
      var published = publicNode && isObject(publicNode) ? publicNode : {};
      Object.keys(source).forEach(function (key) { merged[key] = source[key]; });
      Object.keys(published).forEach(function (key) { merged[key] = published[key]; });
      var id = str(merged.id);
      if (!id) return null;
      var node = {
        id: id,
        title: str(merged.title),
        kind: merged.kind === 'root' ? 'root' : 'note',
        rootId: str(merged.rootId || (merged.kind === 'root' ? id : '')),
        tags: Array.isArray(merged.tags) ? merged.tags.map(str) : [],
        sessionId: str(merged.sessionId),
        workScene: isObject(merged.workScene) ? merged.workScene : {},
        snapshotId: merged.snapshotId ? str(merged.snapshotId) : '',
        deleted: Boolean(merged.deleted),
        // PT-11 additive tombstone fields (absent on old graph files).
        deletedAt: str(merged.deletedAt),
        deletedBy: str(merged.deletedBy),
        deletedReason: str(merged.deletedReason),
        createdAt: str(merged.createdAt),
        updatedAt: str(merged.updatedAt),
        groupRoot: id
      };
      return node;
    }

    function normalizeEdge(raw, publicEdge) {
      var merged = {};
      var source = raw && isObject(raw) ? raw : {};
      var published = publicEdge && isObject(publicEdge) ? publicEdge : {};
      Object.keys(source).forEach(function (key) { merged[key] = source[key]; });
      Object.keys(published).forEach(function (key) { merged[key] = published[key]; });
      var edge = {
        id: str(merged.id),
        from: str(merged.from),
        to: str(merged.to),
        type: str(merged.type) || 'reference',
        // PT-15 §4.3 additive edge relation label (old exports read as '').
        label: str(merged.label),
        baseSnapshot: merged.baseSnapshot ? str(merged.baseSnapshot) : '',
        childSnapshot: merged.childSnapshot ? str(merged.childSnapshot) : '',
        delta: merged.delta === undefined ? null : merged.delta,
        transition: isObject(merged.transition) ? merged.transition : null,
        workSceneBefore: isObject(merged.workSceneBefore) ? merged.workSceneBefore : null,
        workSceneAfter: isObject(merged.workSceneAfter) ? merged.workSceneAfter : null,
        checksum: str(merged.checksum),
        dangling: Boolean(merged.dangling),
        // PT-11 additive edge tombstone fields.
        removed: Boolean(merged.removed),
        removedAt: str(merged.removedAt),
        removedBy: str(merged.removedBy),
        removedReason: str(merged.removedReason),
        createdAt: str(merged.createdAt)
      };
      return edge.id && edge.from && edge.to ? edge : null;
    }

    function normalizeExport(payload) {
      if (!isObject(payload)) throw new Error('invalid /graph/export response');
      if (payload.ok === false) throw new Error(str(payload.error) || t('loadFailed'));
      // Tolerate {graph, summary}, a bare raw graph, or a bare summary.
      var graph = isObject(payload.graph) ? payload.graph : (isObject(payload.nodes) || isObject(payload.edges) ? payload : null);
      var summary = isObject(payload.summary) ? payload.summary : null;
      if (!graph && !summary) throw new Error('graph export has neither graph nor summary');

      var rawNodes = graph ? entityList(graph.nodes) : [];
      var rawEdges = graph ? entityList(graph.edges) : [];
      var rawSnapshots = graph && isObject(graph.snapshots) ? graph.snapshots : {};
      var rawNodesById = indexById(rawNodes);
      var rawEdgesById = indexById(rawEdges);

      // PT-12: keep EVERY node and edge (tombstones included) so the client can
      // implement the show-deleted filter locally; the public summary is merged
      // on top for payloads that only carry the visible view.
      var rawNodeList = [];
      var rawNodeIndex = {};
      rawNodes.forEach(function (item) {
        var node = normalizeNode(item, null);
        if (!node) return;
        rawNodeList.push(node);
        rawNodeIndex[node.id] = node;
      });
      var summaryNodes = summary && Array.isArray(summary.nodes) ? summary.nodes : null;
      var summaryEdges = summary && Array.isArray(summary.edges) ? summary.edges : null;
      if (summaryNodes) {
        summaryNodes.forEach(function (item) {
          var version = normalizeNode(rawNodesById[str(item && item.id)], item);
          if (!version) return;
          if (rawNodeIndex[version.id]) {
            var at = rawNodeList.indexOf(rawNodeIndex[version.id]);
            if (at >= 0) rawNodeList[at] = version;
            rawNodeIndex[version.id] = version;
          } else {
            rawNodeList.push(version);
            rawNodeIndex[version.id] = version;
          }
        });
      }

      var rawEdgeList = [];
      var rawEdgeIndex = {};
      rawEdges.forEach(function (item) {
        var edge = normalizeEdge(item, null);
        if (!edge) return;
        rawEdgeList.push(edge);
        rawEdgeIndex[edge.id] = edge;
      });
      if (summaryEdges) {
        summaryEdges.forEach(function (item) {
          var version = normalizeEdge(rawEdgesById[str(item && item.id)], item);
          if (!version) return;
          if (rawEdgeIndex[version.id]) {
            var at = rawEdgeList.indexOf(rawEdgeIndex[version.id]);
            if (at >= 0) rawEdgeList[at] = version;
            rawEdgeIndex[version.id] = version;
          } else {
            rawEdgeList.push(version);
            rawEdgeIndex[version.id] = version;
          }
        });
      }

      // Counts: prefer the host's own summary counts; fall back to raw counts.
      // `nodes`/`edges` count the default-visible set (deleted/hidden excluded).
      var fallback = computeCounts(rawNodeList, rawEdgeList);
      var counts = fallback;
      if (summary && isObject(summary.counts)) {
        counts = {};
        Object.keys(fallback).forEach(function (key) { counts[key] = fallback[key]; });
        ['nodes', 'roots', 'edges', 'references', 'dangling', 'deleted', 'removed'].forEach(function (key) {
          var value = Number(summary.counts[key]);
          if (isFinite(value)) counts[key] = value;
        });
      }

      var warnings = [];
      function pushWarnings(list) {
        if (!Array.isArray(list)) return;
        list.forEach(function (warning) {
          var text = str(warning);
          if (text && warnings.indexOf(text) === -1) warnings.push(text);
        });
      }
      if (graph) pushWarnings(graph.warnings);
      if (summary) pushWarnings(summary.warnings);

      var snapshots = {};
      Object.keys(rawSnapshots).forEach(function (key) {
        if (isObject(rawSnapshots[key])) snapshots[key] = rawSnapshots[key];
      });

      return {
        rawNodes: rawNodeList,
        rawNodeById: rawNodeIndex,
        rawEdges: rawEdgeList,
        rawEdgeById: rawEdgeIndex,
        snapshots: snapshots,
        counts: counts,
        warnings: warnings,
        hiddenEdges: countMissingEndpointEdges(rawNodeIndex, rawEdgeList)
      };
    }

    /** Default-visible counts (no deleted nodes, no removed/dangling edges). */
    function computeCounts(nodes, edges) {
      var visibleIds = {};
      var counts = { nodes: 0, roots: 0, edges: 0, references: 0, dangling: 0, deleted: 0, removed: 0 };
      nodes.forEach(function (node) {
        if (node.deleted) { counts.deleted += 1; return; }
        visibleIds[node.id] = true;
        counts.nodes += 1;
        if (node.kind === 'root') counts.roots += 1;
      });
      edges.forEach(function (edge) {
        if (edge.dangling) counts.dangling += 1;
        if (edge.removed) counts.removed += 1;
        if (edge.removed || edge.dangling) return;
        if (!visibleIds[edge.from] || !visibleIds[edge.to]) return;
        counts.edges += 1;
        if (edge.type === 'reference' || edge.type === 'embed') counts.references += 1;
      });
      return counts;
    }

    /** Edges whose endpoint node is absent from the export: never drawable. */
    function countMissingEndpointEdges(nodeById, edges) {
      var hidden = 0;
      edges.forEach(function (edge) {
        if (!nodeById[edge.from] || !nodeById[edge.to]) hidden += 1;
      });
      return hidden;
    }

    /* --------------------------------------------------------------- layout */

    function computeLayout(nodes, edges) {
      var byId = indexById(nodes);
      var parentOf = {};
      var parentEdgeOf = {};
      var children = {};

      var candidates = [];
      edges.forEach(function (edge) {
        if (!HIERARCHY_TYPES[edge.type]) return;
        if (!byId[edge.from] || !byId[edge.to] || edge.from === edge.to) return;
        candidates.push(edge);
      });
      candidates.sort(function (a, b) {
        var ra = TYPE_RANK[a.type] === undefined ? 9 : TYPE_RANK[a.type];
        var rb = TYPE_RANK[b.type] === undefined ? 9 : TYPE_RANK[b.type];
        if (ra !== rb) return ra - rb;
        var created = compareStrings(a.createdAt, b.createdAt);
        if (created !== 0) return created;
        return compareStrings(a.id, b.id);
      });

      function reaches(startId, targetId) {
        var cursor = startId;
        var guard = 0;
        while (cursor && guard < 600) {
          if (cursor === targetId) return true;
          cursor = parentOf[cursor];
          guard += 1;
        }
        return false;
      }

      candidates.forEach(function (edge) {
        if (parentOf[edge.to]) return;
        if (edge.to === edge.from) return;
        if (reaches(edge.from, edge.to)) return; // never build a layout cycle
        parentOf[edge.to] = edge.from;
        parentEdgeOf[edge.to] = edge.id;
        if (!children[edge.from]) children[edge.from] = [];
        children[edge.from].push(edge.to);
      });

      Object.keys(children).forEach(function (id) {
        children[id].sort(function (a, b) {
          return compareNodes(byId[a], byId[b]);
        });
      });

      var roots = nodes.filter(function (node) { return !parentOf[node.id]; }).sort(function (a, b) {
        var ka = a.kind === 'root' ? 0 : 1;
        var kb = b.kind === 'root' ? 0 : 1;
        if (ka !== kb) return ka - kb;
        return compareNodes(a, b);
      });

      var visited = {};
      var positions = {};
      var leafSeq = 0;

      function place(id, depth, stack) {
        var node = byId[id];
        if (!node || visited[id] || stack[id]) return null;
        visited[id] = true;
        stack[id] = true;
        var kids = (children[id] || []).filter(function (kid) {
          return byId[kid] && !visited[kid] && !stack[kid];
        });
        var cx;
        if (!kids.length) {
          cx = leafSeq * COL_GAP;
          leafSeq += 1;
        } else {
          var minX = Infinity;
          var maxX = -Infinity;
          kids.forEach(function (kid) {
            var x = place(kid, depth + 1, stack);
            if (x === null) return;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
          });
          cx = (minX + maxX) / 2;
        }
        positions[id] = { cx: cx, depth: depth };
        delete stack[id];
        return cx;
      }

      roots.forEach(function (node) { place(node.id, 0, {}); });
      // Defensive: cycle-only leftovers (host forbids them, corrupt files may not).
      var leftovers = nodes.filter(function (node) { return !visited[node.id]; }).sort(compareNodes);
      leftovers.forEach(function (node) { place(node.id, 0, {}); });

      var keys = Object.keys(positions);
      var minCx = Infinity;
      var maxCx = -Infinity;
      var maxDepth = 0;
      keys.forEach(function (id) {
        var position = positions[id];
        if (position.cx < minCx) minCx = position.cx;
        if (position.cx > maxCx) maxCx = position.cx;
        if (position.depth > maxDepth) maxDepth = position.depth;
      });
      if (!keys.length) { minCx = 0; maxCx = 0; maxDepth = 0; }

      var contentW = Math.max(NODE_W, maxCx - minCx + NODE_W);
      var contentH = maxDepth * RANK_STEP + NODE_H;
      var contentX = WORLD_PAD;
      var contentY = WORLD_PAD;
      var layout = {
        nodes: {},
        content: { x: contentX, y: contentY, w: contentW, h: contentH },
        worldW: contentW + WORLD_PAD * 2,
        worldH: contentH + WORLD_PAD * 2,
        parentOf: parentOf,
        parentEdgeOf: parentEdgeOf,
        children: children,
        roots: roots
      };
      keys.forEach(function (id) {
        var position = positions[id];
        var left = contentX + (position.cx - minCx);
        var top = contentY + position.depth * RANK_STEP;
        layout.nodes[id] = {
          left: left,
          top: top,
          depth: position.depth,
          cx: left + NODE_W / 2,
          cy: top + NODE_H / 2
        };
      });

      // Group every node under its top-most hierarchy ancestor for root filtering.
      // Orphan nodes (only reference links) still belong to the root they were
      // created under (`rootId`), so filtering by that root keeps them visible.
      nodes.forEach(function (node) {
        var cursor = node.id;
        var guard = 0;
        while (parentOf[cursor] && guard < 600) {
          cursor = parentOf[cursor];
          guard += 1;
        }
        var declared = str(node.rootId);
        if (cursor === node.id && declared && byId[declared] && !parentOf[declared]) cursor = declared;
        node.groupRoot = cursor;
      });

      var filterRoots = nodes.filter(function (node) { return node.groupRoot === node.id; }).sort(function (a, b) {
        var ka = a.kind === 'root' ? 0 : 1;
        var kb = b.kind === 'root' ? 0 : 1;
        if (ka !== kb) return ka - kb;
        return compareNodes(a, b);
      });
      layout.filterRoots = filterRoots;

      return layout;
    }

    /* ------------------------------------------------- PT-12 visibility */

    /**
     * The export carries tombstones (deleted nodes, removed/dangling edges);
     * the client owns the show-deleted filter. Rebuilds the rendered node/edge
     * sets, adjacency and deterministic layout from the raw graph.
     */
    function rebuildVisible() {
      var showDeleted = state.showDeleted;
      var nodes = [];
      var visibleById = {};
      state.rawNodes.forEach(function (node) {
        if (node.deleted && !showDeleted) return;
        nodes.push(node);
        visibleById[node.id] = node;
      });
      var edges = [];
      state.rawEdges.forEach(function (edge) {
        // Never draw an edge whose endpoint node is absent from the export.
        if (!state.rawNodeById[edge.from] || !state.rawNodeById[edge.to]) return;
        // An endpoint hidden by the show-deleted filter hides the edge too.
        if (!visibleById[edge.from] || !visibleById[edge.to]) return;
        if (!showDeleted && (edge.removed || edge.dangling)) return;
        edges.push(edge);
      });
      state.nodes = nodes;
      state.byId = visibleById;
      state.edges = edges;
      state.edgeById = indexById(edges);
      computeAdjacency();
      state.layout = computeLayout(nodes, edges);
    }

    /** Tombstone edge: removed, dangling, or touching a deleted node. */
    function edgeIsTombstone(edge) {
      if (!edge) return false;
      if (edge.removed || edge.dangling) return true;
      var from = state.rawNodeById[edge.from];
      var to = state.rawNodeById[edge.to];
      return Boolean((from && from.deleted) || (to && to.deleted));
    }

    /* ---------------------------------------------- PT-12 graph data helpers */

    /** Parent node id through the first live structure edge (null if none). */
    function findParentId(nodeId) {
      var parentId = null;
      state.rawEdges.forEach(function (edge) {
        if (parentId) return;
        if (edge.to !== nodeId) return;
        if (edge.removed || edge.dangling) return;
        if (!STRUCTURE_EDGE_TYPES[edge.type]) return;
        if (!state.rawNodeById[edge.from]) return;
        parentId = edge.from;
      });
      return parentId;
    }

    /**
     * Visible descendants of `nodeId` in the current graph data (structure
     * edges only, skipping removed/dangling edges and tombstoned children).
     * BFS order means a parent always appears before its child, which
     * keepSplit() relies on.
     */
    function computeDescendants(nodeId) {
      var out = [];
      var visited = {};
      visited[str(nodeId)] = true;
      var queue = [{ id: str(nodeId), depth: 0 }];
      while (queue.length) {
        var current = queue.shift();
        state.rawEdges.forEach(function (edge) {
          if (edge.from !== current.id) return;
          if (edge.removed || edge.dangling) return;
          if (!STRUCTURE_EDGE_TYPES[edge.type]) return;
          var child = state.rawNodeById[edge.to];
          if (!child || child.deleted || visited[child.id]) return;
          visited[child.id] = true;
          out.push({ id: child.id, title: nodeTitle(child), parentId: current.id, depth: current.depth + 1 });
          queue.push({ id: child.id, depth: current.depth + 1 });
        });
      }
      return out;
    }

    /** Kept-subtree split for the prune dialog: a checked node keeps its subtree. */
    function keepSplit(descendants, keepMap) {
      var kept = {};
      var keptCount = 0;
      descendants.forEach(function (entry) {
        if (keepMap[entry.id] || (entry.parentId && kept[entry.parentId])) {
          kept[entry.id] = true;
          keptCount += 1;
        }
      });
      return { keptCount: keptCount, deleteCount: 1 + descendants.length - keptCount, kept: kept };
    }

    /* ------------------------------------------------------------- geometry */

    function edgeAnchors(from, to) {
      var ax = from.cx;
      var ay = from.cy;
      var bx = to.cx;
      var by = to.cy;
      if (by > ay + 8) {
        return { x1: ax, y1: from.top + NODE_H, x2: bx, y2: to.top, mode: 'down' };
      }
      if (by < ay - 8) {
        // upward cross links: leave/enter through the horizontal sides
        var goLeft = bx < ax;
        return {
          x1: goLeft ? from.left : from.left + NODE_W,
          y1: ay,
          x2: goLeft ? to.left + NODE_W : to.left,
          y2: by,
          mode: goLeft ? 'left' : 'right'
        };
      }
      // same rank: connect the two horizontal sides (or bottom-bottom when close)
      if (Math.abs(bx - ax) > NODE_W + 24) {
        var rightward = bx > ax;
        return {
          x1: rightward ? from.left + NODE_W : from.left,
          y1: ay,
          x2: rightward ? to.left : to.left + NODE_W,
          y2: by,
          mode: rightward ? 'right' : 'left'
        };
      }
      return { x1: ax, y1: from.top + NODE_H, x2: bx, y2: to.top + NODE_H, mode: 'below' };
    }

    /**
     * PT-15 §4.3: the exact cubic-bezier control points of an edge. edgePath()
     * and the label midpoint share this one source of truth so a label always
     * sits on the drawn line.
     */
    function edgeCurve(from, to) {
      var anchor = edgeAnchors(from, to);
      var x1 = anchor.x1;
      var y1 = anchor.y1;
      var x2 = anchor.x2;
      var y2 = anchor.y2;
      if (anchor.mode === 'down') {
        var dy = Math.max(22, (y2 - y1) / 2);
        return { x1: x1, y1: y1, c1x: x1, c1y: y1 + dy, c2x: x2, c2y: y2 - dy, x2: x2, y2: y2 };
      }
      if (anchor.mode === 'below') {
        var bulge = 54;
        return { x1: x1, y1: y1, c1x: x1, c1y: y1 + bulge, c2x: x2, c2y: y2 + bulge, x2: x2, y2: y2 };
      }
      var direction = anchor.mode === 'left' ? -1 : 1;
      var reach = Math.max(42, Math.abs(x2 - x1) * 0.45);
      return {
        x1: x1,
        y1: y1,
        c1x: x1 + direction * reach,
        c1y: y1,
        c2x: x2 - direction * reach,
        c2y: y2,
        x2: x2,
        y2: y2,
      };
    }

    function edgePath(from, to) {
      var curve = edgeCurve(from, to);
      return 'M' + curve.x1 + ',' + curve.y1
        + ' C' + curve.c1x + ',' + curve.c1y
        + ' ' + curve.c2x + ',' + curve.c2y
        + ' ' + curve.x2 + ',' + curve.y2;
    }

    /** Point on the edge curve at parameter t (0..1) — the label anchor. */
    function edgeCurvePoint(curve, t) {
      var inverse = 1 - t;
      var a = inverse * inverse * inverse;
      var b = 3 * inverse * inverse * t;
      var c = 3 * inverse * t * t;
      var d = t * t * t;
      return {
        x: a * curve.x1 + b * curve.c1x + c * curve.c2x + d * curve.x2,
        y: a * curve.y1 + b * curve.c1y + c * curve.c2y + d * curve.y2,
      };
    }

    function edgeTooltip(edge) {
      var from = state.byId[edge.from] ? nodeTitle(state.byId[edge.from]) : edge.from;
      var to = state.byId[edge.to] ? nodeTitle(state.byId[edge.to]) : edge.to;
      // PT-15 §4.3: the relation label is the first thing the user sees on an
      // edge, so it leads the tooltip when present.
      var label = str(edge.label);
      var prefix = label ? t('fieldEdgeLabel') + ': ' + label + ' · ' : '';
      return prefix + edgeTypeLabel(edge.type) + ' · ' + from + ' → ' + to;
    }

    /** Live status for one node, or null when live mode is off / another node. */
    function liveStatusFor(nodeId) {
      if (!state.live || !state.liveStatus) return null;
      if (str(state.liveStatus.nodeId) !== str(nodeId)) return null;
      return state.liveStatus;
    }

    function nodeMetaFor(nodeId) {
      var meta = state.noteMeta && state.noteMeta[nodeId];
      return isObject(meta) ? meta : null;
    }

    function nodeStatusBits(node) {
      var bits = [];
      if (node.deleted) bits.push(t('deletedBadge'));
      else if (nodeMetaFor(node.id) && nodeMetaFor(node.id).archived) bits.push(t('archivedTitle'));
      var live = liveStatusFor(node.id);
      if (live && live.label) bits.push(live.label);
      return bits;
    }

    function nodeAria(node) {
      var text = (node.kind === 'root' ? t('kindRoot') : t('kindNote')) + ': ' + nodeTitle(node);
      if (node.snapshotId) text += ' · ' + t('hasSnapshot');
      var bits = nodeStatusBits(node);
      if (bits.length) text += ' · ' + bits.join(' · ');
      return text;
    }

    /* -------------------------------------------------------------- render */

    function buildMarkerDefs(defs) {
      EDGE_TYPES.forEach(function (type) {
        var style = EDGE_STYLES[type];
        var marker = svgEl('marker', {
          id: uid + '-arrow-' + type,
          viewBox: '0 0 10 10',
          refX: '9',
          refY: '5',
          markerWidth: '7',
          markerHeight: '7',
          orient: 'auto',
          markerUnits: 'strokeWidth'
        });
        marker.appendChild(svgEl('path', { d: 'M0,0 L10,5 L0,10 z', fill: style.color }));
        defs.appendChild(marker);
      });
    }

    function buildNodeEl(node, position) {
      var button = el('button', 'pt-gv__node pt-gv__node--' + (node.kind === 'root' ? 'root' : 'note'));
      button.type = 'button';
      button.style.left = position.left + 'px';
      button.style.top = position.top + 'px';
      button.style.width = NODE_W + 'px';
      button.style.height = NODE_H + 'px';
      button.setAttribute('data-node-id', node.id);
      button.setAttribute('data-kind', node.kind);
      button.setAttribute('aria-label', nodeAria(node));
      button.title = nodeTitle(node) + '\n' + node.id;
      var kindBadge = el('span', 'pt-gv__node-kind', node.kind === 'root' ? t('kindRootShort') : t('kindNoteShort'));
      kindBadge.setAttribute('aria-hidden', 'true');
      var title = el('span', 'pt-gv__node-title', nodeTitle(node));
      var flags = el('span', 'pt-gv__node-flags');
      flags.setAttribute('aria-hidden', 'true');
      button.__ptFlags = flags;
      appendAll(button, [kindBadge, title, flags]);
      return button;
    }

    /** Small status label below a node (live text / tombstone mark). */
    function buildNodeTag(node, position) {
      var tag = el('div', 'pt-gv__node-tag');
      tag.hidden = true;
      tag.style.left = position.left + 'px';
      tag.style.top = (position.top + NODE_H + 3) + 'px';
      tag.setAttribute('data-node-id', node.id);
      return tag;
    }

    /** Refresh live/archived/deleted indicators on one rendered node in place. */
    function applyNodeIndicators(nodeId) {
      var nodeEl = state.nodeEls[nodeId];
      var node = state.byId[nodeId] || state.rawNodeById[nodeId];
      if (!nodeEl || !node) return;
      var meta = nodeMetaFor(nodeId);
      var live = liveStatusFor(nodeId);
      nodeEl.classList.toggle('is-deleted', Boolean(node.deleted));
      nodeEl.classList.toggle('is-archived', Boolean(meta && meta.archived));
      nodeEl.classList.toggle('is-live', Boolean(live));
      var flags = nodeEl.__ptFlags || null;
      if (flags) {
        clearNode(flags);
        if (node.snapshotId) {
          var snap = el('span', 'pt-gv__node-snap', '◆');
          snap.title = t('hasSnapshot');
          flags.appendChild(snap);
        }
        if (node.deleted) {
          flags.appendChild(el('span', 'pt-gv__node-deleted-mark', t('deletedBadge')));
        } else if (meta && meta.archived) {
          var archived = el('span', 'pt-gv__node-archived', t('archivedBadge'));
          archived.title = t('archivedTitle');
          archived.setAttribute('aria-hidden', 'true');
          flags.appendChild(archived);
        }
        if (live) {
          var dot = el('span', 'pt-gv__node-live-dot');
          dot.setAttribute('data-kind', str(live.kind) || 'running');
          dot.title = live.label ? t('liveTitle') + ' · ' + live.label : t('liveTitle');
          dot.setAttribute('aria-hidden', 'true');
          flags.appendChild(dot);
        }
      }
      var tag = state.tagEls[nodeId] || null;
      if (tag) {
        if (live && live.label) {
          tag.hidden = false;
          clearNode(tag);
          tag.className = 'pt-gv__node-tag is-live';
          tag.setAttribute('data-kind', str(live.kind) || 'running');
          tag.appendChild(el('span', 'pt-gv__node-tag-text', live.label));
          tag.title = t('liveTitle') + ' · ' + live.label;
        } else if (node.deleted) {
          tag.hidden = false;
          clearNode(tag);
          tag.className = 'pt-gv__node-tag is-deleted';
          tag.removeAttribute('data-kind');
          tag.textContent = t('deletedBadge');
          tag.title = t('deletedTitle');
        } else {
          tag.hidden = true;
          clearNode(tag);
          tag.className = 'pt-gv__node-tag';
          tag.removeAttribute('data-kind');
          tag.title = '';
        }
      }
      var bits = nodeStatusBits(node);
      nodeEl.title = nodeTitle(node) + '\n' + node.id + (bits.length ? '\n' + bits.join(' · ') : '');
      nodeEl.setAttribute('aria-label', nodeAria(node));
    }

    function applyAllNodeIndicators() {
      Object.keys(state.nodeEls).forEach(applyNodeIndicators);
    }

    /** Current-note highlight (setCurrent); independent from search/selection. */
    function applyCurrentClass() {
      Object.keys(state.nodeEls).forEach(function (id) {
        state.nodeEls[id].classList.toggle('is-current', Boolean(state.currentId) && id === state.currentId);
      });
    }

    function renderGraph() {
      clearHover();
      state.nodeEls = {};
      state.tagEls = {};
      state.edgeEls = {};
      state.edgeHitEls = {};
      clearNode(world);
      if (!state.layout) return;
      var layout = state.layout;
      world.style.width = layout.worldW + 'px';
      world.style.height = layout.worldH + 'px';

      var svg = svgEl('svg', {
        'class': 'pt-gv__edges',
        'aria-hidden': 'false',
        role: 'group',
        width: layout.worldW,
        height: layout.worldH,
        viewBox: '0 0 ' + layout.worldW + ' ' + layout.worldH
      });
      var defs = svgEl('defs', {});
      buildMarkerDefs(defs);
      svg.appendChild(defs);

      state.edges.forEach(function (edge) {
        var from = layout.nodes[edge.from];
        var to = layout.nodes[edge.to];
        if (!from || !to) return;
        var style = edgeStyle(edge.type);
        var styleType = edgeStyleType(edge.type);
        var tombstone = edgeIsTombstone(edge);
        var path = svgEl('path', {
          d: edgePath(from, to),
          fill: 'none',
          stroke: style.color,
          'stroke-width': style.width,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          'marker-end': 'url(#' + uid + '-arrow-' + styleType + ')',
          'class': 'pt-gv__edge pt-gv__edge--' + styleType + (tombstone ? ' pt-gv__edge--tombstone' : '')
        });
        path.setAttribute('data-edge-id', edge.id);
        path.setAttribute('data-type', edge.type);
        if (tombstone) path.setAttribute('data-tombstone', '1');
        svg.appendChild(path);
        state.edgeEls[edge.id] = path;
      });

      // Wider transparent hit paths on top so every edge is individually clickable.
      state.edges.forEach(function (edge) {
        var from = layout.nodes[edge.from];
        var to = layout.nodes[edge.to];
        if (!from || !to) return;
        var hit = svgEl('path', {
          d: edgePath(from, to),
          fill: 'none',
          'class': 'pt-gv__edge-hit' + (edgeIsTombstone(edge) ? ' pt-gv__edge-hit--tombstone' : ''),
          tabindex: '0',
          role: 'button'
        });
        hit.setAttribute('data-edge-id', edge.id);
        var aria = el('title');
        aria.textContent = edgeTooltip(edge);
        hit.appendChild(aria);
        hit.setAttribute('aria-label', edgeTooltip(edge));
        svg.appendChild(hit);
        state.edgeHitEls[edge.id] = hit;
      });

      // PT-15 §4.3: relation labels sit above the transparent hit paths (they
      // never swallow pointer events) and are placed at the curve midpoint with
      // a deterministic greedy collision-avoidance pass.
      var labelLayer = svgEl('g', { 'class': 'pt-gv__edge-labels' });
      renderEdgeLabels(labelLayer, layout);
      svg.appendChild(labelLayer);

      world.appendChild(svg);

      var nodeLayer = el('div', 'pt-gv__nodes');
      nodeLayer.style.width = layout.worldW + 'px';
      nodeLayer.style.height = layout.worldH + 'px';
      state.nodes.forEach(function (node) {
        var position = layout.nodes[node.id];
        if (!position) return;
        var nodeEl = buildNodeEl(node, position);
        nodeLayer.appendChild(nodeEl);
        state.nodeEls[node.id] = nodeEl;
        var tagEl = buildNodeTag(node, position);
        nodeLayer.appendChild(tagEl);
        state.tagEls[node.id] = tagEl;
      });
      world.appendChild(nodeLayer);

      renderLegend();
      renderWarnings();
      applySelectionClasses();
      applyFilterVisibility();
      applySearch(true);
      applyAllNodeIndicators();
      applyCurrentClass();
      updateStats();
      updateToolbarState();
      updateLayoutMode();
    }

    /* PT-15 §4.3: edge relation label rendering. Labels are SVG <text> nodes in
     * the same moved/scaled world as the edges (so pan/zoom/expand keep working)
     * and are truncated + greedily offset so nearby labels stay readable. */
    var EDGE_LABEL_FONT = 11;
    var EDGE_LABEL_MAX_CHARS = 22;

    function labelChars(text) {
      return typeof Array.prototype.slice === 'function' && typeof Array.from === 'function'
        ? Array.from(String(text))
        : String(text).split('');
    }

    function truncateLabel(text, max) {
      var chars = labelChars(text);
      if (chars.length <= max) return String(text);
      return chars.slice(0, max - 1).join('') + '…';
    }

    /** Deterministic width estimate (CJK glyphs are full-width, latin ~0.58em). */
    function estimateLabelWidth(text) {
      var chars = labelChars(text);
      var width = 0;
      for (var index = 0; index < chars.length; index += 1) {
        var code = chars[index].codePointAt ? chars[index].codePointAt(0) : chars[index].charCodeAt(0);
        width += code > 0x2e80 ? EDGE_LABEL_FONT : EDGE_LABEL_FONT * 0.58;
      }
      return width;
    }

    function renderEdgeLabels(layer, layout) {
      var occupied = [];
      function collides(x, y, width, height) {
        for (var index = 0; index < occupied.length; index += 1) {
          var rect = occupied[index];
          if (Math.abs(x - rect.cx) < (width + rect.width) / 2 + 3
            && Math.abs(y - rect.cy) < (height + rect.height) / 2 + 2) return true;
        }
        return false;
      }
      var labelled = [];
      state.edges.forEach(function (edge) {
        if (!str(edge.label)) return;
        if (!layout.nodes[edge.from] || !layout.nodes[edge.to]) return;
        labelled.push(edge);
      });
      // Stable order keeps the collision layout identical across refreshes.
      labelled.sort(function (a, b) { return compareStrings(a.id, b.id); });
      var offsets = [[0, -3], [0, -16], [0, 11], [0, -29], [0, 24], [0, 39]];
      var positions = [0.5, 0.36, 0.64, 0.26, 0.74];
      labelled.forEach(function (edge) {
        var from = layout.nodes[edge.from];
        var to = layout.nodes[edge.to];
        if (!from || !to) return;
        var full = str(edge.label);
        var text = truncateLabel(full, EDGE_LABEL_MAX_CHARS);
        var width = estimateLabelWidth(text);
        var height = EDGE_LABEL_FONT + 3;
        var curve = edgeCurve(from, to);
        var placed = null;
        for (var pIndex = 0; pIndex < positions.length && !placed; pIndex += 1) {
          var anchorPoint = edgeCurvePoint(curve, positions[pIndex]);
          for (var oIndex = 0; oIndex < offsets.length; oIndex += 1) {
            var x = anchorPoint.x + offsets[oIndex][0];
            var y = anchorPoint.y + offsets[oIndex][1];
            if (!collides(x, y, width, height)) {
              placed = { x: x, y: y };
              break;
            }
          }
        }
        if (!placed) {
          var fallbackPoint = edgeCurvePoint(curve, 0.5);
          placed = { x: fallbackPoint.x, y: fallbackPoint.y - 3 };
        }
        occupied.push({ cx: placed.x, cy: placed.y, width: width, height: height });
        var group = svgEl('g', { 'class': 'pt-gv__edge-label-group' });
        group.setAttribute('data-edge-id', edge.id);
        var label = svgEl('text', {
          'class': 'pt-gv__edge-label pt-gv__edge-label--' + edgeStyleType(edge.type),
          x: placed.x,
          y: placed.y,
          'text-anchor': 'middle',
          'dominant-baseline': 'middle'
        });
        label.textContent = text;
        group.appendChild(label);
        var tip = svgEl('title', {});
        tip.textContent = t('fieldEdgeLabel') + ': ' + full;
        group.appendChild(tip);
        layer.appendChild(group);
      });
    }

    function renderLegend() {
      clearNode(legendBody);
      EDGE_TYPES.forEach(function (type) {
        var style = EDGE_STYLES[type];
        var row = el('div', 'pt-gv__legend-row');
        var sample = svgEl('svg', { 'class': 'pt-gv__legend-line', width: '36', height: '10', 'aria-hidden': 'true' });
        var line = svgEl('line', { x1: '2', y1: '5', x2: '27', y2: '5', stroke: style.color, 'stroke-width': '2' });
        if (style.dash) line.setAttribute('stroke-dasharray', style.dash);
        sample.appendChild(line);
        sample.appendChild(svgEl('path', { d: 'M27,2 L34,5 L27,8 z', fill: style.color }));
        row.appendChild(sample);
        row.appendChild(el('span', 'pt-gv__legend-label', edgeTypeLabel(type)));
        legendBody.appendChild(row);
      });
      var nodeRow = el('div', 'pt-gv__legend-row pt-gv__legend-row--nodes');
      nodeRow.appendChild(el('span', 'pt-gv__legend-swatch pt-gv__legend-swatch--root'));
      nodeRow.appendChild(el('span', 'pt-gv__legend-label', t('kindRoot')));
      nodeRow.appendChild(el('span', 'pt-gv__legend-swatch pt-gv__legend-swatch--note'));
      nodeRow.appendChild(el('span', 'pt-gv__legend-label', t('kindNote')));
      legendBody.appendChild(nodeRow);
    }

    function renderWarnings() {
      clearNode(warnList);
      if (!state.warnings.length) {
        warnBox.hidden = true;
        return;
      }
      warnBox.hidden = false;
      warnSummary.textContent = t('warnings') + ' (' + state.warnings.length + ')';
      state.warnings.forEach(function (warning) {
        warnList.appendChild(el('li', 'pt-gv__warn-item', warning));
      });
    }

    function renderRootFilter() {
      clearNode(rootSelect);
      var filterRoots = state.layout ? state.layout.filterRoots || state.layout.roots : [];
      var all = doc.createElement('option');
      all.value = '';
      all.textContent = t('rootFilterAll', { n: filterRoots.length });
      rootSelect.appendChild(all);
      filterRoots.forEach(function (rootNode) {
        var option = doc.createElement('option');
        option.value = rootNode.id;
        option.textContent = rootNode.kind === 'root' ? nodeTitle(rootNode) : nodeTitle(rootNode) + ' · ' + t('orphanGroup');
        option.title = nodeTitle(rootNode) + ' · ' + rootNode.id;
        rootSelect.appendChild(option);
      });
      var hasFilter = state.rootFilter && filterRoots.some(function (item) { return item.id === state.rootFilter; });
      if (!hasFilter) state.rootFilter = '';
      rootSelect.value = state.rootFilter;
    }

    function updateStats() {
      if (!state.raw) {
        stats.textContent = '';
        stats.title = '';
        return;
      }
      var dangling = Number(state.counts && state.counts.dangling) || 0;
      var total = state.nodes.length;
      var layoutRoots = state.layout ? (state.layout.filterRoots || state.layout.roots).length : 0;
      var roots = Number(state.counts && state.counts.roots) > 0 ? Number(state.counts.roots) : layoutRoots;
      var text;
      if (state.rootFilter) {
        var visible = state.filteredCounts || { nodes: total, edges: state.edges.length };
        text = t('statsFiltered', { shown: visible.nodes, total: total, edges: visible.edges });
      } else {
        text = t('stats', { nodes: total, edges: state.edges.length, roots: roots });
      }
      if (dangling > 0) text += t('statsDangling', { n: dangling });
      if (state.hiddenEdges > 0) text += t('statsOrphan', { n: state.hiddenEdges });
      var deleted = Number(state.counts && state.counts.deleted) || 0;
      if (!deleted && state.rawNodes) {
        state.rawNodes.forEach(function (node) { if (node.deleted) deleted += 1; });
      }
      if (state.showDeleted && deleted > 0) text += t('statsDeleted', { n: deleted });
      stats.textContent = text;
      stats.title = text;
    }

    function updateToolbarState() {
      var hasGraph = Boolean(state.layout) && state.nodes.length > 0;
      var ready = hasGraph || (state.raw && state.rawNodes.length > 0);
      fitBtn.disabled = !hasGraph;
      resetBtn.disabled = !hasGraph;
      // Compact's expand button switches tabs, so it works even for an empty graph.
      expandBtn.disabled = compact ? false : !hasGraph;
      searchInput.disabled = !hasGraph;
      rootSelect.disabled = !ready;
      legendBtn.disabled = false;
      refreshBtn.disabled = state.loading;
      showDeletedBtn.disabled = !state.raw;
      showDeletedBtn.setAttribute('aria-pressed', state.showDeleted ? 'true' : 'false');
      showDeletedBtn.classList.toggle('is-active', state.showDeleted);
      errorChip.hidden = !(state.error && state.raw);
      if (state.error && state.raw) {
        errorChip.title = t('refreshFailed') + ': ' + errorMessage(state.error);
      }
    }

    function updateBusy() {
      refreshBtn.classList.toggle('is-busy', state.loading);
      root.classList.toggle('pt-gv--loading', state.loading);
      updateToolbarState();
    }

    function updateBusy() {
      refreshBtn.classList.toggle('is-busy', state.loading);
      root.classList.toggle('pt-gv--loading', state.loading);
      updateToolbarState();
    }

    /* ------------------------------------------------------------- filter */

    function edgeVisibleUnderFilter(edge) {
      if (!state.rootFilter) return true;
      var from = state.byId[edge.from];
      var to = state.byId[edge.to];
      return Boolean(from && to && from.groupRoot === state.rootFilter && to.groupRoot === state.rootFilter);
    }

    function applyFilterVisibility() {
      var filter = state.rootFilter;
      var visibleNodes = 0;
      state.nodes.forEach(function (node) {
        var nodeEl = state.nodeEls[node.id];
        if (!nodeEl) return;
        var visible = !filter || node.groupRoot === filter;
        nodeEl.classList.toggle('is-filtered', !visible);
        if (visible) visibleNodes += 1;
      });
      var visibleEdges = 0;
      state.edges.forEach(function (edge) {
        var visible = edgeVisibleUnderFilter(edge);
        var path = state.edgeEls[edge.id];
        var hit = state.edgeHitEls[edge.id];
        if (path) path.classList.toggle('is-filtered', !visible);
        if (hit) hit.classList.toggle('is-filtered', !visible);
        if (visible) visibleEdges += 1;
      });
      state.filteredCounts = { nodes: visibleNodes, edges: visibleEdges };
      updateStats();
    }

    function onRootFilterChange() {
      var next = str(rootSelect.value);
      state.rootFilter = next;
      if (next && state.selection) {
        var selectionNode = selectedNode();
        var edge = state.selection.type === 'edge' ? state.edgeById[state.selection.id] : null;
        var stillVisible = selectionNode ? selectionNode.groupRoot === next : edge ? edgeVisibleUnderFilter(edge) : false;
        if (!stillVisible) closeInspector();
      }
      applyFilterVisibility();
      fitView();
    }

    /* -------------------------------------------------------------- search */

    function nodeMatches(node, query) {
      if (!query) return false;
      return nodeTitle(node).toLowerCase().indexOf(query) !== -1 || node.id.toLowerCase().indexOf(query) !== -1;
    }

    function applySearch(keepView) {
      var query = state.search;
      state.matches = [];
      if (query) {
        state.nodes.forEach(function (node) {
          if (nodeMatches(node, query)) state.matches.push(node.id);
        });
      }
      Object.keys(state.nodeEls).forEach(function (id) {
        var nodeEl = state.nodeEls[id];
        nodeEl.classList.toggle('is-match', state.matches.indexOf(id) !== -1);
        // Search's own cursor class; `is-current` belongs to setCurrent().
        nodeEl.classList.remove('is-search-current');
      });
      world.classList.toggle('pt-gv--search', Boolean(query));
      searchCount.textContent = query ? (state.matches.length ? t('searchMatches', { n: state.matches.length }) : t('searchNone')) : '';
      searchInput.classList.toggle('has-no-match', Boolean(query) && state.matches.length === 0);
      if (!query) {
        state.matchIndex = -1;
        return;
      }
      if (!state.matches.length) {
        state.matchIndex = -1;
        return;
      }
      if (keepView) {
        state.matchIndex = state.matchIndex >= 0 && state.matchIndex < state.matches.length ? state.matchIndex : 0;
        var current = state.nodeEls[state.matches[state.matchIndex]];
        if (current) current.classList.add('is-search-current');
        return;
      }
      locateMatch(0);
    }

    function locateMatch(index) {
      if (!state.matches.length) return;
      var count = state.matches.length;
      var next = ((index % count) + count) % count;
      state.matchIndex = next;
      Object.keys(state.nodeEls).forEach(function (id) {
        state.nodeEls[id].classList.remove('is-search-current');
      });
      var id = state.matches[next];
      var nodeEl = state.nodeEls[id];
      if (nodeEl) nodeEl.classList.add('is-search-current');
      if (state.byId[id]) centerOnNode(id);
    }

    function onSearchInput() {
      if (searchTimer) global.clearTimeout(searchTimer);
      searchTimer = global.setTimeout(function () {
        searchTimer = 0;
        if (destroyed) return;
        state.search = str(searchInput.value).trim().toLowerCase();
        applySearch(false);
      }, 180);
    }

    function onSearchKey(event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (state.matches.length) locateMatch(state.matchIndex + 1);
      } else if (event.key === 'Escape') {
        event.stopPropagation();
        searchInput.value = '';
        state.search = '';
        applySearch(false);
      }
    }

    function resetSearch() {
      if (searchTimer) { global.clearTimeout(searchTimer); searchTimer = 0; }
      searchInput.value = '';
      state.search = '';
      state.matches = [];
      state.matchIndex = -1;
      applySearch(true);
    }

    /* -------------------------------------------------------- hover highlight */

    function markHot(nodeEl) {
      if (!nodeEl) return;
      nodeEl.classList.add('is-hot');
      hotEls.push(nodeEl);
    }

    function clearHover() {
      if (!hoverKey && !hotEls.length) {
        world.classList.remove('pt-gv--hover');
        return;
      }
      hotEls.forEach(function (nodeEl) {
        try { nodeEl.classList.remove('is-hot'); } catch (error) { /* detached */ }
      });
      hotEls = [];
      hoverKey = '';
      world.classList.remove('pt-gv--hover');
    }

    function highlightNode(nodeId) {
      if (!state.nodeEls[nodeId]) return;
      var key = 'n:' + nodeId;
      if (hoverKey === key) return;
      clearHover();
      hoverKey = key;
      world.classList.add('pt-gv--hover');
      markHot(state.nodeEls[nodeId]);
      (state.adjNodes[nodeId] || []).forEach(function (neighborId) {
        markHot(state.nodeEls[neighborId]);
      });
      (state.adjEdges[nodeId] || []).forEach(function (edgeId) {
        markHot(state.edgeEls[edgeId]);
        markHot(state.edgeHitEls[edgeId]);
      });
    }

    function highlightEdge(edgeId) {
      var edge = state.edgeById[edgeId];
      if (!edge) return;
      var key = 'e:' + edgeId;
      if (hoverKey === key) return;
      clearHover();
      hoverKey = key;
      world.classList.add('pt-gv--hover');
      markHot(state.edgeEls[edgeId]);
      markHot(state.edgeHitEls[edgeId]);
      markHot(state.nodeEls[edge.from]);
      markHot(state.nodeEls[edge.to]);
      [edge.from, edge.to].forEach(function (nodeId) {
        (state.adjEdges[nodeId] || []).forEach(function (neighborEdgeId) {
          markHot(state.edgeEls[neighborEdgeId]);
          markHot(state.edgeHitEls[neighborEdgeId]);
        });
      });
    }

    function computeAdjacency() {
      state.adjNodes = {};
      state.adjEdges = {};
      function addNodeLink(fromId, toId) {
        if (!state.adjNodes[fromId]) state.adjNodes[fromId] = [];
        if (state.adjNodes[fromId].indexOf(toId) === -1) state.adjNodes[fromId].push(toId);
      }
      function addEdgeLink(nodeId, edgeId) {
        if (!state.adjEdges[nodeId]) state.adjEdges[nodeId] = [];
        if (state.adjEdges[nodeId].indexOf(edgeId) === -1) state.adjEdges[nodeId].push(edgeId);
      }
      state.edges.forEach(function (edge) {
        addNodeLink(edge.from, edge.to);
        addNodeLink(edge.to, edge.from);
        addEdgeLink(edge.from, edge.id);
        addEdgeLink(edge.to, edge.id);
      });
    }

    /* ------------------------------------------------------------ transform */

    function applyTransform() {
      if (!world) return;
      world.style.transform = 'translate3d(' + state.tx + 'px,' + state.ty + 'px,0) scale(' + state.k + ')';
      // PT-15 §4.3: below this scale SVG text would be unreadable (and dense);
      // labels come back as soon as the user zooms in.
      world.classList.toggle('pt-gv--labels-hidden', state.k < 0.56);
      zoomLabel.textContent = Math.round(state.k * 100) + '%';
      savePrefsSoon();
    }

    function visibleContentBox() {
      var layout = state.layout;
      if (!layout) return null;
      if (!state.rootFilter) return layout.content;
      var minX = Infinity;
      var minY = Infinity;
      var maxX = -Infinity;
      var maxY = -Infinity;
      state.nodes.forEach(function (node) {
        if (node.groupRoot !== state.rootFilter) return;
        var position = layout.nodes[node.id];
        if (!position) return;
        minX = Math.min(minX, position.left);
        minY = Math.min(minY, position.top);
        maxX = Math.max(maxX, position.left + NODE_W);
        maxY = Math.max(maxY, position.top + NODE_H);
      });
      if (!isFinite(minX)) return layout.content;
      return { x: minX, y: minY, w: Math.max(NODE_W, maxX - minX), h: Math.max(NODE_H, maxY - minY) };
    }

    function fitView() {
      if (!state.layout) return;
      var width = canvas.clientWidth;
      var height = canvas.clientHeight;
      if (width < 30 || height < 30) return;
      var content = visibleContentBox() || state.layout.content;
      var k = Math.min((width - FIT_PADDING * 2) / Math.max(1, content.w), (height - FIT_PADDING * 2) / Math.max(1, content.h));
      k = clamp(k, MIN_SCALE, MAX_SCALE);
      if (k > FIT_MAX_SCALE) k = FIT_MAX_SCALE;
      if (k < FIT_MIN_READABLE) k = FIT_MIN_READABLE;
      state.k = k;
      state.tx = width / 2 - (content.x + content.w / 2) * k;
      state.ty = height / 2 - (content.y + content.h / 2) * k;
      state.autoFit = true;
      applyTransform();
    }

    function centerOnNode(nodeId) {
      if (!state.layout || !state.layout.nodes[nodeId]) return;
      var width = canvas.clientWidth;
      var height = canvas.clientHeight;
      if (width < 30 || height < 30) return;
      var position = state.layout.nodes[nodeId];
      var k = state.k;
      if (k < 0.55) k = READABLE_SCALE;
      state.k = clamp(k, MIN_SCALE, MAX_SCALE);
      state.tx = width / 2 - position.cx * state.k;
      state.ty = height / 2 - position.cy * state.k;
      state.autoFit = false;
      applyTransform();
    }

    function zoomAt(pointerX, pointerY, factor) {
      var oldScale = state.k;
      var newScale = clamp(oldScale * factor, MIN_SCALE, MAX_SCALE);
      if (newScale === oldScale) return;
      state.tx = pointerX - (pointerX - state.tx) * (newScale / oldScale);
      state.ty = pointerY - (pointerY - state.ty) * (newScale / oldScale);
      state.k = newScale;
      state.autoFit = false;
      applyTransform();
    }

    function zoomByStep(factor) {
      if (!state.layout) return;
      zoomAt(canvas.clientWidth / 2, canvas.clientHeight / 2, factor);
    }

    function resetView() {
      resetSearch();
      state.rootFilter = '';
      rootSelect.value = '';
      applyFilterVisibility();
      closeInspector();
      state.autoFit = true;
      fitView();
      toast(t('reset') + ' ✓');
    }

    /* -------------------------------------------------------------- events */

    function onWheel(event) {
      if (!state.layout) return;
      event.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var pointerX = event.clientX - rect.left;
      var pointerY = event.clientY - rect.top;
      var delta = event.deltaY;
      if (event.deltaMode === 1) delta *= 16;
      else if (event.deltaMode === 2) delta *= 400;
      var factor = Math.exp(-delta * 0.0016);
      zoomAt(pointerX, pointerY, factor);
    }

    function onPointerDown(event) {
      if (event.button !== 0) return;
      var target = event.target;
      if (target && target.closest) {
        if (target.closest('.pt-gv__node, .pt-gv__edge-hit, .pt-gv__zoom, .pt-gv__legend, .pt-gv__warnbox, .pt-gv__state, button, input, select, a')) return;
      }
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        tx: state.tx,
        ty: state.ty,
        moved: false
      };
      canvas.classList.add('pt-gv--panning');
      canvas.setAttribute('data-pan', 'panning');
      try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* no capture */ }
    }

    function onPointerMove(event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      var dx = event.clientX - drag.startX;
      var dy = event.clientY - drag.startY;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (!drag.moved) return;
      state.tx = drag.tx + dx;
      state.ty = drag.ty + dy;
      state.autoFit = false;
      applyTransform();
    }

    function endDrag(event) {
      if (!drag) return;
      if (event && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
      var moved = drag.moved;
      drag = null;
      canvas.classList.remove('pt-gv--panning');
      canvas.setAttribute('data-pan', 'idle');
      if (event && event.pointerId !== undefined) {
        try { canvas.releasePointerCapture(event.pointerId); } catch (error) { /* already released */ }
      }
      if (!moved) closeInspector();
    }

    function onWorldPointerOver(event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var nodeEl = target.closest('.pt-gv__node');
      if (nodeEl) {
        highlightNode(nodeEl.getAttribute('data-node-id'));
        return;
      }
      var hit = target.closest('.pt-gv__edge-hit');
      if (hit) {
        highlightEdge(hit.getAttribute('data-edge-id'));
        return;
      }
      clearHover();
    }

    function onWorldClick(event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var nodeEl = target.closest('.pt-gv__node');
      if (nodeEl) {
        event.preventDefault();
        var clickedId = nodeEl.getAttribute('data-node-id');
        selectNode(clickedId);
        if (compact) {
          // PT-12 compact: the host owns the click; the module only highlights.
          if (onSelectNode) {
            try { onSelectNode(clickedId); } catch (error) { reportError(error); }
          }
          return;
        }
        // At an overview scale a click means "show me this node", so focus it
        // at a readable scale (same behaviour as the inspector 居中 button).
        if (state.k < 0.55) centerOnNode(clickedId);
        return;
      }
      var hit = target.closest('.pt-gv__edge-hit');
      if (hit) {
        event.preventDefault();
        selectEdge(hit.getAttribute('data-edge-id'));
      }
    }

    function onWorldDblClick(event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var nodeEl = target.closest('.pt-gv__node');
      if (!nodeEl) return;
      event.preventDefault();
      var nodeId = nodeEl.getAttribute('data-node-id');
      if (compact) {
        // PT-12 compact: double click expands to the graph tab.
        expand();
        return;
      }
      selectNode(nodeId);
      if (state.k < 1) state.k = 1;
      centerOnNode(nodeId);
    }

    function onWorldKeydown(event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      var target = event.target;
      if (!target || !target.closest) return;
      var hit = target.closest('.pt-gv__edge-hit');
      if (hit) {
        event.preventDefault();
        selectEdge(hit.getAttribute('data-edge-id'));
      }
    }

    function onWorldFocusIn(event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var hit = target.closest('.pt-gv__edge-hit');
      if (!hit) return;
      var path = state.edgeEls[hit.getAttribute('data-edge-id')];
      if (path) path.classList.add('is-focused');
    }

    function onWorldFocusOut(event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var hit = target.closest('.pt-gv__edge-hit');
      if (!hit) return;
      var path = state.edgeEls[hit.getAttribute('data-edge-id')];
      if (path) path.classList.remove('is-focused');
    }

    function onWorldContextMenu(event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var nodeEl = target.closest('.pt-gv__node');
      if (nodeEl) {
        event.preventDefault();
        selectNode(nodeEl.getAttribute('data-node-id'));
        showNodeMenu(event.clientX, event.clientY, nodeEl.getAttribute('data-node-id'));
        return;
      }
      var hit = target.closest('.pt-gv__edge-hit');
      if (hit) {
        event.preventDefault();
        selectEdge(hit.getAttribute('data-edge-id'));
      }
    }

    function onCanvasKeydown(event) {
      if (!state.layout) return;
      var step = event.shiftKey ? 120 : 40;
      if (event.key === 'ArrowLeft') { state.tx += step; state.autoFit = false; applyTransform(); event.preventDefault(); }
      else if (event.key === 'ArrowRight') { state.tx -= step; state.autoFit = false; applyTransform(); event.preventDefault(); }
      else if (event.key === 'ArrowUp') { state.ty += step; state.autoFit = false; applyTransform(); event.preventDefault(); }
      else if (event.key === 'ArrowDown') { state.ty -= step; state.autoFit = false; applyTransform(); event.preventDefault(); }
      else if (event.key === '+' || event.key === '=') { zoomByStep(1.2); event.preventDefault(); }
      else if (event.key === '-') { zoomByStep(1 / 1.2); event.preventDefault(); }
      else if (event.key === 'f' || event.key === 'F') { fitView(); event.preventDefault(); }
    }

    function onDocumentKeydown(event) {
      if (event.key !== 'Escape') return;
      if (state.dialog) {
        if (!state.dialog.submitting) closeDialog();
        return;
      }
      if (!menu.hidden) { hideMenu(); return; }
      if (state.expanded) { closeOverlay(true); return; }
      if (state.renaming) { state.renaming = false; renderInspector(); }
    }

    function onDocumentPointerDown(event) {
      if (menu.hidden) return;
      if (event.target && menu.contains(event.target)) return;
      hideMenu();
    }

    function onWindowResize() {
      if (state.autoFit) fitView();
    }

    function onCanvasResize() {
      updateLayoutMode();
      if (state.loading || destroyed) return;
      if (resizeRaf) return;
      resizeRaf = requestFrame(function () {
        resizeRaf = 0;
        if (destroyed) return;
        if (state.autoFit) fitView();
      });
    }

    /* ------------------------------------------------------------- selection */

    function applySelectionClasses() {
      Object.keys(state.nodeEls).forEach(function (id) {
        state.nodeEls[id].classList.remove('is-selected');
        if (state.selection && state.selection.type === 'node' && state.selection.id === id) {
          state.nodeEls[id].classList.add('is-selected');
        }
      });
      Object.keys(state.edgeEls).forEach(function (id) {
        var selected = Boolean(state.selection && state.selection.type === 'edge' && state.selection.id === id);
        state.edgeEls[id].classList.toggle('is-selected', selected);
        if (state.edgeHitEls[id]) state.edgeHitEls[id].classList.toggle('is-selected', selected);
      });
    }

    function selectNode(nodeId) {
      var node = state.byId[nodeId];
      if (!node) {
        var raw = state.rawNodeById[nodeId];
        toast(raw && raw.deleted ? t('nodeDeletedHidden') : t('nodeUnavailable'));
        return;
      }
      state.selection = { type: 'node', id: nodeId };
      state.renaming = false;
      state.detail = null;
      applySelectionClasses();
      // Compact has no inspector: the click is a highlight + host callback.
      if (compact) {
        ensureAudit(nodeId);
        return;
      }
      renderInspector();
    }

    function selectEdge(edgeId) {
      var edge = state.edgeById[edgeId];
      if (!edge) { toast(t('edgeUnavailable')); return; }
      selectEdgeRecord(edge);
    }

    function selectEdgeRecord(edge) {
      state.selection = { type: 'edge', id: edge.id };
      state.renaming = false;
      state.detail = null;
      if (!state.edgeById[edge.id]) state.edgeExtras[edge.id] = edge;
      applySelectionClasses();
      if (compact) return;
      renderInspector();
    }

    function closeInspector() {
      state.selection = null;
      state.detail = null;
      state.renaming = false;
      inspector.hidden = true;
      clearNode(inspectorInner);
      applySelectionClasses();
    }

    function ensureNodeDetail(nodeId) {
      if (state.detail && state.detail.nodeId === nodeId) {
        if (state.detail.loading || state.detail.data || state.detail.error) return;
      }
      state.detail = { nodeId: nodeId, loading: true, data: null, error: null };
      var seq = state.loadSeq;
      // PT-12: a tombstoned node's detail is readable with includeDeleted=1.
      var deleted = Boolean(state.rawNodeById[nodeId] && state.rawNodeById[nodeId].deleted);
      var detailPath = basePath + '/nodes/' + encodeURIComponent(nodeId) + (deleted ? '?includeDeleted=1' : '');
      callFetch(detailPath).then(function (data) {
        if (destroyed || seq !== state.loadSeq) return;
        if (!state.detail || state.detail.nodeId !== nodeId) return;
        state.detail = { nodeId: nodeId, loading: false, data: isObject(data) ? data : null, error: null };
        if (state.selection && state.selection.type === 'node' && state.selection.id === nodeId) renderInspector();
      }, function (error) {
        if (destroyed || seq !== state.loadSeq) return;
        if (!state.detail || state.detail.nodeId !== nodeId) return;
        state.detail = { nodeId: nodeId, loading: false, data: null, error: error };
        if (state.selection && state.selection.type === 'node' && state.selection.id === nodeId) renderInspector();
      });
    }

    function nodeDetailFor(nodeId) {
      if (!state.detail || state.detail.nodeId !== nodeId) return null;
      return state.detail;
    }

    /* ------------------------------------------------------------- inspector */

    function section(title) {
      var wrapper = el('section', 'pt-gv__section');
      wrapper.appendChild(el('h4', 'pt-gv__section-title', title));
      var body = el('div', 'pt-gv__section-body');
      wrapper.appendChild(body);
      return { element: wrapper, body: body };
    }

    function appendSection(target, title) {
      var created = section(title);
      target.appendChild(created.element);
      return created.body;
    }

    function kvRow(label, value, className) {
      var row = el('div', 'pt-gv__kv');
      row.appendChild(el('span', 'pt-gv__kv-key', label));
      var valueEl = el('span', 'pt-gv__kv-val' + (className ? ' ' + className : ''), value);
      row.appendChild(valueEl);
      return row;
    }

    function appendKv(body, label, value, className) {
      var text = value === null || value === undefined ? '' : String(value);
      if (!text) return;
      body.appendChild(kvRow(label, text, className));
    }

    function appendField(body, label, value, options) {
      var text = value === null || value === undefined ? '' : String(value);
      var field = el('div', 'pt-gv__field');
      field.appendChild(el('div', 'pt-gv__field-label', label));
      if (!text) {
        field.appendChild(el('div', 'pt-gv__field-empty', t('none')));
      } else if (options && options.pre) {
        var pre = el('pre', 'pt-gv__pre');
        pre.textContent = text;
        field.appendChild(pre);
      } else {
        field.appendChild(el('div', 'pt-gv__field-value', text));
      }
      body.appendChild(field);
    }

    function actionButton(label, handler, extraClass) {
      var button = el('button', 'pt-gv__btn pt-gv__btn--small' + (extraClass ? ' ' + extraClass : ''), label);
      button.type = 'button';
      button.addEventListener('click', handler);
      return button;
    }

    function iconButton(glyph, label, handler) {
      var button = el('button', 'pt-gv__icon-btn', glyph);
      button.type = 'button';
      button.title = label;
      button.setAttribute('aria-label', label);
      if (handler) button.addEventListener('click', handler);
      return button;
    }

    function renderInspector() {
      if (compact) {
        // Compact has no inspector; the host drives the conversation pane.
        inspector.hidden = true;
        clearNode(inspectorInner);
        return;
      }
      if (!state.selection) {
        inspector.hidden = true;
        clearNode(inspectorInner);
        return;
      }
      inspector.hidden = false;
      clearNode(inspectorInner);
      if (state.selection.type === 'node') {
        var selectedNodeId = state.selection.id;
        renderNodeInspector(selectedNodeId);
        // renderNodeInspector() closes the inspector when the node is no longer
        // visible (stale selection or a delayed refresh). Only fetch the detail
        // while that very selection is still active, otherwise
        // state.selection is null and reading .id would throw (PT-20.1).
        if (state.selection && state.selection.type === 'node' && state.selection.id === selectedNodeId) {
          ensureNodeDetail(selectedNodeId);
        }
      } else {
        renderEdgeInspector(state.selection.id);
      }
    }

    function inspectorHead(kicker, titleText, actions) {
      var head = el('div', 'pt-gv__inspector-head');
      var top = el('div', 'pt-gv__inspector-top');
      var titleWrap = el('div', 'pt-gv__inspector-titles');
      titleWrap.appendChild(el('span', 'pt-gv__inspector-kicker', kicker));
      titleWrap.appendChild(el('h3', 'pt-gv__inspector-title', titleText));
      top.appendChild(titleWrap);
      var actionsWrap = el('div', 'pt-gv__inspector-actions');
      actions.forEach(function (action) { actionsWrap.appendChild(action); });
      actionsWrap.appendChild(iconButton('×', t('close'), closeInspector));
      top.appendChild(actionsWrap);
      head.appendChild(top);
      return head;
    }

    function buildRenameForm(node) {
      var form = el('form', 'pt-gv__rename');
      var label = el('label', 'pt-gv__rename-label', t('rename'));
      var input = doc.createElement('input');
      input.type = 'text';
      input.maxLength = 200;
      input.className = 'pt-gv__rename-input';
      input.value = nodeTitle(node);
      input.setAttribute('aria-label', t('rename'));
      input.autocomplete = 'off';
      label.appendChild(input);
      var save = el('button', 'pt-gv__btn pt-gv__btn--small primary', t('renameSave'));
      save.type = 'submit';
      var cancel = el('button', 'pt-gv__btn pt-gv__btn--small', t('renameCancel'));
      cancel.type = 'button';
      cancel.addEventListener('click', function () {
        state.renaming = false;
        renderInspector();
      });
      var status = el('span', 'pt-gv__status');
      appendAll(form, [label, save, cancel, status]);
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        void saveRename(node.id, input, save, cancel, status);
      });
      global.setTimeout(function () {
        if (input.isConnected) {
          input.focus();
          input.select();
        }
      }, 0);
      return form;
    }

    function requestRename(nodeId, title) {
      return postPatch([{ op: 'updateNode', noteId: nodeId, title: title }]);
    }

    function saveRename(nodeId, input, saveBtn, cancelBtn, statusEl) {
      var title = str(input.value).trim();
      if (!title) {
        statusEl.textContent = t('renameEmpty');
        input.focus();
        return;
      }
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      statusEl.textContent = t('renameSaving');
      requestRename(nodeId, title).then(function (payload) {
        notifyMutate({ op: 'updateNode', nodeId: nodeId, result: payload });
        return requestLoad().then(function () {
          if (destroyed) return;
          if (state.error) throw state.error;
          state.renaming = false;
          if (state.byId[nodeId]) selectNode(nodeId);
          maybeRefreshAudit([nodeId]);
          toast(t('renameSaved'));
        });
      }).catch(function (error) {
        if (destroyed) return;
        statusEl.textContent = t('renameFailed', { msg: mutationErrorText(error) });
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
        reportError(error);
      });
    }

    function localParentChain(nodeId) {
      var chain = [];
      if (!state.layout) return chain;
      var cursor = nodeId;
      var guard = 0;
      while (state.layout.parentOf[cursor] && guard < 4) {
        var parentId = state.layout.parentOf[cursor];
        var edgeId = state.layout.parentEdgeOf[cursor];
        var edge = edgeId ? state.edgeById[edgeId] : null;
        var parent = state.byId[parentId];
        if (!parent) break;
        chain.push({ node: parent, edge: edge });
        cursor = parentId;
        guard += 1;
      }
      return chain;
    }

    function appendNeighborLink(target, nodeId, fallbackText) {
      var node = state.byId[nodeId];
      var label = node ? nodeTitle(node) : (fallbackText || nodeId);
      var button = el('button', 'pt-gv__node-link', label);
      button.type = 'button';
      if (node) {
        button.addEventListener('click', function () { focusNode(nodeId); });
      } else {
        button.disabled = true;
        button.title = t('deletedNeighbor');
      }
      target.appendChild(button);
      return button;
    }

    function edgeRecordsForNode(nodeId, direction) {
      var detail = nodeDetailFor(nodeId);
      var data = detail && detail.data;
      if (data) {
        var list = direction === 'in' ? data.incoming : data.outgoing;
        if (Array.isArray(list)) return list;
      }
      var local = state.edges.filter(function (edge) {
        return direction === 'in' ? edge.to === nodeId : edge.from === nodeId;
      });
      return local;
    }

    function renderEdgeGroup(target, title, edges, direction) {
      if (!edges.length) return;
      var group = el('div', 'pt-gv__edge-group');
      group.appendChild(el('div', 'pt-gv__edge-group-title', title + ' (' + edges.length + ')'));
      var seen = {};
      edges.forEach(function (edge) {
        if (!edge || !edge.id || seen[edge.id]) return;
        seen[edge.id] = true;
        var neighborId = direction === 'in' ? edge.from : edge.to;
        var row = el('div', 'pt-gv__edge-row');
        var arrow = el('span', 'pt-gv__edge-arrow', direction === 'in' ? '←' : '→');
        arrow.setAttribute('aria-hidden', 'true');
        row.appendChild(arrow);
        var nodeWrap = el('span', 'pt-gv__edge-neighbor');
        appendNeighborLink(nodeWrap, neighborId, neighborId);
        row.appendChild(nodeWrap);
        var style = edgeStyle(edge.type);
        var chip = el('span', 'pt-gv__type-chip', edgeTypeLabel(edge.type));
        chip.style.borderColor = style.color;
        chip.style.color = style.color;
        row.appendChild(chip);
        if (edge.dangling) row.appendChild(el('span', 'pt-gv__badge', t('edgeDangling')));
        var open = el('button', 'pt-gv__edge-open', t('edgeInfo'));
        open.type = 'button';
        open.addEventListener('click', function () { selectEdgeRecord(edge); });
        row.appendChild(open);
        group.appendChild(row);
      });
      target.appendChild(group);
    }

    function renderNodeInspector(nodeId) {
      var node = state.byId[nodeId];
      if (!node) { closeInspector(); return; }
      var detail = nodeDetailFor(nodeId);
      var actions = [];
      if (onOpenNote && !node.deleted) {
        actions.push(actionButton(t('openNote'), function () {
          try { onOpenNote(nodeId); } catch (error) { reportError(error); }
        }));
      }
      actions.push(actionButton(t('centerNode'), function () { centerOnNode(nodeId); }));
      if (node.deleted) {
        actions.push(actionButton(t('restoreConfirm'), function () { restoreNode(nodeId); }, 'primary'));
        // PT-20: permanent removal of the tombstone (and its incident edges);
        // root nodes are refused by the host, so the action is not offered.
        if (node.kind !== 'root') {
          actions.push(actionButton(t('purgeConfirm'), function () { purgeNode(nodeId); }, 'danger'));
        }
      } else {
        actions.push(actionButton(t('rename'), function () {
          state.renaming = true;
          renderInspector();
        }));
        actions.push(actionButton(t('deleteConfirm'), function () { deleteNode(nodeId); }, 'danger'));
        if (node.kind !== 'root') {
          actions.push(actionButton(t('reparentConfirm'), function () { reparentNode(nodeId); }));
        }
      }
      inspectorInner.appendChild(inspectorHead(node.kind === 'root' ? t('kindRoot') : t('node'), nodeTitle(node), actions));
      if (state.renaming && !node.deleted) inspectorInner.appendChild(buildRenameForm(node));
      if (node.deleted) inspectorInner.appendChild(el('div', 'pt-gv__hint pt-gv__hint--warn', t('deletedTitle')));

      var body = el('div', 'pt-gv__inspector-body');
      inspectorInner.appendChild(body);

      var meta = appendSection(body, t('sectionMeta'));
      meta.appendChild(kvRow(t('fieldId'), node.id, 'pt-gv__mono'));
      meta.appendChild(kvRow(t('fieldKind'), node.kind === 'root' ? t('kindRoot') : t('kindNote')));
      appendKv(meta, t('fieldRoot'), node.rootId, 'pt-gv__mono');
      appendKv(meta, t('fieldSession'), node.sessionId, 'pt-gv__mono');
      appendKv(meta, t('fieldSnapshot'), node.snapshotId, 'pt-gv__mono');
      appendKv(meta, t('fieldCreated'), formatTime(node.createdAt));
      appendKv(meta, t('fieldUpdated'), formatTime(node.updatedAt));
      if (node.deleted) {
        appendKv(meta, t('fieldDeletedAt'), formatTime(node.deletedAt));
        appendKv(meta, t('fieldDeletedBy'), node.deletedBy, 'pt-gv__mono');
        appendKv(meta, t('fieldDeletedReason'), node.deletedReason);
      }
      var nodeMeta = nodeMetaFor(nodeId);
      if (nodeMeta && nodeMeta.archived) meta.appendChild(kvRow(t('archivedTitle'), t('archivedBadge'), 'pt-gv__warn-text'));
      if (detail && detail.loading) body.appendChild(el('div', 'pt-gv__hint', t('detailLoading')));
      if (detail && detail.error) body.appendChild(el('div', 'pt-gv__hint pt-gv__hint--warn', t('detailFailed')));

      var scene = node.workScene || {};
      var sceneBody = appendSection(body, t('sectionScene'));
      appendField(sceneBody, t('fieldObjective'), scene.objective);
      appendField(sceneBody, t('fieldLastAssistant'), scene.lastAssistant, { pre: true });
      var artifacts = Array.isArray(scene.artifacts) ? scene.artifacts : [];
      var artifactField = el('div', 'pt-gv__field');
      artifactField.appendChild(el('div', 'pt-gv__field-label', t('fieldArtifacts')));
      if (!artifacts.length) {
        artifactField.appendChild(el('div', 'pt-gv__field-empty', t('none')));
      } else {
        var artifactList = el('ul', 'pt-gv__artifact-list');
        artifacts.forEach(function (artifact) {
          var row = el('li', 'pt-gv__artifact');
          row.appendChild(el('span', 'pt-gv__artifact-name', str(artifact && artifact.name)));
          var metaBits = [];
          if (artifact && artifact.kind) metaBits.push(str(artifact.kind));
          if (artifact && isFinite(Number(artifact.bytes))) metaBits.push(formatBytes(artifact.bytes));
          row.appendChild(el('span', 'pt-gv__artifact-meta', metaBits.join(' · ')));
          artifactList.appendChild(row);
        });
        artifactField.appendChild(artifactList);
      }
      sceneBody.appendChild(artifactField);
      var selection = isObject(scene.selection) ? scene.selection : null;
      var selectionField = el('div', 'pt-gv__field');
      selectionField.appendChild(el('div', 'pt-gv__field-label', t('fieldSelection')));
      if (!selection || (!selection.quote && !(Array.isArray(selection.sentenceIds) && selection.sentenceIds.length) && !selection.pairId)) {
        selectionField.appendChild(el('div', 'pt-gv__field-empty', t('none')));
      } else {
        if (selection.quote) {
          var quote = el('pre', 'pt-gv__pre');
          quote.textContent = str(selection.quote);
          selectionField.appendChild(quote);
        }
        if (Array.isArray(selection.sentenceIds) && selection.sentenceIds.length) {
          appendKv(selectionField, t('fieldSentenceIds'), selection.sentenceIds.map(str).join(', '), 'pt-gv__mono');
        }
        appendKv(selectionField, t('fieldPairId'), selection.pairId, 'pt-gv__mono');
        if (selection.page !== null && selection.page !== undefined && selection.page !== '') {
          appendKv(selectionField, t('fieldPage'), str(selection.page));
        }
      }
      sceneBody.appendChild(selectionField);

      var contextBody = appendSection(body, t('sectionContext'));
      var hostContext = detail && detail.data && detail.data.context && isObject(detail.data.context) ? detail.data.context : null;
      if (hostContext && hostContext.text) {
        var contextPre = el('pre', 'pt-gv__pre pt-gv__context');
        contextPre.textContent = str(hostContext.text);
        contextBody.appendChild(contextPre);
        if (hostContext.bytes) contextBody.appendChild(el('div', 'pt-gv__hint', t('contextBytes', { n: hostContext.bytes })));
      } else {
        var chain = localParentChain(nodeId);
        if (!chain.length) {
          contextBody.appendChild(el('div', 'pt-gv__hint', t('noContext')));
        } else {
          contextBody.appendChild(el('div', 'pt-gv__hint', t('contextLocal')));
          chain.forEach(function (item) {
            var line = el('div', 'pt-gv__chain-row');
            line.appendChild(el('span', 'pt-gv__chain-arrow', '↑'));
            line.appendChild(appendNeighborLink(el('span'), item.node.id, nodeTitle(item.node)));
            if (item.edge) line.appendChild(el('span', 'pt-gv__type-chip', edgeTypeLabel(item.edge.type)));
            contextBody.appendChild(line);
          });
        }
      }

      var edgesBody = appendSection(body, t('sectionNodeEdges'));
      var incoming = edgeRecordsForNode(nodeId, 'in');
      var outgoing = edgeRecordsForNode(nodeId, 'out');
      if (!incoming.length && !outgoing.length) {
        edgesBody.appendChild(el('div', 'pt-gv__hint', t('noNodeEdges')));
      } else {
        renderEdgeGroup(edgesBody, t('incoming'), incoming, 'in');
        renderEdgeGroup(edgesBody, t('outgoing'), outgoing, 'out');
      }

      // PT-12 §1.3: latest audit entries touching this node.
      var auditBody = appendSection(body, t('auditTitle'));
      renderAudit(auditBody, nodeId);
      ensureAudit(nodeId);
    }

    function renderEdgeInspector(edgeId) {
      var edge = state.edgeById[edgeId] || state.edgeExtras[edgeId];
      if (!edge) { closeInspector(); return; }
      var fromNode = state.byId[edge.from];
      var toNode = state.byId[edge.to];
      var fromLabel = fromNode ? nodeTitle(fromNode) : edge.from;
      var toLabel = toNode ? nodeTitle(toNode) : edge.to;
      var actions = [actionButton(t('centerNode'), function () {
        var nodeId = fromNode ? edge.from : edge.to;
        if (state.byId[nodeId]) { selectNode(nodeId); centerOnNode(nodeId); }
      })];
      if (!edge.removed) {
        actions.push(actionButton(t('removeEdgeConfirm'), function () { removeEdge(edge.id); }, 'danger'));
      }
      inspectorInner.appendChild(inspectorHead(t('edge') + ' · ' + edgeTypeLabel(edge.type), fromLabel + ' → ' + toLabel, actions));
      var body = el('div', 'pt-gv__inspector-body');
      inspectorInner.appendChild(body);

      var meta = appendSection(body, t('sectionMeta'));
      meta.appendChild(kvRow(t('fieldId'), edge.id, 'pt-gv__mono'));
      meta.appendChild(kvRow(t('fieldKind'), edgeTypeLabel(edge.type) + ' (' + edge.type + ')'));
      // PT-15 §4.3: the relation label is part of the edge detail.
      meta.appendChild(kvRow(t('fieldEdgeLabel'), str(edge.label) || t('none'), str(edge.label) ? 'pt-gv__edge-label-text' : 'pt-gv__hint'));
      var fromRow = el('div', 'pt-gv__kv');
      fromRow.appendChild(el('span', 'pt-gv__kv-key', 'from'));
      var fromWrap = el('span', 'pt-gv__kv-val');
      fromWrap.appendChild(appendNeighborLink(el('span'), edge.from, edge.from));
      fromRow.appendChild(fromWrap);
      meta.appendChild(fromRow);
      var toRow = el('div', 'pt-gv__kv');
      toRow.appendChild(el('span', 'pt-gv__kv-key', 'to'));
      var toWrap = el('span', 'pt-gv__kv-val');
      toWrap.appendChild(appendNeighborLink(el('span'), edge.to, edge.to));
      toRow.appendChild(toWrap);
      meta.appendChild(toRow);
      appendKv(meta, t('fieldCreated'), formatTime(edge.createdAt));
      if (edge.dangling) meta.appendChild(kvRow(t('fieldKind'), t('edgeDangling'), 'pt-gv__warn-text'));
      if (edge.removed) {
        appendKv(meta, t('fieldRemoved'), formatTime(edge.removedAt));
        appendKv(meta, t('fieldDeletedBy'), edge.removedBy, 'pt-gv__mono');
        appendKv(meta, t('fieldDeletedReason'), edge.removedReason);
      }

      var transitionBody = appendSection(body, t('sectionTransition'));
      if (!edge.transition) {
        transitionBody.appendChild(el('div', 'pt-gv__hint', t('none')));
      } else {
        appendField(transitionBody, 'kind', edge.transition.kind);
        appendField(transitionBody, 'summary', edge.transition.summary, { pre: true });
      }

      var deltaBody = appendSection(body, t('sectionDelta'));
      if (edge.delta === null || edge.delta === undefined) {
        deltaBody.appendChild(el('div', 'pt-gv__hint', t('none')));
      } else {
        var deltaPre = el('pre', 'pt-gv__pre pt-gv__context');
        deltaPre.textContent = prettyJson(edge.delta);
        deltaBody.appendChild(deltaPre);
      }

      var checksumBody = appendSection(body, t('sectionChecksum'));
      if (!edge.checksum) checksumBody.appendChild(el('div', 'pt-gv__hint', t('none')));
      else {
        var checksumPre = el('pre', 'pt-gv__pre pt-gv__checksum');
        checksumPre.textContent = edge.checksum;
        checksumBody.appendChild(checksumPre);
      }

      var snapshotsBody = appendSection(body, t('sectionSnapshots'));
      appendSnapshotRow(snapshotsBody, t('baseSnapshot'), edge.baseSnapshot);
      appendSnapshotRow(snapshotsBody, t('childSnapshot'), edge.childSnapshot);
    }

    function appendSnapshotRow(body, label, snapshotId) {
      var row = el('div', 'pt-gv__snapshot-row');
      row.appendChild(el('span', 'pt-gv__kv-key', label));
      var wrap = el('span', 'pt-gv__snapshot-val');
      var id = str(snapshotId);
      if (!id) {
        wrap.appendChild(el('span', 'pt-gv__hint', t('none')));
      } else {
        wrap.appendChild(el('span', 'pt-gv__mono', id));
        var meta = state.snapshots[id];
        if (meta) {
          var bits = [];
          if (isFinite(Number(meta.bytes))) bits.push(formatBytes(meta.bytes));
          var at = formatTime(meta.createdAt);
          if (at) bits.push(t('snapshotAt', { time: at }));
          if (bits.length) wrap.appendChild(el('span', 'pt-gv__snapshot-meta', ' · ' + bits.join(' · ')));
        }
      }
      row.appendChild(wrap);
      body.appendChild(row);
    }

    /* -------------------------------------------------------- overlay / menu */

    function openOverlay() {
      if (state.expanded || destroyed) return;
      state.expanded = true;
      prevOverflow = doc.body.style.overflow;
      doc.body.style.overflow = 'hidden';
      overlayBody.appendChild(bar);
      overlayBody.appendChild(main);
      overlay.hidden = false;
      root.classList.add('pt-gv--expanded');
      expandBtn.setAttribute('aria-pressed', 'true');
      global.setTimeout(function () {
        overlayClose.focus();
        if (state.autoFit) fitView();
      }, 0);
      updateLayoutMode();
      if (state.autoFit) requestFrame(fitView);
    }

    function closeOverlay(restoreFocus) {
      if (!state.expanded) return;
      state.expanded = false;
      overlay.hidden = true;
      root.classList.remove('pt-gv--expanded');
      if (bar.parentNode !== root) {
        root.appendChild(bar);
        root.appendChild(main);
      }
      doc.body.style.overflow = prevOverflow;
      expandBtn.setAttribute('aria-pressed', 'false');
      updateLayoutMode();
      if (state.autoFit) requestFrame(fitView);
      if (restoreFocus) {
        try { expandBtn.focus(); } catch (error) { /* detached */ }
      }
    }

    function toggleOverlay() {
      if (state.expanded) closeOverlay(true);
      else openOverlay();
    }

    function toggleLegend(force) {
      var next = typeof force === 'boolean' ? force : legend.hidden;
      legend.hidden = !next;
      legendBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    }

    function hideMenu() {
      menu.hidden = true;
      clearNode(menu);
    }

    function showNodeMenu(clientX, clientY, nodeId) {
      if (destroyed) return;
      var node = state.byId[nodeId] || state.rawNodeById[nodeId];
      if (!node) return;
      clearNode(menu);
      function item(label, handler) {
        var button = el('button', 'pt-gv__menu-item', label);
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        button.addEventListener('click', function () {
          hideMenu();
          handler();
        });
        menu.appendChild(button);
      }
      item(t('menuCenter'), function () { if (state.byId[nodeId]) centerOnNode(nodeId); });
      if (!compact) item(t('menuDetails'), function () { selectNode(nodeId); });
      if (onOpenNote && !node.deleted) {
        item(t('menuOpen'), function () {
          try { onOpenNote(nodeId); } catch (error) { reportError(error); }
        });
      }
      if (node.deleted) {
        item(t('menuRestore'), function () { restoreNode(nodeId); });
        // PT-20: permanent removal is only offered for non-root tombstones.
        if (node.kind !== 'root') item(t('menuPurge'), function () { purgeNode(nodeId); });
      } else {
        item(t('menuRename'), function () { renameNode(nodeId); });
        if (node.kind !== 'root') item(t('menuMove'), function () { reparentNode(nodeId); });
        item(t('menuDelete'), function () { deleteNode(nodeId); });
      }
      item(t('menuAudit'), function () { openAudit(nodeId); });
      menu.hidden = false;
      menu.style.left = '0px';
      menu.style.top = '0px';
      var rect = menu.getBoundingClientRect();
      var left = Math.min(clientX, Math.max(8, global.innerWidth - rect.width - 8));
      var top = Math.min(clientY, Math.max(8, global.innerHeight - rect.height - 8));
      menu.style.left = left + 'px';
      menu.style.top = top + 'px';
    }

    /* ------------------------------------------------- PT-12 modal dialogs */

    function openDialog(opts) {
      if (destroyed) return;
      if (state.dialog && state.dialog.submitting) return;
      if (state.dialog) closeDialog();
      var settings = opts || {};
      state.dialog = {
        kind: str(settings.kind),
        auditNodeId: str(settings.auditNodeId),
        submitting: false,
        bodyEl: dialogBodyEl,
        onClose: typeof settings.onClose === 'function' ? settings.onClose : null
      };
      var title = str(settings.title);
      dialogTitleEl.textContent = title;
      dialogPanel.setAttribute('aria-label', title);
      clearNode(dialogBodyEl);
      if (settings.body) dialogBodyEl.appendChild(settings.body);
      clearNode(dialogFootEl);
      (settings.actions || []).forEach(function (action) {
        if (action) dialogFootEl.appendChild(action);
      });
      dialogBackdrop.hidden = false;
      dialogRestoreFocus = doc.activeElement || null;
      global.setTimeout(function () {
        if (destroyed || !state.dialog) return;
        var focusTarget = settings.autofocus || null;
        if (!focusTarget) {
          focusTarget = dialogBodyEl.querySelector
            ? (dialogBodyEl.querySelector('input') || dialogBodyEl.querySelector('select') || dialogBodyEl.querySelector('textarea') || dialogBodyEl.querySelector('button'))
            : null;
        }
        if (!focusTarget) focusTarget = dialogCloseBtn;
        try { if (focusTarget && focusTarget.focus) focusTarget.focus(); } catch (error) { /* detached */ }
      }, 0);
    }

    function closeDialog() {
      if (!state.dialog) return;
      var closing = state.dialog;
      state.dialog = null;
      dialogBackdrop.hidden = true;
      clearNode(dialogBodyEl);
      clearNode(dialogFootEl);
      if (closing.onClose) {
        try { closing.onClose(); } catch (error) { reportError(error); }
      }
      var target = dialogRestoreFocus;
      dialogRestoreFocus = null;
      if (target && typeof target.focus === 'function') {
        try { target.focus(); } catch (error) { /* detached */ }
      }
    }

    function dialogHint(text, warn) {
      return el('div', 'pt-gv__hint' + (warn ? ' pt-gv__hint--warn' : ''), text);
    }

    function buildReasonField() {
      var wrap = el('label', 'pt-gv__dialog-field');
      wrap.appendChild(el('span', 'pt-gv__dialog-field-label', t('reasonLabel')));
      var input = doc.createElement('textarea');
      input.className = 'pt-gv__dialog-reason';
      input.rows = 2;
      input.maxLength = MAX_REASON;
      input.setAttribute('aria-label', t('reasonLabel'));
      wrap.appendChild(input);
      return { element: wrap, input: input };
    }

    function dialogStatusEl() {
      return el('span', 'pt-gv__status');
    }

    /**
     * Execute one dialog-initiated GraphPatch: busy-lock the dialog, close it on
     * success (toast + onMutate + reload + audit refresh), keep it open with the
     * error code/message on failure.
     */
    function submitDialogOps(config) {
      if (destroyed || !state.dialog) return;
      if (state.dialog.submitting) return;
      var busy = typeof config.busy === 'function' ? config.busy : function () {};
      var statusEl = config.status || null;
      if (statusEl) statusEl.textContent = config.busyText || t('savingLabel');
      state.dialog.submitting = true;
      busy(true);
      postPatch(config.ops).then(function (payload) {
        if (destroyed) return;
        busy(false);
        // Optional post-commit hook (PT-20: persist the "don't ask again" choice
        // only after the delete actually succeeded).
        if (typeof config.onSuccess === 'function') {
          try { config.onSuccess(payload); } catch (error) { reportError(error); }
        }
        closeDialog();
        var info = {
          op: config.info && config.info.op ? str(config.info.op) : '',
          result: payload
        };
        if (config.info && config.info.nodeId) info.nodeId = str(config.info.nodeId);
        if (config.info && config.info.edgeId) info.edgeId = str(config.info.edgeId);
        finishMutation(info, config.successText || t('mutationDone'));
        return undefined;
      }).catch(function (error) {
        if (destroyed) return;
        busy(false);
        if (state.dialog) state.dialog.submitting = false;
        var message = mutationErrorText(error);
        if (statusEl) statusEl.textContent = config.failureText ? config.failureText(message) : t('mutateFailed', { msg: message });
        reportError(error);
        toast(t('mutateFailed', { msg: message }));
      });
    }

    function selectOption(value, text) {
      var option = doc.createElement('option');
      option.value = value;
      option.textContent = text;
      return option;
    }

    /* -------------------------------------------- PT-12 mutation dialogs */

    function deleteNode(nodeId) {
      if (destroyed) return;
      var node = state.rawNodeById[nodeId] || null;
      if (!node) { toast(t('nodeUnavailable')); return; }
      if (node.deleted) { toast(t('deletedTitle')); return; }
      var descendants = computeDescendants(nodeId);
      // PT-20: "本次启动不再提示" is host process-local state. Only a delete with no
      // visible descendants may skip the dialog; a node with children must still
      // pick cascade/prune explicitly. The failure path is the same as the
      // dialog's (structured error toast), and no `reason` is required.
      if (!descendants.length && state.deletePrefs.skipConfirm === true) {
        postPatch([{ op: 'removeNode', noteId: nodeId, confirm: true, policy: 'refuse' }]).then(function (payload) {
          if (destroyed) return;
          finishMutation({ op: 'removeNode', nodeId: nodeId, result: payload }, t('deleteDone', { n: 1 }));
        }).catch(function (error) {
          if (destroyed) return;
          var message = mutationErrorText(error);
          reportError(error);
          toast(t('deleteFailed', { msg: message }));
        });
        return;
      }
      var pruneSupported = descendants.length > 0 && node.kind !== 'root' && Boolean(findParentId(nodeId));
      var policy = '';
      var keepMap = {};
      var update = function () {};
      var body = el('div', 'pt-gv__dialog-content');
      var target = el('div', 'pt-gv__dialog-target');
      target.appendChild(el('span', 'pt-gv__dialog-target-title', nodeTitle(node)));
      target.appendChild(el('code', 'pt-gv__dialog-target-id', node.id));
      body.appendChild(target);
      var statusEl = dialogStatusEl();
      var reason = buildReasonField();
      var confirmBtn = el('button', 'pt-gv__btn primary danger', t('deleteConfirm'));
      confirmBtn.type = 'button';
      confirmBtn.disabled = true;
      var cancelBtn = actionButton(t('cancel'), function () { closeDialog(); });
      if (!descendants.length) {
        body.appendChild(dialogHint(t('deleteLeafHint'), false));
        confirmBtn.disabled = false;
      } else {
        body.appendChild(dialogHint(t('deleteChildrenHint', { n: descendants.length }), false));
        var policies = el('div', 'pt-gv__dialog-policies');
        policies.setAttribute('role', 'radiogroup');
        policies.setAttribute('aria-label', t('deleteTitle'));
        var policyLabels = { refuse: 'policyRefuse', cascade: 'policyCascade', prune: 'policyPrune' };
        ['refuse', 'cascade', 'prune'].forEach(function (value) {
          var option = el('label', 'pt-gv__dialog-policy');
          var input = doc.createElement('input');
          input.type = 'radio';
          input.name = uid + '-policy';
          input.value = value;
          input.checked = false;
          if (value === 'prune' && !pruneSupported) input.disabled = true;
          input.addEventListener('change', function () {
            if (!input.checked) return;
            policy = value;
            update();
          });
          option.appendChild(input);
          option.appendChild(el('span', 'pt-gv__dialog-policy-label', t(policyLabels[value])));
          policies.appendChild(option);
        });
        body.appendChild(policies);
        var refuseHint = dialogHint(t('policyRefuseHint'), true);
        refuseHint.hidden = true;
        body.appendChild(refuseHint);
        if (!pruneSupported) body.appendChild(dialogHint(t('policyPruneRootHint'), false));
        var prunePanel = el('div', 'pt-gv__dialog-prune');
        prunePanel.hidden = true;
        prunePanel.appendChild(dialogHint(t('policyPruneHint'), false));
        var keepList = el('div', 'pt-gv__keep-list');
        descendants.forEach(function (entry) {
          var row = el('label', 'pt-gv__keep-row');
          row.style.paddingLeft = (4 + Math.min(entry.depth - 1, 6) * 12) + 'px';
          var box = doc.createElement('input');
          box.type = 'checkbox';
          box.value = entry.id;
          box.checked = false;
          box.addEventListener('change', function () {
            if (box.checked) keepMap[entry.id] = true;
            else delete keepMap[entry.id];
            update();
          });
          row.appendChild(box);
          row.appendChild(el('span', 'pt-gv__keep-title', entry.title));
          row.appendChild(el('code', 'pt-gv__keep-id', entry.id));
          keepList.appendChild(row);
        });
        prunePanel.appendChild(keepList);
        body.appendChild(prunePanel);
        var summary = el('div', 'pt-gv__dialog-summary');
        summary.setAttribute('aria-live', 'polite');
        body.appendChild(summary);
        update = function () {
          refuseHint.hidden = policy !== 'refuse';
          prunePanel.hidden = policy !== 'prune';
          var split = keepSplit(descendants, policy === 'prune' ? keepMap : {});
          summary.textContent = t('deleteSummary', { n: split.deleteCount, m: split.keptCount });
          confirmBtn.disabled = !(policy === 'cascade' || (policy === 'prune' && pruneSupported));
        };
      }
      body.appendChild(reason.element);
      // PT-20: "本次启动不再提示" sits outside the policy area, right after the
      // reason field. It is a host process-local preference (memory only); for a
      // node with descendants this action still requires an explicit policy.
      var skipWrap = el('label', 'pt-gv__dialog-check');
      var skipBox = doc.createElement('input');
      skipBox.type = 'checkbox';
      skipBox.checked = false;
      skipBox.setAttribute('aria-label', t('deleteSkipConfirm'));
      skipWrap.title = t('deleteSkipConfirmHint');
      skipWrap.appendChild(skipBox);
      skipWrap.appendChild(el('span', 'pt-gv__dialog-check-label', t('deleteSkipConfirm')));
      body.appendChild(skipWrap);
      body.appendChild(statusEl);
      var busy = makeBusyController([confirmBtn, cancelBtn, dialogCloseBtn]);
      confirmBtn.addEventListener('click', function () {
        if (confirmBtn.disabled || destroyed) return;
        if (descendants.length && !policy) return;
        var op = { op: 'removeNode', noteId: nodeId, confirm: true };
        var reasonText = str(reason.input.value).trim();
        if (reasonText) op.reason = reasonText.slice(0, MAX_REASON);
        var deleteCount = 1 + descendants.length;
        if (!descendants.length) {
          op.policy = 'refuse';
          deleteCount = 1;
        } else if (policy === 'prune') {
          op.policy = 'prune';
          var split = keepSplit(descendants, keepMap);
          deleteCount = split.deleteCount;
          op.keep = descendants.filter(function (entry) { return Boolean(keepMap[entry.id]); }).map(function (entry) { return entry.id; });
        } else {
          op.policy = 'cascade';
        }
        submitDialogOps({
          ops: [op],
          busy: busy,
          status: statusEl,
          info: { op: 'removeNode', nodeId: nodeId },
          busyText: t('deleting'),
          successText: t('deleteDone', { n: deleteCount }),
          failureText: function (message) { return t('deleteFailed', { msg: message }); },
          onSuccess: function () {
            if (skipBox.checked) void saveDeletePrefs(true);
          }
        });
      });
      openDialog({ kind: 'delete', title: t('deleteTitle'), body: body, actions: [cancelBtn, confirmBtn] });
      update();
    }

    function restoreNode(nodeId) {
      if (destroyed) return;
      var node = state.rawNodeById[nodeId] || null;
      if (!node) { toast(t('nodeUnavailable')); return; }
      if (!node.deleted) { toast(t('nodeNotDeleted')); return; }
      var body = el('div', 'pt-gv__dialog-content');
      var target = el('div', 'pt-gv__dialog-target');
      target.appendChild(el('span', 'pt-gv__dialog-target-title', nodeTitle(node)));
      target.appendChild(el('code', 'pt-gv__dialog-target-id', node.id));
      body.appendChild(target);
      body.appendChild(dialogHint(t('restoreBody', { title: nodeTitle(node) }), false));
      var includeWrap = el('label', 'pt-gv__dialog-check');
      var include = doc.createElement('input');
      include.type = 'checkbox';
      include.checked = false;
      includeWrap.appendChild(include);
      includeWrap.appendChild(el('span', 'pt-gv__dialog-check-label', t('restoreIncludeDescendants')));
      body.appendChild(includeWrap);
      var statusEl = dialogStatusEl();
      var reason = buildReasonField();
      body.appendChild(reason.element);
      body.appendChild(statusEl);
      var confirmBtn = el('button', 'pt-gv__btn primary', t('restoreConfirm'));
      confirmBtn.type = 'button';
      var cancelBtn = actionButton(t('cancel'), function () { closeDialog(); });
      var busy = makeBusyController([confirmBtn, cancelBtn, dialogCloseBtn]);
      confirmBtn.addEventListener('click', function () {
        var op = { op: 'restoreNode', noteId: nodeId, confirm: true, includeDescendants: Boolean(include.checked) };
        var reasonText = str(reason.input.value).trim();
        if (reasonText) op.reason = reasonText.slice(0, MAX_REASON);
        submitDialogOps({
          ops: [op],
          busy: busy,
          status: statusEl,
          info: { op: 'restoreNode', nodeId: nodeId },
          busyText: t('restoring'),
          successText: t('restoreDone'),
          failureText: function (message) { return t('restoreFailed', { msg: message }); }
        });
      });
      openDialog({ kind: 'restore', title: t('restoreTitle'), body: body, actions: [cancelBtn, confirmBtn] });
    }

    /**
     * PT-20: permanently remove a tombstoned node. The host deletes the node and
     * every incident edge (structure and reference/embed) and physically deletes
     * the backing note file, so the tombstone disappears from the graph, the
     * export and the "show deleted" list, and a reload/backfill cannot bring it
     * back. This is the one mutation that requires an explicit second
     * confirmation: the dialog states the node, the incident-edge count and that
     * the action cannot be undone.
     */
    function purgeNode(nodeId) {
      if (destroyed) return;
      var node = state.rawNodeById[nodeId] || null;
      if (!node) { toast(t('nodeUnavailable')); return; }
      if (!node.deleted) { toast(t('nodeNotPurged')); return; }
      if (node.kind === 'root') { toast(t('purgeRootBlocked')); return; }
      var incident = state.rawEdges.filter(function (edge) {
        return edge && (edge.from === nodeId || edge.to === nodeId);
      });
      var body = el('div', 'pt-gv__dialog-content');
      var target = el('div', 'pt-gv__dialog-target');
      target.appendChild(el('span', 'pt-gv__dialog-target-title', nodeTitle(node)));
      target.appendChild(el('code', 'pt-gv__dialog-target-id', node.id));
      body.appendChild(target);
      body.appendChild(dialogHint(t('purgeBody', { title: nodeTitle(node), n: incident.length }), true));
      var statusEl = dialogStatusEl();
      body.appendChild(statusEl);
      var confirmBtn = el('button', 'pt-gv__btn primary danger', t('purgeConfirm'));
      confirmBtn.type = 'button';
      var cancelBtn = actionButton(t('cancel'), function () { closeDialog(); });
      var busy = makeBusyController([confirmBtn, cancelBtn, dialogCloseBtn]);
      confirmBtn.addEventListener('click', function () {
        submitDialogOps({
          ops: [{ op: 'purgeNode', noteId: nodeId, confirm: true }],
          busy: busy,
          status: statusEl,
          info: { op: 'purgeNode', nodeId: nodeId },
          busyText: t('purging'),
          successText: t('purgeDone'),
          failureText: function (message) { return t('purgeFailed', { msg: message }); }
        });
      });
      openDialog({ kind: 'purge', title: t('purgeTitle'), body: body, actions: [cancelBtn, confirmBtn] });
    }

    function renameNode(nodeId) {
      if (destroyed) return;
      var node = state.rawNodeById[nodeId] || null;
      if (!node) { toast(t('nodeUnavailable')); return; }
      if (node.deleted) { toast(t('deletedTitle')); return; }
      if (!compact) {
        // Full mode keeps the existing inspector rename form.
        if (state.byId[nodeId]) {
          selectNode(nodeId);
          state.renaming = true;
          renderInspector();
        }
        return;
      }
      var body = el('div', 'pt-gv__dialog-content');
      var field = el('label', 'pt-gv__dialog-field');
      field.appendChild(el('span', 'pt-gv__dialog-field-label', t('rename')));
      var input = doc.createElement('input');
      input.type = 'text';
      input.maxLength = 200;
      input.className = 'pt-gv__rename-input';
      input.value = nodeTitle(node);
      input.setAttribute('aria-label', t('rename'));
      input.autocomplete = 'off';
      field.appendChild(input);
      body.appendChild(field);
      var statusEl = dialogStatusEl();
      body.appendChild(statusEl);
      var confirmBtn = el('button', 'pt-gv__btn primary', t('renameSave'));
      confirmBtn.type = 'button';
      var cancelBtn = actionButton(t('renameCancel'), function () { closeDialog(); });
      var busy = makeBusyController([confirmBtn, cancelBtn, dialogCloseBtn]);
      function submit() {
        var title = str(input.value).trim();
        if (!title) {
          statusEl.textContent = t('renameEmpty');
          input.focus();
          return;
        }
        submitDialogOps({
          ops: [{ op: 'updateNode', noteId: nodeId, title: title }],
          busy: busy,
          status: statusEl,
          info: { op: 'updateNode', nodeId: nodeId },
          busyText: t('renameSaving'),
          successText: t('renameSaved'),
          failureText: function (message) { return t('renameFailed', { msg: message }); }
        });
      }
      confirmBtn.addEventListener('click', submit);
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') { event.preventDefault(); submit(); }
      });
      openDialog({ kind: 'rename', title: t('rename'), body: body, actions: [cancelBtn, confirmBtn], autofocus: input });
    }

    function reparentNode(nodeId) {
      if (destroyed) return;
      var node = state.rawNodeById[nodeId] || null;
      if (!node) { toast(t('nodeUnavailable')); return; }
      if (node.deleted) { toast(t('deletedTitle')); return; }
      if (node.kind === 'root') { toast(t('reparentRootBlocked')); return; }
      var currentParentId = findParentId(nodeId);
      var blocked = {};
      blocked[nodeId] = true;
      computeDescendants(nodeId).forEach(function (entry) { blocked[entry.id] = true; });
      var candidates = state.rawNodes.filter(function (candidate) {
        if (candidate.deleted) return false;
        if (blocked[candidate.id]) return false;
        if (candidate.id === currentParentId) return false;
        return true;
      });
      candidates.sort(function (a, b) {
        var ka = a.kind === 'root' ? 0 : 1;
        var kb = b.kind === 'root' ? 0 : 1;
        if (ka !== kb) return ka - kb;
        return compareNodes(a, b);
      });
      var body = el('div', 'pt-gv__dialog-content');
      var target = el('div', 'pt-gv__dialog-target');
      target.appendChild(el('span', 'pt-gv__dialog-target-title', nodeTitle(node)));
      target.appendChild(el('code', 'pt-gv__dialog-target-id', node.id));
      body.appendChild(target);
      body.appendChild(dialogHint(t('reparentBody', { title: nodeTitle(node) }), false));
      var field = el('label', 'pt-gv__dialog-field');
      field.appendChild(el('span', 'pt-gv__dialog-field-label', t('reparentParentLabel')));
      var select = doc.createElement('select');
      select.className = 'pt-gv__dialog-select';
      select.setAttribute('aria-label', t('reparentParentLabel'));
      select.appendChild(selectOption('', '—'));
      candidates.forEach(function (candidate) {
        select.appendChild(selectOption(candidate.id, nodeTitle(candidate) + (candidate.kind === 'root' ? ' · ' + t('kindRootShort') : '')));
      });
      select.disabled = !candidates.length;
      field.appendChild(select);
      body.appendChild(field);
      if (!candidates.length) body.appendChild(dialogHint(t('reparentNoCandidates'), true));
      var statusEl = dialogStatusEl();
      var reason = buildReasonField();
      body.appendChild(reason.element);
      body.appendChild(statusEl);
      var confirmBtn = el('button', 'pt-gv__btn primary', t('reparentConfirm'));
      confirmBtn.type = 'button';
      confirmBtn.disabled = true;
      var cancelBtn = actionButton(t('cancel'), function () { closeDialog(); });
      select.addEventListener('change', function () {
        confirmBtn.disabled = !str(select.value);
      });
      var busy = makeBusyController([confirmBtn, cancelBtn, dialogCloseBtn]);
      confirmBtn.addEventListener('click', function () {
        var parentId = str(select.value);
        if (!parentId || confirmBtn.disabled) return;
        var op = { op: 'reparentNode', noteId: nodeId, confirm: true, parentId: parentId };
        var reasonText = str(reason.input.value).trim();
        if (reasonText) op.reason = reasonText.slice(0, MAX_REASON);
        submitDialogOps({
          ops: [op],
          busy: busy,
          status: statusEl,
          info: { op: 'reparentNode', nodeId: nodeId },
          busyText: t('reparenting'),
          successText: t('reparentDone'),
          failureText: function (message) { return t('reparentFailed', { msg: message }); }
        });
      });
      openDialog({ kind: 'reparent', title: t('reparentTitle'), body: body, actions: [cancelBtn, confirmBtn], autofocus: select });
    }

    function removeEdge(edgeId) {
      if (destroyed) return;
      var edge = state.rawEdgeById[edgeId] || state.edgeById[edgeId] || null;
      if (!edge) { toast(t('edgeUnavailable')); return; }
      if (edge.removed) { toast(t('removeEdgeDone')); return; }
      var fromNode = state.rawNodeById[edge.from];
      var toNode = state.rawNodeById[edge.to];
      var fromLabel = fromNode ? nodeTitle(fromNode) : edge.from;
      var toLabel = toNode ? nodeTitle(toNode) : edge.to;
      var body = el('div', 'pt-gv__dialog-content');
      var target = el('div', 'pt-gv__dialog-target');
      target.appendChild(el('span', 'pt-gv__dialog-target-title', fromLabel + ' → ' + toLabel));
      target.appendChild(el('code', 'pt-gv__dialog-target-id', edge.id));
      body.appendChild(target);
      body.appendChild(dialogHint(t('removeEdgeBody', { from: fromLabel, to: toLabel, type: edgeTypeLabel(edge.type) }), false));
      if (STRUCTURE_EDGE_TYPES[edge.type]) body.appendChild(dialogHint(t('removeEdgeStructureHint'), true));
      var statusEl = dialogStatusEl();
      body.appendChild(statusEl);
      var confirmBtn = el('button', 'pt-gv__btn primary danger', t('removeEdgeConfirm'));
      confirmBtn.type = 'button';
      var cancelBtn = actionButton(t('cancel'), function () { closeDialog(); });
      var busy = makeBusyController([confirmBtn, cancelBtn, dialogCloseBtn]);
      confirmBtn.addEventListener('click', function () {
        submitDialogOps({
          ops: [{ op: 'removeEdge', edgeId: edge.id, confirm: true }],
          busy: busy,
          status: statusEl,
          info: { op: 'removeEdge', edgeId: edge.id },
          busyText: t('removingEdge'),
          successText: t('removeEdgeDone'),
          failureText: function (message) { return t('removeEdgeFailed', { msg: message }); }
        });
      });
      openDialog({ kind: 'removeEdge', title: t('removeEdgeTitle'), body: body, actions: [cancelBtn, confirmBtn] });
    }

    /* ------------------------------------------------------ PT-12 audit UI */

    function auditActorLabel(actor) {
      if (!isObject(actor)) return t('actorSystem');
      if (actor.kind === 'agent') return t('actorAgent');
      if (actor.kind === 'user') return t('actorUser');
      return t('actorSystem');
    }

    function clipText(value, max) {
      var text = str(value);
      return text.length > max ? text.slice(0, max) + '…' : text;
    }

    function auditIdsText(ids) {
      return ids.slice(0, 3).map(function (id) { return clipText(id, 22); }).join(', ');
    }

    function renderAudit(container, nodeId) {
      if (!container) return;
      clearNode(container);
      var id = str(nodeId);
      var audit = state.audit;
      if (!fetchJson) {
        container.appendChild(dialogHint(t('fetchUnavailable'), true));
        return;
      }
      var head = el('div', 'pt-gv__audit-head');
      var stateEl = el('span', 'pt-gv__audit-state');
      head.appendChild(stateEl);
      head.appendChild(actionButton(t('auditRefresh'), function (event) {
        if (event && event.stopPropagation) event.stopPropagation();
        void fetchAudit(id, true);
      }));
      container.appendChild(head);
      var loaded = audit.nodeId === id && !audit.loading;
      if (!loaded) {
        stateEl.textContent = t('auditLoading');
      } else if (audit.error) {
        stateEl.textContent = '';
        container.appendChild(dialogHint(t('auditFailed', { msg: errorMessage(audit.error) }), true));
        return;
      } else {
        stateEl.textContent = '';
      }
      if (!loaded) return;
      (audit.warnings || []).forEach(function (warning) {
        container.appendChild(dialogHint(t('auditWarnings', { msg: warning }), true));
      });
      if (!audit.entries.length) {
        container.appendChild(dialogHint(t('auditEmpty'), false));
        return;
      }
      audit.entries.slice(0, AUDIT_LIMIT).forEach(function (entry) {
        if (!isObject(entry)) return;
        var row = el('div', 'pt-gv__audit-row');
        var top = el('div', 'pt-gv__audit-top');
        top.appendChild(el('span', 'pt-gv__audit-time', formatTime(entry.at)));
        top.appendChild(el('span', 'pt-gv__audit-op', clipText(entry.op, 40) || '?'));
        var actor = auditActorLabel(entry.actor);
        if (entry.actor && entry.actor.noteId) actor += ' · ' + clipText(entry.actor.noteId, 18);
        top.appendChild(el('span', 'pt-gv__audit-actor', actor));
        row.appendChild(top);
        if (entry.reason) row.appendChild(el('div', 'pt-gv__audit-reason', clipText(entry.reason, 160)));
        var targetBits = [];
        var target = isObject(entry.target) ? entry.target : null;
        if (target && Array.isArray(target.nodeIds) && target.nodeIds.length) {
          targetBits.push(t('auditTargetNode', { ids: auditIdsText(target.nodeIds) }));
        }
        if (target && Array.isArray(target.edgeIds) && target.edgeIds.length) {
          targetBits.push(t('auditTargetEdge', { ids: auditIdsText(target.edgeIds) }));
        }
        if (target && target.path) targetBits.push(clipText(target.path, 80));
        if (targetBits.length) row.appendChild(el('div', 'pt-gv__audit-target', targetBits.join(' · ')));
        row.title = [str(entry.id), formatTime(entry.at), str(entry.op), str(entry.reason)].filter(Boolean).join(' · ');
        container.appendChild(row);
      });
      if (audit.hasMore) container.appendChild(dialogHint(t('auditMore'), false));
    }

    function renderAuditSurfaces(nodeId) {
      var id = str(nodeId);
      if (!compact && state.selection && state.selection.type === 'node' && state.selection.id === id) {
        renderInspector();
      }
      if (state.dialog && state.dialog.auditNodeId && state.dialog.auditNodeId === id) {
        renderAudit(state.dialog.bodyEl, id);
      }
    }

    function fetchAudit(nodeId, force) {
      var id = str(nodeId).trim();
      if (!id || destroyed || !fetchJson || !state.raw) return Promise.resolve();
      if (!force && state.audit.nodeId === id && state.audit.loading) return Promise.resolve();
      var previous = state.audit;
      var seq = previous.seq + 1;
      state.audit = {
        nodeId: id,
        loading: true,
        entries: previous.nodeId === id ? previous.entries : [],
        hasMore: previous.nodeId === id ? previous.hasMore : false,
        warnings: [],
        error: null,
        seq: seq
      };
      var auditPath = basePath + '/audit?nodeId=' + encodeURIComponent(id) + '&limit=' + AUDIT_LIMIT;
      return callFetch(auditPath).then(function (payload) {
        if (destroyed || seq !== state.audit.seq) return;
        var entries = payload && Array.isArray(payload.entries) ? payload.entries : [];
        state.audit = {
          nodeId: id,
          loading: false,
          entries: entries,
          hasMore: Boolean(payload && payload.hasMore),
          warnings: payload && Array.isArray(payload.warnings) ? payload.warnings.map(str) : [],
          error: null,
          seq: seq
        };
        renderAuditSurfaces(id);
      }, function (error) {
        if (destroyed || seq !== state.audit.seq) return;
        state.audit = { nodeId: id, loading: false, entries: [], hasMore: false, warnings: [], error: error, seq: seq };
        renderAuditSurfaces(id);
        // The audit panel reports the failure inline; a missing journal must not
        // masquerade as a graph load failure in the host's error channel.
      });
    }

    function ensureAudit(nodeId) {
      var id = str(nodeId);
      if (!id || !fetchJson || !state.raw) return;
      var audit = state.audit;
      // Already loaded for this node (including a legitimately empty journal):
      // a re-render must not refetch on every inspector rebuild.
      if (audit.nodeId === id && (audit.loading || audit.error || audit.entries.length || audit.hasMore)) return;
      if (audit.nodeId === id && !audit.loading) return;
      void fetchAudit(id, false);
    }

    function refreshAudit(nodeId) {
      var id = str(nodeId).trim();
      if (!id) {
        if (state.dialog && state.dialog.auditNodeId) id = state.dialog.auditNodeId;
        else if (state.audit.nodeId) id = state.audit.nodeId;
        else if (state.selection && state.selection.type === 'node') id = state.selection.id;
      }
      if (!id) return Promise.resolve();
      return fetchAudit(id, true);
    }

    function openAudit(nodeId) {
      var id = str(nodeId).trim();
      if (!id && state.selection && state.selection.type === 'node') id = state.selection.id;
      if (!id) return;
      var node = state.rawNodeById[id] || null;
      if (!node) { toast(t('nodeUnavailable')); return; }
      if (!compact) {
        if (state.byId[id]) {
          // selectNode() renders the inspector, whose audit section calls
          // ensureAudit() and fetches when this node has no journal page yet.
          selectNode(id);
        } else {
          toast(t('nodeDeletedHidden'));
        }
        return;
      }
      var body = el('div', 'pt-gv__audit-dialog');
      renderAudit(body, id);
      openDialog({
        kind: 'audit',
        title: t('auditTitle') + ' · ' + nodeTitle(node),
        body: body,
        auditNodeId: id,
        actions: [actionButton(t('close'), function () { closeDialog(); })]
      });
      void fetchAudit(id, true);
    }

    /* ---------------------------------------------- PT-12 instance state API */

    function setCurrent(nodeId) {
      var id = str(nodeId).trim();
      state.currentId = id;
      applyCurrentClass();
    }

    function setShowDeleted(value) {
      var next = Boolean(value);
      var changed = next !== state.showDeleted;
      state.showDeleted = next;
      showDeletedBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
      showDeletedBtn.classList.toggle('is-active', next);
      if (!changed) return;
      if (!state.raw) {
        renderStateLayer();
        updateToolbarState();
        return;
      }
      var keepSelection = state.selection ? str(state.selection.id) : '';
      var keepType = state.selection ? str(state.selection.type) : '';
      rebuildVisible();
      renderRootFilter();
      renderGraph();
      if (keepSelection) {
        var stillVisible = keepType === 'node'
          ? Boolean(state.byId[keepSelection])
          : Boolean(state.edgeById[keepSelection] || state.edgeExtras[keepSelection]);
        if (!stillVisible) closeInspector();
        else {
          applySelectionClasses();
          renderInspector();
        }
      } else {
        renderInspector();
      }
      applyCurrentClass();
      renderStateLayer();
      updateToolbarState();
      if (state.autoFit) fitView();
      savePrefsSoon();
    }

    function getShowDeleted() {
      return state.showDeleted;
    }

    function setNoteMeta(map) {
      state.noteMeta = isObject(map) ? map : {};
      applyAllNodeIndicators();
    }

    function setLiveStatus(status) {
      var previousId = state.liveStatus ? str(state.liveStatus.nodeId) : '';
      if (!status || !isObject(status) || !str(status.nodeId)) {
        state.liveStatus = null;
        if (previousId) applyNodeIndicators(previousId);
        return;
      }
      var label = str(status.label);
      if (label.length > MAX_LIVE_LABEL) label = label.slice(0, MAX_LIVE_LABEL) + '…';
      var kind = str(status.kind);
      if (['thinking', 'running', 'waiting', 'done'].indexOf(kind) === -1) kind = 'running';
      state.liveStatus = { nodeId: str(status.nodeId), label: label, kind: kind };
      if (previousId && previousId !== state.liveStatus.nodeId) applyNodeIndicators(previousId);
      if (state.nodeEls[state.liveStatus.nodeId]) applyNodeIndicators(state.liveStatus.nodeId);
    }

    function expand() {
      if (onExpand) {
        try { onExpand(); } catch (error) { reportError(error); }
        return;
      }
      toggleOverlay();
    }

    /* -------------------------------------------------- PT-12 storage prefs */

    function readPrefs() {
      if (!storageKey || !storage) return null;
      try {
        var raw = storage.getItem(storageKey);
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        return isObject(parsed) ? parsed : null;
      } catch (error) {
        return null;
      }
    }

    function savePrefsSoon() {
      if (!storageKey || !storage || destroyed || prefSaveTimer) return;
      // Never persist the pre-load default view: the first save must wait until
      // the stored preference has been read and applied.
      if (!state.prefsApplied) return;
      prefSaveTimer = global.setTimeout(function () {
        prefSaveTimer = 0;
        if (destroyed || !storage) return;
        try {
          storage.setItem(storageKey, JSON.stringify({ k: state.k, tx: state.tx, ty: state.ty, autoFit: state.autoFit }));
        } catch (error) {
          /* quota or storage denied: preferences are best-effort */
        }
      }, PREF_SAVE_DELAY);
    }

    function applyStoredPrefs() {
      if (state.prefsApplied) return;
      state.prefsApplied = true;
      var prefs = readPrefs();
      if (!prefs) return;
      var k = Number(prefs.k);
      if (!isFinite(k) || k <= 0) return;
      state.k = clamp(k, MIN_SCALE, MAX_SCALE);
      state.tx = isFinite(Number(prefs.tx)) ? Number(prefs.tx) : state.tx;
      state.ty = isFinite(Number(prefs.ty)) ? Number(prefs.ty) : state.ty;
      state.autoFit = false;
      applyTransform();
    }

    /* -------------------------------------------------------------- state UI */

    function stateCard(glyph, title, text, actions) {
      var card = el('div', 'pt-gv__state-card');
      card.appendChild(el('div', 'pt-gv__state-glyph', glyph));
      card.appendChild(el('div', 'pt-gv__state-title', title));
      if (text) card.appendChild(el('div', 'pt-gv__state-text', text));
      if (actions && actions.length) {
        var row = el('div', 'pt-gv__state-actions');
        actions.forEach(function (action) { row.appendChild(action); });
        card.appendChild(row);
      }
      return card;
    }

    function renderStateLayer() {
      clearNode(stateLayer);
      if (!docId) {
        stateLayer.hidden = false;
        stateLayer.appendChild(stateCard('◇', t('needDoc'), ''));
        return;
      }
      if (!fetchJson) {
        stateLayer.hidden = false;
        stateLayer.appendChild(stateCard('⚠', t('loadFailed'), t('fetchUnavailable'), null));
        return;
      }
      if (state.error && !state.raw) {
        stateLayer.hidden = false;
        var retry = actionButton(t('retry'), function () { void refresh(); }, 'primary');
        stateLayer.appendChild(stateCard('⚠', t('loadFailed'), errorMessage(state.error) + ' — ' + t('loadFailedHint'), [retry]));
        return;
      }
      if (state.loading && !state.raw) {
        stateLayer.hidden = false;
        var loadingCard = stateCard('◌', t('loading'), '');
        loadingCard.classList.add('is-loading');
        stateLayer.appendChild(loadingCard);
        return;
      }
      if (state.raw && !state.nodes.length) {
        stateLayer.hidden = false;
        var refreshAction = actionButton(t('refresh'), function () { void refresh(); }, 'primary');
        var openAction = onOpenNote ? actionButton(t('openNote'), function () {
          try { onOpenNote(''); } catch (error) { reportError(error); }
        }) : null;
        var actions = [refreshAction];
        if (openAction) actions.push(openAction);
        if (state.rawNodes.length && !state.showDeleted) {
          // PT-12: every node is tombstoned — offer the show-deleted switch.
          var showAction = actionButton(t('showDeleted'), function () { setShowDeleted(true); }, 'primary');
          stateLayer.appendChild(stateCard('◇', t('emptyTitle'), t('allDeletedHint'), [showAction].concat(actions)));
          return;
        }
        stateLayer.appendChild(stateCard('◇', t('emptyTitle'), t('emptyText'), actions));
        return;
      }
      stateLayer.hidden = true;
    }

    /* ---------------------------------------------------------------- load */

    function applyModel(model) {
      state.model = model;
      state.rawNodes = model.rawNodes;
      state.rawNodeById = model.rawNodeById;
      state.rawEdges = model.rawEdges;
      state.rawEdgeById = model.rawEdgeById;
      state.edgeExtras = {};
      state.snapshots = model.snapshots;
      state.counts = model.counts;
      state.warnings = model.warnings;
      state.hiddenEdges = model.hiddenEdges;
      state.raw = true;
      state.detail = null;
      state.renaming = false;
      rebuildVisible();
      renderRootFilter();
      renderGraph();
      // PT-20.1: a refresh can remove the selected node (e.g. the node was just
      // deleted and "show deleted" is off). Close the stale inspector BEFORE it
      // is rendered: renderNodeInspector() would close the selection itself, and
      // the following ensureNodeDetail(state.selection.id) then threw
      // "Cannot read properties of null (reading 'id')" (shown to the user as
      // the "图加载失败" toast after every delete of a selected node).
      if (state.selection && state.selection.type === 'node' && !state.byId[state.selection.id]) closeInspector();
      if (state.selection && state.selection.type === 'edge' && !state.edgeById[state.selection.id] && !state.edgeExtras[state.selection.id]) closeInspector();
      renderInspector();
      if (state.pendingFocus) {
        var pending = state.pendingFocus;
        state.pendingFocus = '';
        focusNode(pending);
      }
      if (!state.prefsApplied) applyStoredPrefs();
      if (state.autoFit) fitView();
      updateStats();
      updateLayoutMode();
    }

    function loadData() {
      if (destroyed) return Promise.resolve(false);
      if (!docId) {
        state.raw = false;
        state.loading = false;
        renderStateLayer();
        updateToolbarState();
        return Promise.resolve(false);
      }
      if (!fetchJson) {
        state.raw = false;
        state.loading = false;
        renderStateLayer();
        updateToolbarState();
        reportError(new Error(t('fetchUnavailable')));
        return Promise.resolve(false);
      }
      state.loading = true;
      updateBusy();
      renderStateLayer();
      var seq = ++state.loadSeq;
      return callFetch(basePath + '/export').then(function (payload) {
        if (destroyed || seq !== state.loadSeq) return false;
        if (payload && payload.ok === false) throw new Error(str(payload.error) || t('loadFailed'));
        var model = normalizeExport(payload);
        applyModel(model);
        state.error = null;
        state.loading = false;
        updateBusy();
        renderStateLayer();
        return true;
      }).catch(function (error) {
        if (destroyed || seq !== state.loadSeq) return false;
        state.loading = false;
        state.error = error;
        updateBusy();
        renderStateLayer();
        reportError(error);
        toast(t('loadFailed') + '：' + errorMessage(error));
        return false;
      });
    }

    function requestLoad() {
      loadChain = loadChain.then(function () { return loadData(); }, function () { return loadData(); });
      return loadChain;
    }

    function refresh() {
      return requestLoad().then(function () { return undefined; });
    }

    function focusNode(nodeId) {
      var id = str(nodeId).trim();
      if (!id || destroyed) return;
      if (!state.raw) {
        state.pendingFocus = id;
        return;
      }
      if (!state.byId[id]) {
        var raw = state.rawNodeById[id] || null;
        toast(raw && raw.deleted ? t('nodeDeletedHidden') : t('nodeUnavailable'));
        return;
      }
      if (state.rootFilter && state.byId[id].groupRoot !== state.rootFilter) {
        state.rootFilter = '';
        rootSelect.value = '';
        applyFilterVisibility();
      }
      selectNode(id);
      centerOnNode(id);
    }

    /* -------------------------------------------------------------- destroy */

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (state.dialog) {
        state.dialog = null;
        dialogBackdrop.hidden = true;
      }
      if (state.expanded) closeOverlay(false);
      state.destroyed = true;
      state.nodeEls = {};
      state.tagEls = {};
      state.edgeEls = {};
      state.edgeHitEls = {};
      state.audit = { nodeId: '', loading: false, entries: [], hasMore: false, warnings: [], error: null, seq: state.audit.seq + 1 };
      if (resizeObserver) {
        try { resizeObserver.disconnect(); } catch (error) { /* gone */ }
        resizeObserver = null;
      }
      if (resizeRaf) { cancelFrame(resizeRaf); resizeRaf = 0; }
      if (searchTimer) { global.clearTimeout(searchTimer); searchTimer = 0; }
      if (toastTimer) { global.clearTimeout(toastTimer); toastTimer = 0; }
      if (prefSaveTimer) { global.clearTimeout(prefSaveTimer); prefSaveTimer = 0; }
      doc.removeEventListener('keydown', onDocumentKeydown, true);
      doc.removeEventListener('pointerdown', onDocumentPointerDown, true);
      global.removeEventListener('resize', onWindowResize);
      [menu, overlay, toastBox, dialogBackdrop].forEach(function (node) {
        if (node && node.parentNode) node.parentNode.removeChild(node);
      });
      if (root.parentNode) root.parentNode.removeChild(root);
      if (container && container.__ptGraphView === instance) container.__ptGraphView = null;
    }

    /* ---------------------------------------------------------------- wire */

    fitBtn.addEventListener('click', fitView);
    resetBtn.addEventListener('click', resetView);
    expandBtn.addEventListener('click', function () { expand(); });
    showDeletedBtn.addEventListener('click', function () { setShowDeleted(!state.showDeleted); });
    legendBtn.addEventListener('click', function () { toggleLegend(); });
    legendClose.addEventListener('click', function () { toggleLegend(false); });
    refreshBtn.addEventListener('click', function () { void refresh(); });
    zoomOutBtn.addEventListener('click', function () { zoomByStep(1 / 1.2); });
    zoomInBtn.addEventListener('click', function () { zoomByStep(1.2); });
    overlayClose.addEventListener('click', function () { closeOverlay(true); });
    dialogCloseBtn.addEventListener('click', function () {
      if (state.dialog && state.dialog.submitting) return;
      closeDialog();
    });
    dialogBackdrop.addEventListener('pointerdown', function (event) {
      if (event.target !== dialogBackdrop) return;
      if (state.dialog && state.dialog.submitting) return;
      closeDialog();
    });
    overlay.addEventListener('pointerdown', function (event) {
      if (event.target === overlay) closeOverlay(true);
    });
    searchInput.addEventListener('input', onSearchInput);
    searchInput.addEventListener('keydown', onSearchKey);
    rootSelect.addEventListener('change', onRootFilterChange);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('keydown', onCanvasKeydown);
    world.addEventListener('pointerover', onWorldPointerOver);
    world.addEventListener('pointerleave', clearHover);
    world.addEventListener('click', onWorldClick);
    world.addEventListener('dblclick', onWorldDblClick);
    world.addEventListener('keydown', onWorldKeydown);
    world.addEventListener('focusin', onWorldFocusIn);
    world.addEventListener('focusout', onWorldFocusOut);
    world.addEventListener('contextmenu', onWorldContextMenu);
    doc.addEventListener('keydown', onDocumentKeydown, true);
    doc.addEventListener('pointerdown', onDocumentPointerDown, true);
    global.addEventListener('resize', onWindowResize);

    var resizeObserver = null;
    if (typeof global.ResizeObserver === 'function') {
      resizeObserver = new global.ResizeObserver(onCanvasResize);
      try {
        resizeObserver.observe(canvas);
        resizeObserver.observe(root);
      } catch (error) {
        resizeObserver = null;
      }
    }

    instance = {
      refresh: refresh,
      focusNode: focusNode,
      destroy: destroy,
      element: root,
      // PT-12 additions (backward compatible: pre-PT-12 callers keep working).
      mode: mode,
      setCurrent: setCurrent,
      setShowDeleted: setShowDeleted,
      getShowDeleted: getShowDeleted,
      setNoteMeta: setNoteMeta,
      setLiveStatus: setLiveStatus,
      deleteNode: deleteNode,
      restoreNode: restoreNode,
      // PT-20: explicit permanent removal of a tombstone (second confirmation).
      purgeNode: purgeNode,
      renameNode: renameNode,
      reparentNode: reparentNode,
      removeEdge: removeEdge,
      openAudit: openAudit,
      refreshAudit: refreshAudit,
      expand: expand
    };

    updateLayoutMode();
    applyTransform();
    renderStateLayer();
    updateToolbarState();
    global.setTimeout(function () {
      if (!destroyed) void refresh();
    }, 0);
    // PT-20: read the host process-local delete preference once (memory only;
    // a failed read keeps the confirmation dialog, the safe default).
    void loadDeletePrefs();

    return instance;
  }

  global.PTGraphView = { mount: mount };
})(typeof window !== 'undefined' ? window : this);
