/**
 * PT-15 §4.2 unit tests for lib/note-naming.js: deterministic fallbacks,
 * tolerant model-output parsing, bounded request builders and the
 * "never overwrite a manual title" predicate.
 *
 *   node tools/test_note_naming.mjs
 */
import assert from 'node:assert/strict';
import {
  EDGE_LABEL_MAX,
  NODE_TITLE_MAX,
  buildEdgeLabelRequest,
  buildTitleRequest,
  fallbackEdgeLabel,
  fallbackNodeTitle,
  parseEdgeLabel,
  parseTitle,
  shouldAutoRename,
} from '../lib/note-naming.js';

const points = (value) => Array.from(String(value));
const cjk = (count, char = '关') => char.repeat(count);

/* ------------------------------ constants ------------------------------- */
assert.equal(NODE_TITLE_MAX, 40, 'NODE_TITLE_MAX is 40 code points');
assert.equal(EDGE_LABEL_MAX, 120, 'EDGE_LABEL_MAX is 120 code points');

/* --------------------------- fallbackNodeTitle --------------------------- */
assert.equal(fallbackNodeTitle('分析 RLHF 的奖励模型偏差'), '分析 RLHF 的奖励模型偏差', 'a short task passes through');
assert.equal(fallbackNodeTitle('  多行任务\n第二行内容  '), '多行任务', 'only the first line is used');
assert.equal(fallbackNodeTitle('## 分析 \u3000 该方法'), '分析 该方法', 'markdown heading markers are removed');
assert.equal(fallbackNodeTitle('- 「引用方法的局限」'), '引用方法的局限', 'bullets/quotes are removed');
assert.equal(fallbackNodeTitle('总结一下：研究结论。'), '总结一下：研究结论', 'only trailing punctuation is dropped');
assert.equal(fallbackNodeTitle('**加粗任务**'), '加粗任务', 'inline emphasis is removed');
assert.equal(fallbackNodeTitle(''), '', 'an empty task returns an empty fallback');
assert.equal(fallbackNodeTitle(null), '', 'a null task returns an empty fallback');

const longTask = cjk(100);
const fallbackLong = fallbackNodeTitle(longTask);
assert.equal(points(fallbackLong).length, 28, 'fallback titles are clipped to 28 code points (ellipsis included)');
assert.ok(fallbackLong.endsWith('…'));
const customMax = fallbackNodeTitle(longTask, { max: 10 });
assert.equal(points(customMax).length, 10);
assert.ok(customMax.endsWith('…'));
// `max` can shrink but never exceed the store bound.
assert.equal(points(fallbackNodeTitle(longTask, { max: 999 })).length, 40, 'max is clamped to NODE_TITLE_MAX');
// Emoji count as one code point each (not two UTF-16 units).
const emojiTask = '📚'.repeat(50);
assert.equal(points(fallbackNodeTitle(emojiTask)).length, 28, 'emoji titles are clipped by code point');
const mixedTask = cjk(20) + ' ' + 'x'.repeat(300);
assert.equal(fallbackNodeTitle(mixedTask), cjk(20) + ' ' + 'x'.repeat(6) + '…', 'long tails are clipped cleanly');

/* --------------------------- fallbackEdgeLabel --------------------------- */
assert.equal(fallbackEdgeLabel('父节点', '子节点'), '父节点 → 子节点', 'parent→child fallback label');
assert.equal(fallbackEdgeLabel('  父节点  ', '子节点。'), '父节点 → 子节点', 'titles are cleaned before joining');
assert.equal(fallbackEdgeLabel('', '子节点'), null, 'a missing parent title returns null');
assert.equal(fallbackEdgeLabel('父节点', ''), null, 'a missing child title returns null');
assert.equal(fallbackEdgeLabel(null, null), null, 'null titles return null');
const fallbackEdgeLong = fallbackEdgeLabel(cjk(40), cjk(40));
assert.equal(points(fallbackEdgeLong).length, 30, 'fallback labels are clipped to 30 code points');
assert.ok(fallbackEdgeLong.endsWith('…'));
assert.equal(points(fallbackEdgeLabel(cjk(200), cjk(200), { max: 999 })).length, EDGE_LABEL_MAX, 'max is clamped to EDGE_LABEL_MAX');

