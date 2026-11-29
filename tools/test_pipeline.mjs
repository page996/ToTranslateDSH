/**
 * End-to-end host pipeline test with mocked LLM/web services and real local
 * Python stubs. Exercises job creation, glossary verification, translation,
 * rendering, HTTP job APIs, file serving, and the agent tool result.
 *
 *   node tools/test_pipeline.mjs
 */
import { Readable } from 'node:stream';
import { spawn as spawnProcess } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const workspace = path.resolve(pluginDir, '..', 'tools-test-workspace');
await fsp.mkdir(workspace, { recursive: true });
await fsp.copyFile(path.resolve(pluginDir, '..', 'arxiv_attention.pdf'), path.join(workspace, 'pipeline-paper.pdf'));

// Revise-round fixtures: real untranslated samples from the first full run +
// the shared must-translate predicate / translate concurrency.
const { isProseTranslatableBlock, TRANSLATE_CONCURRENCY, translateBatch } = await import(
  pathToFileURL(path.join(pluginDir, 'lib', 'llm.js')).href
);
const { evaluateUntranslatedCoverage } = await import(
  pathToFileURL(path.join(pluginDir, 'lib', 'pipeline.js')).href
);
const {
  reviseUntranslatedSamples, reviseProseSamples,
  reviseGateArtifactSamples, reviseTranslatedProseSamples, reviseShortHeadingSamples,
  reviseHeadingProseSamples, reviseHeadingArtifactSamples,
} = await import(
  pathToFileURL(path.join(here, 'fixtures', 'revise-untranslated-samples.mjs')).href
);

function makeCollected() {
  return { chunks: [], readFrom() { return { text: Buffer.concat(this.chunks).toString('utf8'), nextOffset: 0, lossy: false }; } };
}

/**
 * Resolve a command the way the Host's subprocess service does: an absolute
 * path must be an existing file, a bare name is looked up on PATH (with PATHEXT
 * on Windows). Returning every candidate unconditionally made this test spawn
 * `python`, which does not exist on macOS, and the missing executable crashed
 * the process instead of letting discovery fall through to `python3`.
 */