/* ---------------------------- buildTitleRequest -------------------------- */
const titleRequest = buildTitleRequest({
  task: '分析第 3 节的方法局限',
  answer: '作者承认样本量偏小。',
  parentTitle: '根随笔',
  previousTitle: '笔记节点',
});
assert.equal(typeof titleRequest.system, 'string');
assert.ok(titleRequest.system.length > 0);
assert.ok(titleRequest.system.includes('标题'), 'the system prompt asks for a title');
assert.ok(titleRequest.system.includes('28'), 'the system prompt states the CJK title budget');
assert.ok(titleRequest.user.includes('分析第 3 节的方法局限'), 'the user prompt carries the task');
assert.ok(titleRequest.user.includes('作者承认样本量偏小'), 'the user prompt carries the answer summary');
assert.ok(titleRequest.user.includes('根随笔'), 'the user prompt carries the parent title');
assert.ok(titleRequest.user.includes('笔记节点'), 'the user prompt carries the previous title');
assert.ok(titleRequest.user.includes('只输出一行标题'), 'the user prompt states the output format');
assert.ok(titleRequest.user.length < 5000, 'the title request stays bounded');
const wideTitleRequest = buildTitleRequest({ task: cjk(5000), answer: cjk(5000), parentTitle: cjk(300) });
assert.ok(wideTitleRequest.user.length < 5000, 'oversized task/answer fields are clipped');
assert.doesNotThrow(() => buildTitleRequest(), 'buildTitleRequest tolerates missing fields');
assert.equal(typeof buildTitleRequest().user, 'string');

/* ------------------------------- parseTitle ------------------------------ */
assert.deepEqual(parseTitle('{"title":"分析方法的局限"}'), { title: '分析方法的局限' }, 'plain JSON title');
assert.deepEqual(parseTitle('```json\n{"title": "带围栏标题"}\n```'), { title: '带围栏标题' }, 'fenced JSON title');
assert.deepEqual(parseTitle('{"title": "标题：方法对比"}'), { title: '方法对比' }, 'a field prefix inside JSON is stripped');
assert.deepEqual(parseTitle('{"title": null}'), { title: null }, 'JSON null title parses to null');
assert.deepEqual(parseTitle('{"other": 1}'), { title: null }, 'JSON without a title parses to null');
assert.deepEqual(parseTitle('{"title":"重复的 \\"引号\\" 标题"}'), { title: '重复的 "引号" 标题' }, 'escaped quotes inside JSON');
assert.deepEqual(parseTitle('"直接引号标题"'), { title: '直接引号标题' }, 'a quoted line is accepted');
assert.deepEqual(parseTitle('标题：分析方法的局限。'), { title: '分析方法的局限' }, 'a 标题: prefix is stripped');
assert.deepEqual(parseTitle('Title: Method limitations'), { title: 'Method limitations' }, 'an English Title: prefix is stripped');
assert.deepEqual(parseTitle('# 方法对比'), { title: '方法对比' }, 'markdown headings are stripped');
assert.deepEqual(parseTitle('好的，标题如下：\n一句话总结：方法对比\n多余解释'), { title: '方法对比' }, 'preamble lines are skipped');
assert.deepEqual(parseTitle('\n\n  第一行有效标题  \n第二行'), { title: '第一行有效标题' }, 'blank leading lines are skipped');
assert.deepEqual(parseTitle(''), { title: null });
assert.deepEqual(parseTitle(null), { title: null });
assert.deepEqual(parseTitle('   '), { title: null });
const titleClipInput = JSON.stringify({ title: cjk(100) });
const parsedTitleClip = parseTitle(titleClipInput);
assert.equal(points(parsedTitleClip.title).length, NODE_TITLE_MAX, 'parsed titles are clipped to NODE_TITLE_MAX');
assert.ok(parsedTitleClip.title.endsWith('…'));