async function resolveExecutableLikeHost(value) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('empty executable');
  if (path.isAbsolute(text)) {
    const stat = await fsp.stat(text);
    if (!stat.isFile()) throw new Error(`${text} is not a file`);
    return text;
  }
  const exts = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${text}${ext}`);
      try {
        const stat = await fsp.stat(candidate);
        if (!stat.isFile()) continue;
        await fsp.access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        /* try the next candidate */
      }
    }
  }
  throw new Error(`${text} is not on PATH`);
}

// T5 contract §3: the mocked glossary lists 12 key terms; the host must keep all
// of them when maxTerms=0 (model decides) and issue exactly ONE web search per
// term (not the old multi-round verification).
const MOCK_GLOSSARY_TERMS = [
  ['attention mechanism', '注意力机制', '深度学习', '一种让模型按相关性加权聚合序列信息的机制。'],
  ['sequence transduction', '序列转换', '自然语言处理', '把一个输入序列映射为另一个输出序列的任务。'],
  ['self-attention', '自注意力', '深度学习', '同一个序列内部元素之间互相计算注意力的机制。'],
  ['multi-head attention', '多头注意力', '深度学习', '并行执行多组注意力并拼接结果的机制。'],
  ['positional encoding', '位置编码', '深度学习', '向词向量注入序列位置信息的编码方式。'],
  ['encoder-decoder', '编码器-解码器', '深度学习', '先编码输入再逐 token 解码输出的结构。'],
  ['residual connection', '残差连接', '深度学习', '把子层输入直接加到输出上以缓解梯度消失。'],
  ['layer normalization', '层归一化', '深度学习', '按特征维度归一化激活值的稳定训练手段。'],
  ['beam search', '束搜索', '自然语言处理', '保留若干最优候选的解码搜索策略。'],
  ['BLEU score', 'BLEU 分数', '自然语言处理', '衡量机器翻译输出与参考译文重合度的指标。'],
  ['training perplexity', '训练困惑度', '深度学习', '衡量语言模型预测不确定性的指标。'],
  ['label smoothing', '标签平滑', '深度学习', '把硬标签软化为分布以提升泛化的正则化方法。'],
];
const webSearchQueries = [];

const ctx = {
  effect(callback) {
    callback();
    return () => {};
  },
  get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: workspace };
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-model' }) };
    return undefined;
  },
  webServer: {
    register(route) { ctx._route = route; return () => {}; },
    tapIndex(callback) { ctx._tap = callback; return () => {}; },
  },
  tools: {
    register(definition) { ctx._tool = definition; return () => {}; },
  },
  web: {
    async search(request) {
      const query = String(request.query);
      webSearchQueries.push(query);
      // One merged query per term: the first quoted string is the source term,
      // the second is the target-language translation used by the mock snippet.
      const quoted = [...query.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
      const term = quoted[0] || query;
      const translation = quoted[1] || '';
      return {
        content: '',
        sources: [
          {
            url: 'https://example.org/term/' + encodeURIComponent(term),
            // P5 revise fixture: search engines may echo raw LaTeX in titles.
            title: term === 'attention mechanism'
              ? '\\begin{document} $$ \\frac{1}{2} $$ 注意力机制 术语'
              : '术语在线: ' + term,
            snippet: `${term} 的学科译名是 ${translation || '注意力机制'}，属于深度学习术语。`,
          },
        ],
        truncated: false,
      };
    },
  },
  llm: {
    async *stream(options) {
      const system = String(options.system || '');
      const user = String(options.messages?.[0]?.content?.[0]?.text ?? '');
      let text;
      if (system.includes('scientific-terminology editor')) {
        // Deep-read discovery: the model decides the count (12 > old maxTerms 8).
        text = JSON.stringify({
          terms: MOCK_GLOSSARY_TERMS.map(([term, translation, domain, definition], index) => ({
            term,
            translation,
            domain,
            definition,
            usage: `论文第 ${index + 1} 节的核心概念，常用于深度学习研究。`,
            searchQuery: `${term} 定义`,
          })),
        });
      } else if (system.includes('finalizing a scientific glossary')) {
        // Refinement sees the collected web evidence and keeps every term.
        const evidence = JSON.parse(user);
        text = JSON.stringify(evidence.map((item) => ({
          term: item.term,
          translation: item.candidate,
          domain: item.domain,
          definition: item.definition,
          usage: item.usage,
        })));
      } else if (system.includes('Translate the text inside a scientific table')) {
        const rows = JSON.parse(user);
        text = JSON.stringify(rows.map((row) => row.map((cell) => `译:${cell}`)));
      } else if (system.includes('precise academic translator')) {
        const blocks = [...user.matchAll(/\[BLOCK\s+([A-Za-z0-9_-]+)\]([\s\S]*?)\[\/BLOCK\s+\1\]/g)];
        text = blocks.map((match) => {
          const body = match[2].replace(/^\s*\(section [^)]*\)\s*/, '');
          // Keep every [[MATH_n]] placeholder exactly in place (the host
          // validates that no placeholder is lost and restores the TeX); do NOT
          // duplicate them at the end, otherwise the integrity check would see
          // inflated span counts.
          const translated = `【译】${body.trim()}`.trim();
          return `[BLOCK ${match[1]}]\n${translated}\n[/BLOCK ${match[1]}]`;
        }).join('\n\n');
        if (!text) text = '【译】空';
      } else {
        text = 'fallback';
      }
      yield { type: 'text-delta', index: 0, text };
      // Token-usage chunk: the job usage meter must aggregate this per stage.
      yield { type: 'usage', index: 0, usage: { inputTokens: 100, outputTokens: 40, cachedTokens: 5 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  },
  subprocess: {
    resolveExecutable: resolveExecutableLikeHost,
    spawn(spec) {
      const stdout = makeCollected();
      const stderr = makeCollected();
      const child = spawnProcess(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      });
      child.stdout.on('data', (chunk) => stdout.chunks.push(chunk));
      child.stderr.on('data', (chunk) => stderr.chunks.push(chunk));
      // A missing executable must surface as a failed command, not an unhandled
      // 'error' event that kills the whole test process.
      const done = new Promise((resolve) => {
        child.on('close', (code) => resolve({ exitCode: code, signal: null }));
        child.on('error', (error) => resolve({ exitCode: 127, signal: null, error: String(error?.message ?? error) }));
      });
      if (spec.signal) spec.signal.addEventListener('abort', () => child.kill(), { once: true });
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        stdin: undefined,
        control: undefined,
        collected: { stdout, stderr },
        done,
        terminate() { child.kill(); },
        async waitForExit() { await done; return true; },
      };
    },
  },
  logger: { info() {}, error() {} },
};

const module = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href);
// T5: maxTerms is omitted deliberately — 0/auto means "the model decides".
module.apply(ctx, { workspaceDir: workspace, targetLang: 'zh-CN' });
await new Promise((resolve) => setTimeout(resolve, 60));

const html = ctx._tap('<html><head></head><body></body></html>');
const token = JSON.parse(html.match(/__DSH_PAPER_TRANSLATOR_TOKEN__=([^;]+);/)[1]);

/* ---------- P1 revise: shared "must translate" predicate (real fixture) ---------- */
{
  if (TRANSLATE_CONCURRENCY !== 5) throw new Error(`translate concurrency is ${TRANSLATE_CONCURRENCY}, expected 5`);
  const missed = reviseUntranslatedSamples.filter((sample) => isProseTranslatableBlock(sample.text, sample.kind));
  if (missed.length !== 0) {
    throw new Error(`${missed.length}/${reviseUntranslatedSamples.length} real untranslated samples are still treated as translatable: ${missed.map((sample) => sample.id).join(',')}`);
  }
  const droppedProse = reviseProseSamples.filter((sample) => !isProseTranslatableBlock(sample.text, sample.kind));
  if (droppedProse.length !== 0) {
    throw new Error(`normal prose samples were wrongly excluded: ${droppedProse.map((sample) => sample.id).join(',')}`);
  }
  // QA coverage recompute on the same real flag set: verbatim-like artefacts
  // leave the denominator, so the blocked 44/777 gate becomes a pass.
  const coverage = evaluateUntranslatedCoverage(
    { blocks: [...reviseUntranslatedSamples, ...reviseProseSamples].map((sample) => ({ ...sample })) },
    { meta: { untranslatedIds: reviseUntranslatedSamples.map((sample) => sample.id) } },
  );
  if (coverage.checked !== reviseProseSamples.length) {
    throw new Error(`coverage denominator is ${coverage.checked}, expected ${reviseProseSamples.length} (verbatim samples must be excluded)`);
  }
  if (coverage.untranslated !== 0 || coverage.longestRun !== 0 || coverage.failures.length !== 0) {
    throw new Error(`coverage recompute did not pass: ${JSON.stringify({ untranslated: coverage.untranslated, longestRun: coverage.longestRun, failures: coverage.failures })}`);
  }
  // The blocked path must still work for real consecutive untranslated prose.
  const runBlocks = reviseProseSamples.slice(0, 3).map((sample) => ({ ...sample }));
  const runCoverage = evaluateUntranslatedCoverage(
    { blocks: runBlocks },
    { meta: { untranslatedIds: [runBlocks[0].id, runBlocks[1].id] } },
  );
  if (!runCoverage.failures.some((failure) => failure.code === 'untranslated_run')) {
    throw new Error('consecutive untranslated prose must still block the gate');
  }
  console.log('P1 predicate: 44/44 real verbatim samples excluded, 5/5 prose kept, coverage recompute passes');
}

/* ---------- PT-09 B: real extraction artefacts vs real prose (root cause B) ---------- */
{
  const artifactFailures = reviseGateArtifactSamples.filter((sample) => isProseTranslatableBlock(sample.text, sample.kind));
  if (artifactFailures.length !== 0) {
    throw new Error(`PT-09 B: ${artifactFailures.length}/${reviseGateArtifactSamples.length} real extraction artefacts are still counted as untranslated prose: ` +
      artifactFailures.map((sample) => `${sample.category}:${sample.id}`).join(', '));
  }
  const proseFailures = reviseTranslatedProseSamples.filter((sample) => !isProseTranslatableBlock(sample.text, sample.kind));
  if (proseFailures.length !== 0) {
    throw new Error(`PT-09 B: ${proseFailures.length}/${reviseTranslatedProseSamples.length} successfully translated prose samples are wrongly excluded: ` +
      proseFailures.map((sample) => `${sample.id}:${JSON.stringify(sample.text.slice(0, 80))}`).join(', '));
  }
  const headingFailures = reviseShortHeadingSamples.filter((sample) => !isProseTranslatableBlock(sample.text, sample.kind));
  if (headingFailures.length !== 0) {
    throw new Error(`PT-09 B: short headings must stay translatable: ${headingFailures.map((sample) => sample.id).join(', ')}`);
  }
  // Coverage recompute: every real artefact leaves the denominator; every real
  // prose sample stays in it and none of them is flagged untranslated.
  const allSamples = [...reviseGateArtifactSamples, ...reviseTranslatedProseSamples, ...reviseShortHeadingSamples]
    .map((sample) => ({ id: sample.id, kind: sample.kind, text: sample.text }));
  const expectedDenominator = reviseTranslatedProseSamples.length + reviseShortHeadingSamples.length;
  const coverage = evaluateUntranslatedCoverage(
    { blocks: allSamples },
    { meta: { untranslatedIds: reviseGateArtifactSamples.map((sample) => sample.id) } },
  );
  if (coverage.checked !== expectedDenominator) {
    throw new Error(`PT-09 B: coverage denominator is ${coverage.checked}, expected ${expectedDenominator}`);
  }
  if (coverage.untranslated !== 0 || coverage.longestRun !== 0 || coverage.failures.length !== 0) {
    throw new Error(`PT-09 B: coverage recompute did not pass: ${JSON.stringify({ untranslated: coverage.untranslated, longestRun: coverage.longestRun, failures: coverage.failures })}`);
  }
  // Data integrity: a run of two real untranslated prose samples must still block.
  const runBlocks = reviseTranslatedProseSamples.slice(0, 3).map((sample) => ({ ...sample }));
  const runCoverage = evaluateUntranslatedCoverage(
    { blocks: runBlocks },
    { meta: { untranslatedIds: [runBlocks[0].id, runBlocks[1].id] } },
  );
  if (!runCoverage.failures.some((failure) => failure.code === 'untranslated_run')) {
    throw new Error('PT-09 B: consecutive untranslated prose must still block the gate');
  }
  console.log(`PT-09 B predicate: ${reviseGateArtifactSamples.length} real artefacts excluded, ` +
    `${reviseTranslatedProseSamples.length} translated prose + ${reviseShortHeadingSamples.length} short headings kept, coverage + run gate ok`);
}

/* ---------- PT-09 B1 revision: heading-kind over-exclusion fix (task-6) ---------- */
{
  // Real body headings that completed jobs translated successfully: ALL-CAPS
  // section headings, colon headings, comma-separated title-case headings,
  // single-word headings, model-name headings and version/section headings.
  // The old predicate swallowed them as table leaks / author lists, which made
  // the audit and the QA gate blind to genuinely untranslated headings.
  const dropped = reviseHeadingProseSamples.filter((sample) => !isProseTranslatableBlock(sample.text, sample.kind));
  if (dropped.length !== 0) {
    throw new Error(`PT-09 B1: ${dropped.length}/${reviseHeadingProseSamples.length} real headings are wrongly excluded: ` +
      dropped.map((sample) => `${sample.id}:${JSON.stringify(sample.text)}`).join(', '));
  }
  // Heading-kind table/label rows must stay artefacts (never treated as prose):
  // the task-6 negative example "NSP MNLI NER" plus abbreviation clusters,
  // axis labels and bare dataset names.
  const kept = reviseHeadingArtifactSamples.filter((sample) => isProseTranslatableBlock(sample.text, sample.kind));
  if (kept.length !== 0) {
    throw new Error(`PT-09 B1: ${kept.length}/${reviseHeadingArtifactSamples.length} heading-kind artefacts are wrongly counted as prose: ` +
      kept.map((sample) => `${sample.id}:${JSON.stringify(sample.text)}`).join(', '));
  }
  // Explicit positive/negative pairs for the heading exemption.
  const mustBeProse = [
    'RELATED WORKS', 'PROBLEM STATEMENT', 'EMPIRICAL EXPERIMENTS', 'CONCLUSION AND FUTURE WORK',
    'OUR METHOD', 'INTRODUCTION', 'RESULTS', 'Retriever: DPR', 'Generator: BART',
    'Language Modeling, Cloze, and Completion Tasks', 'Fairness, Bias, and Representation',
  ];
  for (const text of mustBeProse) {
    if (!isProseTranslatableBlock(text, 'heading')) throw new Error(`PT-09 B1: heading "${text}" must stay translatable`);
  }
  const mustBeArtifact = ['NSP MNLI NER', 'MASK SAME RND MNLI', 'NLI', 'Chinchilla 5-shot'];
  for (const text of mustBeArtifact) {
    if (isProseTranslatableBlock(text, 'heading')) throw new Error(`PT-09 B1: heading "${text}" must stay an extraction artefact`);
  }
  // The heading samples must enter the coverage denominator as prose (no blind
  // spot) and must still be able to block the gate when genuinely untranslated.
  const headingCoverage = evaluateUntranslatedCoverage(
    { blocks: [...reviseHeadingProseSamples, ...reviseHeadingArtifactSamples].map((sample) => ({ id: sample.id, kind: sample.kind, text: sample.text })) },
    { meta: { untranslatedIds: [] } },
  );
  if (headingCoverage.checked !== reviseHeadingProseSamples.length) {
    throw new Error(`PT-09 B1: heading coverage denominator is ${headingCoverage.checked}, expected ${reviseHeadingProseSamples.length}`);
  }
  const runBlocks = reviseHeadingProseSamples.slice(0, 3);
  const headingRun = evaluateUntranslatedCoverage(
    { blocks: runBlocks.map((sample) => ({ id: sample.id, kind: sample.kind, text: sample.text })) },
    { meta: { untranslatedIds: [runBlocks[0].id, runBlocks[1].id] } },
  );
  if (!headingRun.failures.some((failure) => failure.code === 'untranslated_run')) {
    throw new Error('PT-09 B1: two consecutive untranslated real headings must still block the gate');
  }
  console.log(`PT-09 B1 heading fix: ${reviseHeadingProseSamples.length} real headings kept as prose, ` +
    `${reviseHeadingArtifactSamples.length} heading-kind artefacts still excluded, run gate ok`);
}

/* ---------- PT-09 D: split-retry translation batches (mocked LLM) ---------- */
function batchPromptIds(user) {
  return [...String(user).matchAll(/\[BLOCK\s+([A-Za-z0-9_-]+)\]/g)].map((match) => match[1]);
}
function batchTranslationText(user, omit = new Set()) {
  return batchPromptIds(user)
    .filter((id) => !omit.has(id))
    .map((id) => `[BLOCK ${id}]\n【译】${id} 的中文译文。\n[/BLOCK ${id}]`)
    .join('\n\n');
}
function makeBatchCtx(handler) {
  const calls = [];
  const batchCtx = {
    llm: {
      async *stream(options) {
        const user = String(options.messages?.[0]?.content?.[0]?.text ?? '');
        calls.push(user);
        const result = await handler({ index: calls.length, user });
        if (result?.error) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: result.error.code ?? 'LLM_EMPTY_OUTPUT', message: result.error.message ?? 'mock model failure' } },
          };
          return;
        }
        yield { type: 'text-delta', index: 0, text: result?.text ?? '' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  return { batchCtx, calls };
}
const batchRoute = { provider: 'mock', model: 'mock-model' };
function batchBlocks(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `d${String(index + 1).padStart(3, '0')}`,
    kind: 'paragraph',
    text: `Paragraph ${index + 1} explains the experimental setup, the model sizes and the evaluation protocol in detail.`,
  }));
}
const batchLog = [];
{
  // (a) The first request fails with LLM_EMPTY_OUTPUT; the split retry must
  // translate every block instead of falling back to the source text.
  const blocks = batchBlocks(8);
  const { batchCtx, calls } = makeBatchCtx(({ index, user }) => {
    if (index === 1) return { error: { code: 'LLM_EMPTY_OUTPUT', message: 'model returned no text' } };
    return { text: batchTranslationText(user) };
  });
  const outcome = await translateBatch(batchCtx, batchRoute, blocks, {
    targetLang: 'zh-CN', sourceLang: 'en', glossary: [], signal: undefined, log: (line) => batchLog.push(line), splitBackoffMs: 0,
  });
  for (const block of blocks) {
    const value = outcome.results.get(block.id);
    if (!value) throw new Error(`PT-09 D: block ${block.id} missing from the split-retry result`);
    if (value.fallback) throw new Error(`PT-09 D: block ${block.id} fell back to the source text after a transient batch failure`);
    if (!/[\u4e00-\u9fff]/.test(value.text)) throw new Error(`PT-09 D: block ${block.id} has no translated text: ${JSON.stringify(value.text)}`);
  }
  if (outcome.warnings.length !== 0) throw new Error(`PT-09 D: transient failure produced warnings: ${JSON.stringify(outcome.warnings)}`);
  if (outcome.splitRequests < 1) throw new Error('PT-09 D: the failed batch was not split-retried');
  if (outcome.requests > blocks.length * 2) {
    throw new Error(`PT-09 D: retry request budget exceeded: ${outcome.requests} > ${blocks.length * 2}`);
  }
  if (!batchLog.some((line) => line.includes('retrying with smaller batches'))) {
    throw new Error(`PT-09 D: split retry was not logged: ${JSON.stringify(batchLog)}`);
  }
  console.log(`PT-09 D(a): transient batch failure split-retried (${calls.length} request(s), ${outcome.splitRequests} split request(s)), all 8 blocks translated`);
}
{
  // (b) The model omits blocks; only the omitted ids are retried (no full-batch
  // re-send) and every block ends up translated.
  const blocks = batchBlocks(6);
  const omitted = new Set(['d002', 'd005']);
  const { batchCtx, calls } = makeBatchCtx(({ index, user }) => ({
    text: index === 1 ? batchTranslationText(user, omitted) : batchTranslationText(user),
  }));
  const outcome = await translateBatch(batchCtx, batchRoute, blocks, {
    targetLang: 'zh-CN', sourceLang: 'en', glossary: [], signal: undefined, log: (line) => batchLog.push(line), splitBackoffMs: 0,
  });
  const fallbacks = [...outcome.results.entries()].filter(([, value]) => value.fallback);
  if (fallbacks.length !== 0) throw new Error(`PT-09 D: omitted blocks were not retried: ${JSON.stringify(fallbacks)}`);
  for (const id of omitted) {
    const value = outcome.results.get(id);
    if (!value || !/[\u4e00-\u9fff]/.test(value.text)) throw new Error(`PT-09 D: omitted block ${id} is not translated`);
  }
  for (const call of calls.slice(1)) {
    const ids = batchPromptIds(call);
    if (!ids.every((id) => omitted.has(id))) {
      throw new Error(`PT-09 D: omission retry re-sent non-omitted blocks: ${ids.join(',')}`);
    }
  }
  if (outcome.requests > blocks.length * 2) throw new Error(`PT-09 D: retry request budget exceeded: ${outcome.requests}`);
  console.log(`PT-09 D(b): ${omitted.size} omitted blocks retried individually (${calls.length} request(s))`);
}
{
  // (c) A persistent failure must not be swallowed: every block falls back to
  // its source text, warnings stay honest and the request count is bounded.
  const blocks = batchBlocks(8);
  const { batchCtx, calls } = makeBatchCtx(() => ({ error: { code: 'LLM_EMPTY_OUTPUT', message: 'model ran out of output tokens' } }));
  const outcome = await translateBatch(batchCtx, batchRoute, blocks, {
    targetLang: 'zh-CN', sourceLang: 'en', glossary: [], signal: undefined, log: (line) => batchLog.push(line), splitBackoffMs: 0,
  });
  const fallbacks = [...outcome.results.values()].filter((value) => value.fallback);
  if (fallbacks.length !== blocks.length) {
    throw new Error(`PT-09 D: persistent failure left ${blocks.length - fallbacks.length} block(s) without an honest fallback`);
  }
  for (const block of blocks) {
    if (outcome.results.get(block.id)?.text !== block.text) throw new Error(`PT-09 D: fallback of ${block.id} is not the source text`);
  }
  if (outcome.warnings.length !== blocks.length) throw new Error(`PT-09 D: expected ${blocks.length} fallback warnings, got ${outcome.warnings.length}`);
  if (!outcome.warnings.every((warning) => warning.includes('kept source text'))) {
    throw new Error(`PT-09 D: fallback warnings are not honest: ${JSON.stringify(outcome.warnings.slice(0, 3))}`);
  }
  if (!outcome.warnings.some((warning) => warning.includes('LLM_EMPTY_OUTPUT') || warning.includes('model ran out of output tokens'))) {
    throw new Error('PT-09 D: persistent provider failure was swallowed without its error message');
  }
  if (outcome.requests > blocks.length * 2) {
    throw new Error(`PT-09 D: persistent failure exceeded the request cap: ${outcome.requests} > ${blocks.length * 2}`);
  }
  console.log(`PT-09 D(c): persistent failure -> ${fallbacks.length} source fallbacks, warnings honest, ${calls.length} request(s) <= ${blocks.length * 2}`);
}

function makeRequest(method, url, body = null, headers = {}) {
  const request = Readable.from(body ? [Buffer.isBuffer(body) ? body : Buffer.from(body)] : []);
  request.method = method;
  request.url = url;
  request.headers = { host: '127.0.0.1:54127', ...headers };
  return request;
}
function makeResponse() {
  const chunks = [];
  const response = {
    headersSent: false,
    statusCode: 0,
    writeHead(status, headers = {}) { this.statusCode = status; this.headers = headers; this.headersSent = true; },
    end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); this.finished = true; },
    write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
    on() {}, once() {}, emit() {},
    body() { return Buffer.concat(chunks).toString('utf8'); },
  };
  return response;
}
async function call(method, url, body, headers = {}) {
  const req = makeRequest(method, url, body, { 'x-paper-translator-token': token, ...headers });
  const res = makeResponse();
  await ctx._route.handler(req, res);
  while (!res.finished) await new Promise((resolve) => setTimeout(resolve, 5));
  return res;
}

console.log('running tool...');
const toolResult = await ctx._tool.execute({ path: 'pipeline-paper.pdf', target_lang: 'zh-CN' }, { signal: new AbortController().signal });
console.log('tool result:', JSON.stringify(toolResult, null, 2).slice(0, 1800));
if (toolResult.status !== 'completed') throw new Error('tool did not complete');
if (!toolResult.html || !toolResult.extraction_json) throw new Error('tool result misses expected outputs');
// T5: the model decided on 12 key terms; an auto budget must not truncate them.
if (toolResult.glossary.length !== MOCK_GLOSSARY_TERMS.length) {
  throw new Error(`glossary has ${toolResult.glossary.length} terms, expected ${MOCK_GLOSSARY_TERMS.length} (model-decided count must not be truncated)`);
}
if (!toolResult.glossary.some((term) => term.status === 'verified')) throw new Error('no verified glossary term');
for (const term of toolResult.glossary) {
  if (!term.definition || !term.usage) throw new Error(`term ${term.term} misses definition/usage`);
  if (!Array.isArray(term.sources)) throw new Error(`term ${term.term} misses sources`);
  if (Object.hasOwn(term, 'confidence')) throw new Error(`term ${term.term} leaks a confidence field`);
}
// One merged web search per term (not multi-round verification).
if (webSearchQueries.length !== MOCK_GLOSSARY_TERMS.length) {
  throw new Error(`expected ${MOCK_GLOSSARY_TERMS.length} glossary web searches (1 per term), got ${webSearchQueries.length}`);
}
console.log('glossary', toolResult.glossary.length, 'terms,', webSearchQueries.length, 'web search(es)');

const jobsRes = await call('GET', '/paper-translator/api/jobs');
const jobList = JSON.parse(jobsRes.body());
const job = jobList.jobs.find((item) => item.id === toolResult.job_id);
if (!job) throw new Error('job missing from jobs list');
if (job.status !== 'completed') throw new Error('job status not completed');
console.log('job counts', job.result.counts);

// T5 contract §3: the public job glossary exposes the display fields only
// (term/translation/domain/definition/usage/sources) and never confidence.
if (job.maxTerms !== 0) throw new Error(`job maxTerms is ${job.maxTerms}, expected 0 (model decides)`);
const publicGlossary = job.glossary ?? [];
if (publicGlossary.length !== MOCK_GLOSSARY_TERMS.length) {
  throw new Error(`public job glossary has ${publicGlossary.length} terms, expected ${MOCK_GLOSSARY_TERMS.length}`);
}
const allowedTermFields = new Set(['term', 'translation', 'domain', 'definition', 'usage', 'sources']);
for (const term of publicGlossary) {
  for (const key of Object.keys(term)) {
    if (!allowedTermFields.has(key)) throw new Error(`public glossary term leaks field ${key}: ${JSON.stringify(term)}`);
  }
  if (!term.term || !term.translation) throw new Error(`public glossary term is incomplete: ${JSON.stringify(term)}`);
  if (!Array.isArray(term.sources)) throw new Error(`public glossary term ${term.term} misses sources`);
  // P5 revise: source titles must never expose raw LaTeX/backslash directives.
  for (const source of term.sources) {
    if (/[\\$]/.test(String(source.title)) || String(source.title).includes('begin{')) {
      throw new Error(`public glossary source title leaks raw LaTeX: ${JSON.stringify(source.title)}`);
    }
  }
}
if ((job.result.glossary ?? []).length !== MOCK_GLOSSARY_TERMS.length) {
  throw new Error('job.result.glossary must carry the same sanitized glossary');
}
if (job.result.counts?.glossary_terms !== MOCK_GLOSSARY_TERMS.length) {
  throw new Error(`counts.glossary_terms=${job.result.counts?.glossary_terms}, expected ${MOCK_GLOSSARY_TERMS.length}`);
}
if (!job.result.counts?.glossary_auto_terms) throw new Error('counts must expose glossary_auto_terms for the auto budget');
console.log('public glossary terms', publicGlossary.length, 'fields ok, budget auto');

// PT-04 contract §1: a completed job is readable only when the FINAL alignment
// is written, translated.html exists and the quality gate is not blocked; the
// terminal phase/progress are done/100 and the translate stage no longer
// publishes a public ready flag.
if (job.phase !== 'done') throw new Error(`completed job phase is ${job.phase}, expected done`);
if (job.progress !== 100) throw new Error(`completed job progress is ${job.progress}, expected 100`);
const quality = job.result?.quality;
if (!quality || quality.version !== 1) throw new Error('job result misses the version-1 quality report');
if (!job.result.qualityGate || !['passed', 'warn', 'blocked'].includes(job.result.qualityGate.status)) {
  throw new Error(`quality gate status is wrong: ${JSON.stringify(job.qualityGate)}`);
}
if (typeof job.qualityGate.checked !== 'number' || typeof job.qualityGate.issues !== 'number') {
  throw new Error(`quality gate counters are wrong: ${JSON.stringify(job.qualityGate)}`);
}
const expectedReadable = job.qualityGate.status !== 'blocked' && job.htmlReady === true;
if (job.translationReady !== expectedReadable) {
  throw new Error(`translationReady=${job.translationReady} expected ${expectedReadable} for gate=${job.qualityGate.status} htmlReady=${job.htmlReady}`);
}
if (job.readerReady !== expectedReadable) throw new Error(`readerReady=${job.readerReady} expected ${expectedReadable}`);
if (job.compareReady !== expectedReadable) throw new Error(`compareReady=${job.compareReady} expected ${expectedReadable}`);
if (job.alignmentReady !== true) throw new Error('a completed job must expose the final alignment snapshot');
if (!job.result.timings || typeof job.result.timings.qa !== 'number') throw new Error('result.timings misses the qa stage');
for (const name of ['qa-report.json', 'vision-equations.json']) {
  if (!job.result.files?.[name]) throw new Error(`completed job result misses ${name}`);
}
const healthForPipeline = await call('GET', '/paper-translator/api/health', null, { 'x-paper-translator-token': token });
const pipelineHealth = JSON.parse(healthForPipeline.body());
if (pipelineHealth.defaults?.equationRepair !== 'vision') throw new Error(`health equationRepair default is ${pipelineHealth.defaults?.equationRepair}`);
if (pipelineHealth.defaults?.qaMode !== 'full') throw new Error(`health qaMode default is ${pipelineHealth.defaults?.qaMode}`);
if (pipelineHealth.defaults?.maxTerms !== 0) throw new Error(`health maxTerms default is ${pipelineHealth.defaults?.maxTerms}, expected 0 (auto)`);
if (pipelineHealth.glossaryApi?.version !== 2 || pipelineHealth.glossaryApi?.confidence !== false) {
  throw new Error(`health glossaryApi is wrong: ${JSON.stringify(pipelineHealth.glossaryApi)}`);
}
if (pipelineHealth.qualityGate?.version !== 1) throw new Error('health misses the quality gate descriptor');
console.log('quality gate', JSON.stringify(job.qualityGate), 'readable', expectedReadable, 'phase', job.phase);

// Usage/stage accounting is part of the observable job contract.
const usage = job.result?.usage;
if (!usage || !usage.totals || !usage.stages) throw new Error('job result misses usage accounting');
if (!(usage.totals.requests > 0)) throw new Error('usage totals.requests was not recorded');
if (!(usage.totals.inputTokens > 0) || !(usage.totals.outputTokens > 0)) {
  throw new Error('usage token totals were not aggregated');
}
for (const stage of ['glossaryGenerate', 'glossaryRefine', 'translate']) {
  if (!usage.stages[stage] || !(usage.stages[stage].requests > 0)) {
    throw new Error(`usage stage ${stage} is missing`);
  }
}
const repairStats = job.result.formulaRepair ?? {};
if (repairStats.inline_reasoning_effort !== 'low') {
  throw new Error(`inline repair reasoning effort is ${repairStats.inline_reasoning_effort}, expected low`);
}
// PT-04 integration regression: verify_job must see the terminal done/100
// snapshot (it reads job.json during verification) and find formula stats that
// agree with extraction.  A failing job contract check here means the
// completed snapshot was published too early.
if (job.result.verification?.job !== 'pass') {
  throw new Error(`job contract verification did not pass: ${JSON.stringify(job.result.verification?.failures)}`);
}
if (job.result.verification?.extraction !== 'pass') {
  throw new Error(`extraction contract verification did not pass: ${JSON.stringify(job.result.verification?.failures)}`);
}
// PT-04 speed: the translate stage must batch bigger (6000 chars / 8 blocks)
// instead of the old 4200/5.  112 blocks -> at most 14 requests in the mock.
const translateRequests = Number(usage.stages.translate.requests) || 0;
if (translateRequests > 18) {
  throw new Error(`translate used ${translateRequests} requests; expected <= 18 with 8-block/6000-char batches`);
}
if (typeof repairStats.equations_demoted !== 'number') {
  throw new Error('formula_repair.equations_demoted is missing from the job result');
}
console.log('usage', JSON.stringify(usage.totals), 'stages', Object.keys(usage.stages).join(','),
  'inlineReasoning', repairStats.inline_reasoning_effort, 'translateRequests', translateRequests);

const fileRes = await call('GET', '/paper-translator/api/file?job=' + encodeURIComponent(job.id) + '&name=translated.html');
if (fileRes.statusCode !== 200) throw new Error('translated.html was not served');
const page = fileRes.body();
if (!page.includes('<!doctype html') || !page.includes('katex.min.js')) throw new Error('served HTML is not the expected document');
if (/src="assets\//.test(page)) throw new Error('relative asset URLs were not rewritten for serving');
if (!page.includes('/paper-translator/api/file?job=') || !page.includes('name=assets%2F')) throw new Error('rewritten asset URLs are missing');
console.log('served html bytes', page.length);

const extractionRes = await call('GET', '/paper-translator/api/file?job=' + encodeURIComponent(job.id) + '&name=extraction.json');
if (extractionRes.statusCode !== 200) throw new Error('extraction.json was not served');
console.log('served extraction bytes', extractionRes.body().length);

// PT-04 §4/§5 artefacts: the quality report and the vision-equation report are
// part of the job contract and must be servable/parseable.
const qaRes = await call('GET', '/paper-translator/api/file?job=' + encodeURIComponent(job.id) + '&name=qa-report.json');
if (qaRes.statusCode !== 200) throw new Error('qa-report.json was not served');
const qaReport = JSON.parse(qaRes.body());
if (qaReport.version !== 1 || !['passed', 'warn', 'blocked'].includes(qaReport.status)) {
  throw new Error(`qa-report.json is malformed: ${qaRes.body().slice(0, 300)}`);
}
const checkIds = (qaReport.deterministic?.checks ?? []).map((check) => check.id);
for (const id of ['equations', 'untranslated', 'math-residue', 'inline-suspicious', 'assets', 'artifacts']) {
  if (!checkIds.includes(id)) throw new Error(`qa-report misses deterministic check ${id}: ${checkIds.join(',')}`);
}
if (qaReport.vision?.available !== true && !qaReport.vision?.skippedReason) {
  throw new Error('qa-report must explain why visual QA was skipped');
}
const visionRes = await call('GET', '/paper-translator/api/file?job=' + encodeURIComponent(job.id) + '&name=vision-equations.json');
if (visionRes.statusCode !== 200) throw new Error('vision-equations.json was not served');
const visionReport = JSON.parse(visionRes.body());
if (visionReport.version !== 1 || !Array.isArray(visionReport.equations) || !Array.isArray(visionReport.demoted)) {
  throw new Error(`vision-equations.json is malformed: ${visionRes.body().slice(0, 300)}`);
}
const translationsRes = await call('GET', '/paper-translator/api/file?job=' + encodeURIComponent(job.id) + '&name=translations.json');
if (translationsRes.statusCode !== 200) throw new Error('translations.json was not served');
const translationsJson = JSON.parse(translationsRes.body());
if (!Array.isArray(translationsJson.meta?.untranslatedIds)) {
  throw new Error('translations.meta.untranslatedIds is missing');
}
if (typeof translationsJson.stats?.untranslated_remaining !== 'number') {
  throw new Error('translations.stats.untranslated_remaining is missing');
}
// PT-09 C: the untranslated audit counters must be internally honest.  `repaired`
// counts only blocks the second audit confirmed; repaired + remaining == initial
// always holds and the job result exposes exactly the same numbers.
{
  const stats = translationsJson.stats ?? {};
  const initialU = Number(stats.untranslated_initial);
  const repairedU = Number(stats.untranslated_repaired);
  const remainingU = Number(stats.untranslated_remaining);
  const checkedU = Number(stats.untranslated_checked);
  if (![initialU, repairedU, remainingU, checkedU].every((value) => Number.isFinite(value))) {
    throw new Error(`PT-09 C: untranslated counters are not numeric: ${JSON.stringify({ checkedU, initialU, repairedU, remainingU })}`);
  }
  if (repairedU + remainingU !== initialU) {
    throw new Error(`PT-09 C: untranslated counters are inconsistent: repaired ${repairedU} + remaining ${remainingU} != initial ${initialU}`);
  }
  const untranslatedIdCount = (translationsJson.meta?.untranslatedIds ?? []).length;
  if (remainingU > untranslatedIdCount) {
    throw new Error(`PT-09 C: remaining ${remainingU} exceeds meta.untranslatedIds (${untranslatedIdCount})`);
  }
  if (Number(stats.equation_demoted) === 0 && remainingU !== untranslatedIdCount) {
    throw new Error(`PT-09 C: remaining ${remainingU} != meta.untranslatedIds (${untranslatedIdCount}) without demoted blocks`);
  }
  const counters = job.result?.counts ?? {};
  for (const [key, value] of [['untranslated_checked', checkedU], ['untranslated_initial', initialU], ['untranslated_repaired', repairedU], ['untranslated_remaining', remainingU]]) {
    if (Number(counters[key]) !== value) {
      throw new Error(`PT-09 C: job counts.${key}=${counters[key]} != translations.stats.${key}=${value}`);
    }
  }
  const audit = job.result?.formulaRepair?.translation_audit ?? {};
  if (Number(audit.repaired) + Number(audit.remaining) !== Number(audit.initial)) {
    throw new Error(`PT-09 C: formula_repair.translation_audit is inconsistent: ${JSON.stringify(audit)}`);
  }
  console.log(`PT-09 C audit counters: checked=${checkedU} initial=${initialU} repaired=${repairedU} remaining=${remainingU} (repaired + remaining == initial)`);
}
// T5 contract §3: the glossary artifact carries the rich display fields and no
// confidence value anywhere.
const jsonGlossary = translationsJson.glossary ?? [];
if (jsonGlossary.length !== MOCK_GLOSSARY_TERMS.length) {
  throw new Error(`translations.json glossary has ${jsonGlossary.length} terms, expected ${MOCK_GLOSSARY_TERMS.length}`);
}
for (const term of jsonGlossary) {
  if (!term.definition || !term.usage) throw new Error(`translations.json term ${term.term} misses definition/usage`);
  if (!Array.isArray(term.sources) || term.sources.length === 0) throw new Error(`translations.json term ${term.term} misses sources`);
  if (Object.hasOwn(term, 'confidence')) throw new Error(`translations.json term ${term.term} leaks confidence`);
  // P5 revise: evidence titles/snippets (used by the rendered appendix) must be
  // cleaned at the source, never exposing raw backslash LaTeX.
  for (const source of term.evidence ?? []) {
    if (/[\\$]/.test(String(source.title)) || String(source.title).includes('begin{')) {
      throw new Error(`translations.json glossary evidence title leaks raw LaTeX: ${JSON.stringify(source.title)}`);
    }
  }
}
if (!translationsJson.stats?.glossary_auto_terms) throw new Error('translations.stats misses glossary_auto_terms');
if (translationsJson.stats?.glossary_search_count !== MOCK_GLOSSARY_TERMS.length) {
  throw new Error(`translations.stats.glossary_search_count=${translationsJson.stats?.glossary_search_count}, expected ${MOCK_GLOSSARY_TERMS.length}`);
}
console.log('translations glossary', jsonGlossary.length, 'terms with definition/usage/sources; searches', translationsJson.stats.glossary_search_count);

// PT-04 integration regression: equations_total counts the equation blocks that
// remain in extraction.json (demoted prose crops are separate), and the
// vision-equations.json summary agrees.
const extractionJson = JSON.parse(extractionRes.body());
const equationBlocks = (extractionJson.blocks ?? []).filter((block) => block.kind === 'equation');
if (Number(repairStats.equations_total) !== equationBlocks.length) {
  throw new Error(`formula_repair.equations_total=${repairStats.equations_total} != extraction equations=${equationBlocks.length}`);
}
if (visionReport.totals) {
  if (Number(visionReport.totals.equation_blocks) !== equationBlocks.length) {
    throw new Error(`vision-equations.totals.equation_blocks=${visionReport.totals.equation_blocks} != extraction equations=${equationBlocks.length}`);
  }
  if (Number(visionReport.totals.demoted) !== (visionReport.demoted?.length ?? 0)) {
    throw new Error(`vision-equations.totals.demoted=${visionReport.totals.demoted} != demoted=${visionReport.demoted?.length ?? 0}`);
  }
}
// PT-04 speed must not weaken placeholder integrity: every translated block
// keeps the same number of inline/display math spans as its source block.
const inlineMathCount = (value) => (String(value ?? '').match(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g) ?? []).length;
const blockById = new Map((extractionJson.blocks ?? []).map((block) => [block.id, block]));
let placeholderChecked = 0;
for (const [blockId, target] of Object.entries(translationsJson.blocks ?? {})) {
  const source = blockById.get(blockId);
  if (!source || typeof source.text !== 'string') continue;
  const expected = inlineMathCount(source.text);
  const actual = inlineMathCount(target);
  if (expected !== actual) {
    throw new Error(`placeholder integrity lost for ${blockId}: source spans=${expected}, target spans=${actual}`);
  }
  placeholderChecked += 1;
}
if (placeholderChecked < 50) throw new Error(`placeholder integrity checked only ${placeholderChecked} blocks`);
console.log('equations_total/vision totals consistent; placeholder integrity ok on', placeholderChecked, 'blocks');
console.log('qa report', qaReport.status, 'checks', checkIds.join(','), 'vision', qaReport.vision?.available ? `${qaReport.vision.pagesChecked}p` : qaReport.vision?.skippedReason);

/* ---------- PT-04 contract §5 smoke: legacy equationRepair modes stay usable */
// Regression: `equationRepair='auto'|'text'` must not throw while preparing the
// (empty) vision artefact; the job still completes through the deterministic
// text reconstruction and writes a legal vision-equations.json.
async function callJobJson(method, url, payload) {
  const response = await call(method, url, payload === undefined ? null : Buffer.from(JSON.stringify(payload)), {
    'content-type': 'application/json',
  });
  let json = null;
  try { json = JSON.parse(response.body()); } catch { /* non-JSON */ }
  return { response, json };
}
async function waitJobSettled(jobId) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const polled = await callJobJson('GET', `/paper-translator/api/jobs/${jobId}`);
    const state = polled.json?.job;
    // The pipeline publishes a `completed` snapshot before the contract
    // verification writes result.verification; wait for the settled state.
    if (state?.status === 'completed' && state?.result?.verification) return state;
    if (['failed', 'cancelled'].includes(state?.status)) return state;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`legacy-mode job ${jobId} did not settle`);
}
for (const legacyMode of ['auto', 'text']) {
  const created = await callJobJson('POST', '/paper-translator/api/jobs', {
    path: 'pipeline-paper.pdf',
    equationRepair: legacyMode,
  });
  if (created.response.statusCode !== 200 || !created.json?.job) {
    throw new Error(`equationRepair=${legacyMode} job create failed: ${created.response.statusCode} ${created.response.body()}`);
  }
  const legacyJob = created.json.job;
  if (legacyJob.equationRepair !== legacyMode) throw new Error(`equationRepair=${legacyMode} job field is ${legacyJob.equationRepair}`);
  const state = await waitJobSettled(legacyJob.id);
  if (state.status !== 'completed') {
    throw new Error(`equationRepair=${legacyMode} job ${state.status}: ${state.error ?? state.message}`);
  }
  if (!state.result?.files?.['vision-equations.json']) {
    throw new Error(`equationRepair=${legacyMode} job misses vision-equations.json`);
  }
  const served = await call('GET', `/paper-translator/api/file?job=${encodeURIComponent(legacyJob.id)}&name=vision-equations.json`);
  if (served.statusCode !== 200) throw new Error(`equationRepair=${legacyMode} vision-equations.json was not served`);
  const legacyReport = JSON.parse(served.body());
  if (legacyReport.version !== 1 || !Array.isArray(legacyReport.equations) || !Array.isArray(legacyReport.demoted)) {
    throw new Error(`equationRepair=${legacyMode} vision-equations.json is malformed: ${served.body().slice(0, 300)}`);
  }
  if (!legacyReport.totals || Number(legacyReport.totals.equation_blocks) !== Number(state.result.counts?.equations)) {
    throw new Error(`equationRepair=${legacyMode} vision-equations totals are inconsistent: ${JSON.stringify(legacyReport.totals)}`);
  }
  const usageStages = state.result.usage?.stages ?? {};
  if (Object.hasOwn(usageStages, 'equationVision')) {
    throw new Error(`equationRepair=${legacyMode} must not call the vision model`);
  }
  if (!(usageStages.equationRepair?.requests > 0)) {
    throw new Error(`equationRepair=${legacyMode} must still run the deterministic text repair`);
  }
  if (state.result.verification?.job !== 'pass') {
    throw new Error(`equationRepair=${legacyMode} job contract verification failed: ${JSON.stringify(state.result.verification?.failures)}`);
  }
  await callJobJson('DELETE', `/paper-translator/api/jobs/${legacyJob.id}`);
  console.log(`equationRepair=${legacyMode}: job completed, vision-equations.json legal, no vision requests, contract job=pass`);
}

const cancelRes = await call('POST', '/paper-translator/api/jobs/' + encodeURIComponent(job.id) + '/cancel');
console.log('cancel completed job status', cancelRes.statusCode);
if (cancelRes.statusCode !== 200) throw new Error('cancel route failed');

console.log('pipeline test passed');
process.exit(0);