/* ------------------------- buildEdgeLabelRequest ------------------------- */
const edgeRequest = buildEdgeLabelRequest({
  parentTitle: '根随笔',
  parentObjective: '研究奖励模型偏差',
  childTitle: '第 3 节笔记',
  childTask: '分析样本量问题',
  childAnswer: '样本量偏小是主要局限。',
});
assert.equal(typeof edgeRequest.system, 'string');
assert.ok(edgeRequest.system.includes('关系'), 'the system prompt asks for a relation label');
assert.ok(edgeRequest.user.includes('根随笔'), 'the user prompt carries the parent title');
assert.ok(edgeRequest.user.includes('研究奖励模型偏差'), 'the user prompt carries the parent objective');
assert.ok(edgeRequest.user.includes('第 3 节笔记'), 'the user prompt carries the child title');
assert.ok(edgeRequest.user.includes('分析样本量问题'), 'the user prompt carries the child task');
assert.ok(edgeRequest.user.includes('样本量偏小是主要局限'), 'the user prompt carries the child answer');
assert.ok(edgeRequest.user.includes('只输出一行标签'));
assert.doesNotThrow(() => buildEdgeLabelRequest(), 'buildEdgeLabelRequest tolerates missing fields');
assert.ok(buildEdgeLabelRequest({ parentTitle: cjk(5000) }).user.length < 5000, 'edge request fields are clipped');

/* ------------------------------ parseEdgeLabel --------------------------- */
assert.deepEqual(parseEdgeLabel('{"label":"讨论方法的局限"}'), { label: '讨论方法的局限' }, 'plain JSON label');
assert.deepEqual(parseEdgeLabel('```json\n{"label": "引用证据"}\n```'), { label: '引用证据' }, 'fenced JSON label');
assert.deepEqual(parseEdgeLabel('{"relation":"回答样本量问题"}'), { label: '回答样本量问题' }, 'JSON relation field');
assert.deepEqual(parseEdgeLabel('{"label": null}'), { label: null }, 'JSON null label');
assert.deepEqual(parseEdgeLabel('关系：讨论方法的局限。'), { label: '讨论方法的局限' }, 'a 关系: prefix is stripped');
assert.deepEqual(parseEdgeLabel('Relation: Methods limitation'), { label: 'Methods limitation' }, 'an English prefix is stripped');
assert.deepEqual(parseEdgeLabel('“引用证据”'), { label: '引用证据' }, 'a quoted label is accepted');
assert.deepEqual(parseEdgeLabel('第一行标签\n多余解释'), { label: '第一行标签' }, 'only the first meaningful line is used');
assert.deepEqual(parseEdgeLabel('无'), { label: null }, '无 parses to no label');
assert.deepEqual(parseEdgeLabel('None'), { label: null }, 'None parses to no label');
assert.deepEqual(parseEdgeLabel('null'), { label: null }, 'null parses to no label');
assert.deepEqual(parseEdgeLabel(''), { label: null });
assert.deepEqual(parseEdgeLabel(null), { label: null });
const parsedEdgeClip = parseEdgeLabel(JSON.stringify({ label: cjk(200) }));
assert.equal(points(parsedEdgeClip.label).length, EDGE_LABEL_MAX, 'parsed labels are clipped to EDGE_LABEL_MAX');
assert.ok(parsedEdgeClip.label.endsWith('…'));

/* ---------------------------- shouldAutoRename --------------------------- */
assert.equal(shouldAutoRename({ title: 'x', titleSource: 'seed' }), true, 'seed titles may be renamed');
assert.equal(shouldAutoRename({ title: 'x', titleSource: 'message' }), true, 'message titles may be renamed');
assert.equal(shouldAutoRename({ title: 'x', titleSource: 'default' }), true, 'default titles may be renamed');
assert.equal(shouldAutoRename({ title: 'x', titleSource: 'summary' }), true, 'a previous summary may be replaced');
assert.equal(shouldAutoRename({ title: 'x', titleSource: 'manual' }), false, 'manual titles are protected');
assert.equal(shouldAutoRename({ title: 'x', titleSource: '  manual  ' }), false, 'the title source is trimmed');
assert.equal(shouldAutoRename({ title: 'x' }), false, 'legacy notes without a titleSource are protected');
assert.equal(shouldAutoRename({ title: 'x', titleSource: '' }), false, 'an empty titleSource is protected');
assert.equal(shouldAutoRename({ title: 'x', titleSource: 'seed', deleted: true }), false, 'tombstones are never renamed');
assert.equal(shouldAutoRename(null), false);
assert.equal(shouldAutoRename(undefined), false);
assert.equal(shouldAutoRename('note'), false);

console.log('test_note_naming: PASS (constants, fallback title/label, title/edge-label requests, tolerant parsers, shouldAutoRename)');
