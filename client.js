window.__ModuleLoader__.load({
  id: '@page996/dsh-paper-translator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const BASE = '/paper-translator/';
    const NS = 'paper-translator';
    const LANG_KEY = 'paper-translator-ui-lang';
    const COMPARE_KEY = 'pt.compareOn';
    const FOCUS_KEY = 'pt.focusMode';
    // WORKBENCH-UX-03: shared console/workbench state. Host is still the only
    // source of truth; these keys are UI preferences / cross-window invalidation
    // hints only.
    const TRANSLATE_OPTS_KEY = 'pt.translateOpts';
    const SIDEBAR_OPEN_KEY = 'pt.sidebar.open';
    const SIDEBAR_TAB_KEY = 'pt.sidebar.tab';
    const SIDEBAR_WIDTH_KEY = 'pt.sidebar.width';
    const SYNC_CHANNEL = 'paper-translator';
    // PT-16 §4.4: `models` sits between the task surfaces (library/translate/
    // jobs) and the configuration surfaces (skills/env).
    const SIDEBAR_TABS = ['library', 'translate', 'jobs', 'models', 'skills', 'env'];

    function isDesktopShell() {
      try {
        if (/Electron\//i.test(String(navigator.userAgent || ''))) return true;
        return Boolean(window.dshDesktop && window.dshDesktop.protocolVersion);
      } catch {
        return false;
      }
    }

    // PT-04: the console sidebar is user-resizable up to a width that actually
    // fits a two-column comparison; double-click / Home restores the default.
    const SIDEBAR_WIDTH_DEFAULT = 420;
    const SIDEBAR_WIDTH_MIN = 280;
    const SIDEBAR_WIDTH_MAX = 880;

    function clampSidebarWidth(value) {
      if (value === null || value === undefined || value === '') return SIDEBAR_WIDTH_DEFAULT;
      const number = Number(value);
      if (!Number.isFinite(number)) return SIDEBAR_WIDTH_DEFAULT;
      return Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.round(number)));
    }

    // PT-04: the paper-viewer source pane and the translation/hint pane are a
    // resizable split (20%–80% source width). Persisted for the browser only.
    const SPLIT_RATIO_KEY = 'pt.splitRatio';
    const SPLIT_RATIO_DEFAULT = 68;
    const SPLIT_RATIO_MIN = 20;
    const SPLIT_RATIO_MAX = 80;

    function clampSplitRatio(value) {
      if (value === null || value === undefined || value === '') return SPLIT_RATIO_DEFAULT;
      const number = Number(value);
      if (!Number.isFinite(number)) return SPLIT_RATIO_DEFAULT;
      return Math.max(SPLIT_RATIO_MIN, Math.min(SPLIT_RATIO_MAX, Math.round(number)));
    }

    function readTranslateOpts() {
      try {
        const raw = window.localStorage.getItem(TRANSLATE_OPTS_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
      } catch {
        return null;
      }
    }

    function writeTranslateOpts(opts) {
      try {
        window.localStorage.setItem(TRANSLATE_OPTS_KEY, JSON.stringify(opts || {}));
      } catch {
        /* ignore quota/private-mode failures: the UI still works */
      }
    }

    function normalizeTranslateLang(value) {
      const found = TARGET_LANGS.find(([code]) => code === String(value || ''));
      return found ? found[0] : '';
    }

    // Terms to verify. PT-04 / T5: 0 means "auto — the model decides" (no hard
    // cap); an explicit value is a soft cap clamped to the host's 4–64 range.
    // Keep in sync with index.js/health.defaults.maxTerms.
    const MAX_TERM_OPTIONS = [0, 4, 8, 12, 16, 24, 32, 48, 64];

    function normalizeMaxTerms(value) {
      if (value === null || value === undefined || value === '') return 0;
      const number = Number(value);
      if (!Number.isFinite(number)) return 0;
      if (number <= 0) return 0;
      return Math.max(4, Math.min(64, Math.round(number)));
    }

    /*
     * Paper workbench UI (LIBRARY-VIEW-01).
     *
     * The library rail, the paper viewer and the translation queue are three
     * independent surfaces that share one facts source: the host (`GET
     * /api/library` for library state, `GET /api/jobs` for translation jobs).
     * The client keeps no second copy of the library: every mutation re-reads
     * the host snapshot. Opening a paper never creates a job; translating a
     * paper never blocks browsing.
     */
    const CSS = `
.pt-page{height:100%;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.5}
.pt-app{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden}
.pt-topbar{flex:none;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:nowrap;padding:9px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);min-height:56px;box-sizing:border-box}
.pt-brand{display:flex;align-items:center;gap:11px;min-width:0}
.pt-brand-icon{flex:none;width:34px;height:34px;border-radius:10px;display:grid;place-items:center;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-brand-primary)}
.pt-brand h1{font-size:18px;line-height:1.25;font-weight:650;letter-spacing:-.01em;margin:1px 0}
.pt-brand-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px;max-width:620px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-top-right{display:flex;align-items:center;gap:7px;flex-wrap:wrap;justify-content:flex-end}
.pt-pill{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:4px 10px;font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);white-space:nowrap}
.pt-pill .num{font-weight:650;color:var(--dsw-alias-label-primary)}
.pt-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
.pt-dot.ok{background:var(--dsw-alias-state-success-primary)}
.pt-dot.err{background:var(--dsw-alias-state-error-primary)}
.pt-error{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;padding:9px 12px;color:var(--dsw-alias-state-error-primary);font-size:12.5px;margin:0 0 14px;background:var(--dsw-alias-bg-layer-1)}
.pt-error-bar{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;border-bottom:1px solid var(--dsw-alias-state-error-primary);padding:8px 16px;color:var(--dsw-alias-state-error-primary);font-size:12.5px;background:var(--dsw-alias-bg-layer-1)}
.pt-error-box{min-width:0;word-break:break-word}
.pt-error-close{flex:none;border:0;background:transparent;color:inherit;cursor:pointer;font-size:15px;line-height:1;padding:2px 4px;border-radius:4px}
.pt-error-close:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-body{flex:1;min-height:0;min-width:0;display:flex;align-items:stretch;position:relative;overflow:hidden}
.pt-main-view{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;padding:12px 14px 14px 16px;box-sizing:border-box}
.pt-main-view > *{flex:1;min-height:0}
.pt-sidebar{flex:none;position:relative;width:0;max-width:min(880px,80vw);height:100%;overflow:hidden;transition:width .24s ease;background:var(--dsw-alias-bg-layer-1);border-left:1px solid var(--dsw-alias-border-l1)}
.pt-sidebar.open{width:var(--pt-sidebar-w,420px)}
.pt-sidebar.resizing{transition:none}
.pt-sidebar-inner{width:var(--pt-sidebar-w,420px);max-width:min(880px,80vw);height:100%;display:flex;flex-direction:column;min-height:0;box-sizing:border-box}
.pt-sidebar-resizer{flex:none;width:14px;margin-left:-4px;cursor:col-resize;background:transparent;position:relative;touch-action:none;display:flex;align-items:center;justify-content:center;z-index:2}
.pt-sidebar-resizer::before{content:'';position:absolute;inset:6px 4px;border-radius:5px;background:var(--dsw-alias-border-l1);transition:background .15s ease}
.pt-sidebar-grip{position:relative;z-index:1;width:5px;height:46px;border-radius:3px;background-image:radial-gradient(circle,var(--dsw-alias-label-secondary) 1.4px,transparent 1.7px);background-size:5px 9px;background-position:center;opacity:.85;pointer-events:none}
.pt-sidebar-resizer:hover::before,.pt-sidebar-resizer:focus-visible::before,.pt-sidebar-resizer.resizing::before{background:var(--dsw-alias-brand-primary)}
.pt-sidebar-resizer:hover .pt-sidebar-grip,.pt-sidebar-resizer:focus-visible .pt-sidebar-grip,.pt-sidebar-resizer.resizing .pt-sidebar-grip{background-image:radial-gradient(circle,var(--dsw-alias-brand-primary) 1.6px,transparent 1.9px)}
.pt-sidebar-resizer:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;border-radius:6px}
.pt-sidebar-head{flex:none;display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0}
.pt-sidebar-tabs{flex:1;min-width:0;display:flex;gap:3px;overflow:auto}
.pt-sidebar-tab{display:inline-flex;align-items:center;gap:4px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;padding:4px 8px;border-radius:7px;cursor:pointer;white-space:nowrap}
.pt-sidebar-tab:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.pt-sidebar-tab.active{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-brand-primary);font-weight:600}
.pt-sidebar-body{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.pt-sidebar-panel{flex:1;min-height:0;overflow:auto;padding:10px}
.pt-sidebar-panel .pt-card{border:0;border-radius:0;background:transparent;padding:0}
.pt-sidebar-backdrop{position:absolute;inset:0;z-index:30;background:rgba(0,0,0,.36);border:0;padding:0;margin:0;cursor:pointer}
.pt-page.compact .pt-sidebar{position:absolute;top:0;right:0;bottom:0;z-index:40;width:min(86vw,var(--pt-sidebar-w,420px));max-width:none;transform:translateX(100%);transition:transform .24s ease;border-left:1px solid var(--dsw-alias-border-l1);box-shadow:-14px 0 34px rgba(0,0,0,.22)}
.pt-page.compact .pt-sidebar.open{transform:translateX(0)}
.pt-page.compact .pt-sidebar-inner{width:100%;max-width:none}
.pt-page.focus .pt-brand-sub{display:none}
.pt-sidebar-body .pt-rail{position:static;max-height:none;display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}
.pt-sidebar-body .pt-rail-card{flex:1;min-height:0;border:0;border-radius:0;background:transparent;padding:0;overflow:hidden}
.pt-sidebar-body .pt-rail-head{padding:4px 2px 8px}
.pt-sidebar-body .pt-rail-target{padding-left:2px;padding-right:2px}
.pt-sidebar-body .pt-tree{min-height:0}
.pt-sidebar-body .pt-rail-hint{display:none}
.pt-rail{position:sticky;top:8px;display:flex;flex-direction:column;min-width:0;min-height:0;max-height:calc(100vh - 24px)}
.pt-rail-card{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;padding:0;overflow:hidden;position:relative}
.pt-rail-card:hover,.pt-rail-card.over{border-color:var(--dsw-alias-border-l2)}
.pt-rail-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:11px 12px 8px;flex-wrap:wrap}
.pt-rail-title{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600;min-width:0}
.pt-count{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:18px;padding:0 6px;border-radius:99px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500}
.pt-rail-actions{display:flex;gap:4px;flex-wrap:wrap}
.pt-rail-target{display:flex;align-items:center;gap:5px;font-size:11.5px;color:var(--dsw-alias-label-secondary);padding:0 12px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0}
.pt-rail-target button{border:0;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:11.5px;cursor:pointer;padding:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:186px;text-align:left}
.pt-rail-target button:hover{text-decoration:underline}
.pt-tree{overflow:auto;padding:5px 5px 8px;min-height:120px;flex:1}
.pt-tree-empty{padding:18px 12px;font-size:12px;color:var(--dsw-alias-label-secondary);text-align:center;line-height:1.6}
.pt-folder-row{display:flex;align-items:center;gap:5px;border-radius:7px;padding:4px 6px;cursor:pointer;user-select:none;min-width:0}
.pt-folder-row:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-folder-row.target{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.pt-folder-row:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.pt-folder-toggle{flex:none;width:18px;height:18px;display:grid;place-items:center;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:0;border-radius:4px}
.pt-folder-toggle:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.pt-folder-toggle.blank{cursor:default}
.pt-folder-name{font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.pt-folder-count{font-size:10.5px;color:var(--dsw-alias-label-secondary);flex:none}
.pt-doc-row{display:flex;align-items:center;gap:6px;border-radius:7px;padding:4px 6px;cursor:pointer;user-select:none;min-width:0}
.pt-doc-row:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-doc-row.active{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.pt-doc-row:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.pt-doc-icon{flex:none;width:22px;height:22px;border-radius:5px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);display:grid;place-items:center;font-size:8.5px;font-weight:700;letter-spacing:.02em;color:var(--dsw-alias-label-secondary)}
.pt-doc-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:1px}
.pt-doc-name{font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pt-doc-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pt-doc-badge{flex:none;font-size:10px;border-radius:99px;padding:1px 6px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap;max-width:92px;overflow:hidden;text-overflow:ellipsis;line-height:1.5}
.pt-doc-badge.translated{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
.pt-doc-badge.running{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.pt-doc-badge.failed{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.pt-more{flex:none;width:22px;height:22px;border-radius:5px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:14px;line-height:1;display:grid;place-items:center;opacity:0;padding:0}
.pt-doc-row:hover .pt-more,.pt-folder-row:hover .pt-more,.pt-more:focus-visible,.pt-doc-row.active .pt-more,.pt-folder-row.target .pt-more{opacity:1}
.pt-more:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.pt-rail-hint{padding:8px 12px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary)}
.pt-rail-error{padding:12px;font-size:12px;color:var(--dsw-alias-state-error-primary);display:flex;flex-direction:column;gap:8px;line-height:1.55}
.pt-drag-overlay{position:absolute;inset:5px;border:2px dashed var(--dsw-alias-brand-primary);border-radius:9px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--dsw-alias-brand-primary);pointer-events:none;text-align:center;padding:12px;z-index:5;box-shadow:0 0 0 999px rgba(0,0,0,.06) inset}
.pt-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:14px;box-sizing:border-box}
.pt-card h3{font-size:13px;font-weight:600;margin:0 0 11px;display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.pt-card h3 .pt-card-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-muted{color:var(--dsw-alias-label-secondary);font-size:12px}
.pt-window{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:13px;padding:12px 14px 14px;box-sizing:border-box;min-width:0;min-height:0;height:100%;display:flex;flex-direction:column;overflow:hidden}
.pt-win-chrome{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.pt-win-title-wrap{min-width:0;flex:1 1 240px;display:flex;flex-direction:column;gap:3px}
.pt-win-title{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600;min-width:0}
.pt-win-title .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.pt-win-sub{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary);min-width:0}
.pt-win-sub .sep{opacity:.5}
.pt-win-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.pt-win-body{flex:1;min-height:0;display:flex;flex-direction:column;min-width:0;border-top:1px solid var(--dsw-alias-border-l1);margin-top:8px;padding-top:10px;box-sizing:border-box}
.pt-frame{width:100%;height:100%;border:0;background:#fff;border-radius:8px;display:block}
.pt-tab-body{flex:1;min-height:0;overflow:auto;padding:2px 2px 4px}
.pt-tab-body.frame{overflow:hidden;padding:0;display:flex;flex-direction:column;min-height:0;gap:8px}
.pt-tab-body.frame .pt-frame-wrap{flex:1;min-height:0;display:flex;flex-direction:column}
.pt-split{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,var(--pt-split-src,1fr)) 12px minmax(0,var(--pt-split-dst,320px));gap:8px}
.pt-split.resizing{user-select:none}
.pt-split-resizer{position:relative;cursor:col-resize;background:transparent;touch-action:none;display:flex;align-items:center;justify-content:center;border-radius:6px;min-height:0}
.pt-split-resizer::before{content:'';position:absolute;inset:8px 3px;border-radius:4px;background:var(--dsw-alias-border-l1);transition:background .15s ease}
.pt-split-resizer:hover::before,.pt-split-resizer:focus-visible::before,.pt-split-resizer.resizing::before{background:var(--dsw-alias-brand-primary)}
.pt-split-resizer:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.pt-split-grip{position:relative;z-index:1;width:5px;height:44px;border-radius:3px;background-image:radial-gradient(circle,var(--dsw-alias-label-secondary) 1.4px,transparent 1.7px);background-size:5px 9px;background-position:center;opacity:.85;pointer-events:none}
.pt-split-resizer:hover .pt-split-grip,.pt-split-resizer:focus-visible .pt-split-grip,.pt-split-resizer.resizing .pt-split-grip{background-image:radial-gradient(circle,var(--dsw-alias-brand-primary) 1.6px,transparent 1.9px)}
.pt-source-frame{width:100%;height:100%;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:#fff;display:block}
.pt-translate-pane{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:20px 16px;text-align:center;overflow:auto;min-height:0}
.pt-pane-icon{width:46px;height:46px;border-radius:13px;display:grid;place-items:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);flex:none}
.pt-pane-icon.ok{color:var(--dsw-alias-state-success-primary)}
.pt-pane-icon.err{color:var(--dsw-alias-state-error-primary)}
.pt-pane-title{font-size:15px;font-weight:600;margin:0}
.pt-pane-hint{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6;max-width:270px;margin:0}
.pt-pane-actions{display:flex;flex-direction:column;gap:7px;width:100%;max-width:230px}
.pt-slim{display:flex;flex-direction:column;gap:5px;margin-bottom:9px;flex:none}
.pt-slim-top{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:var(--dsw-alias-label-secondary);min-width:0}
.pt-slim-msg{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.pt-slim .pt-bar{height:4px;margin:0;border-radius:99px}
.pt-bar{height:6px;border-radius:99px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.pt-bar > i{display:block;height:100%;background:var(--dsw-alias-brand-primary);transition:width .35s ease}
.pt-job-center{flex:1;display:flex;align-items:center;justify-content:center;padding:20px;min-height:0;overflow:auto}
.pt-job-center .pt-card{width:100%;max-width:560px}
.pt-win-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:11px;border:1.5px dashed var(--dsw-alias-border-l2);border-radius:12px;padding:30px;text-align:center;cursor:pointer;min-height:0}
.pt-win-empty:hover,.pt-win-empty.over{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}
.pt-win-empty h3{font-size:18px;margin:0;font-weight:650}
.pt-win-empty p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12.5px;max-width:440px;line-height:1.6}
.pt-field{margin-top:11px}
.pt-field label{display:block;font-size:12px;color:var(--dsw-alias-label-secondary);margin-bottom:5px}
.pt-select,.pt-input{width:100%;box-sizing:border-box;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:7px;padding:7px 9px;font:inherit;font-size:13px}
.pt-select:focus,.pt-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.pt-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:7px 12px;font:inherit;font-size:12.5px;cursor:pointer;text-decoration:none;white-space:nowrap}
.pt-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-btn:disabled{opacity:.48;cursor:not-allowed}
.pt-btn.primary{background:#1f6feb !important;border-color:#1f6feb !important;color:#fff !important;font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.18)}
.pt-btn.primary:hover:not(:disabled){background:#185ec8 !important;filter:none}
.pt-btn.active{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}
.pt-btn.danger{color:var(--dsw-alias-state-error-primary)}
.pt-btn.ghost{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary)}
.pt-btn.ghost:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.pt-btn.small{padding:4px 8px;font-size:11.5px;border-radius:7px}
.pt-actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:12px}
.pt-tabs{flex:none;display:flex;gap:3px;border-bottom:1px solid var(--dsw-alias-border-l1);margin:8px 0 0;flex-wrap:wrap;align-items:center}
.pt-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:7px 11px;font:inherit;font-size:12.5px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px}
.pt-tab:hover{color:var(--dsw-alias-label-primary)}
.pt-tab.active{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
.pt-tab .n{font-size:10.5px;color:var(--dsw-alias-label-secondary);margin-left:3px}
.pt-note{border:1px solid var(--dsw-alias-border-l1);border-left:3px solid var(--dsw-alias-brand-primary);border-radius:6px;background:var(--dsw-alias-bg-layer-2);padding:9px 11px;font-size:12.5px;color:var(--dsw-alias-label-secondary);margin:0 0 12px;line-height:1.6}
.pt-note.warn{border-left-color:var(--dsw-alias-state-warn-primary)}
.pt-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px;margin:0 0 13px}
.pt-stat{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:9px 11px;background:var(--dsw-alias-bg-base);min-width:0}
.pt-stat b{display:block;font-size:18px;font-weight:650;line-height:1.15}
.pt-stat span{font-size:11px;color:var(--dsw-alias-label-secondary)}
.pt-table-wrap{overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:9px}
.pt-table{width:100%;border-collapse:collapse;font-size:12.5px}
.pt-table th,.pt-table td{text-align:left;padding:7px 9px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:top}
.pt-table th{font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);position:sticky;top:0}
.pt-table tr:last-child td{border-bottom:0}
.pt-table a{color:var(--dsw-alias-brand-primary);text-decoration:none;word-break:break-all}
.pt-table a:hover{text-decoration:underline}
.pt-badge{display:inline-flex;align-items:center;border-radius:99px;padding:2px 7px;font-size:10.5px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.pt-badge.blocked{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.pt-badge.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
button.pt-badge{font:inherit;font-size:10.5px;background:transparent;cursor:pointer;color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
button.pt-badge:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-quality-pane{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-left:3px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);padding:10px 12px;margin:10px 0 0;font-size:12.5px;line-height:1.6}
.pt-quality-pane.warn{border-left-color:var(--dsw-alias-state-warn-primary)}
.pt-quality-pane.blocked{border-left-color:var(--dsw-alias-state-error-primary)}
.pt-quality-pane.passed{border-left-color:var(--dsw-alias-state-success-primary)}
.pt-quality-pane b{font-size:13px}
.pt-quality-pane.blocked b{color:var(--dsw-alias-state-error-primary)}
.pt-quality-pane.warn b{color:var(--dsw-alias-state-warn-primary)}
.pt-quality-pane.passed b{color:var(--dsw-alias-state-success-primary)}
.pt-quality-pane p{margin:0;color:var(--dsw-alias-label-secondary);word-break:break-word}
.pt-quality-meta{display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.pt-quality-list{margin:4px 0 0;padding-left:18px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.55}
.pt-src{font-size:12px}
.pt-src summary{cursor:pointer;color:var(--dsw-alias-brand-primary);font-size:11.5px}
.pt-src ul{margin:4px 0 0;padding-left:16px;display:flex;flex-direction:column;gap:3px}
.pt-src li{line-height:1.5}
.pt-files{display:flex;flex-direction:column;gap:8px}
.pt-file-row{display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:9px 11px;background:var(--dsw-alias-bg-base);min-width:0}
.pt-file-row > div{min-width:0}
.pt-file-row b{font-size:12.5px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-file-row span{font-size:11px;color:var(--dsw-alias-label-secondary)}
.pt-history{display:flex;flex-direction:column;gap:2px;max-height:250px;overflow:auto}
.pt-history .pt-history-row{display:flex;align-items:center;gap:2px;min-width:0;border-radius:6px}
.pt-history button{display:flex;align-items:center;justify-content:space-between;gap:8px;border:0;background:transparent;color:inherit;padding:5px 6px;border-radius:6px;cursor:pointer;font:inherit;text-align:left;min-width:0}
.pt-history button:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-history .pt-history-open{flex:1;min-width:0}
.pt-history .pt-history-del{flex:none;display:grid;place-items:center;padding:4px;color:var(--dsw-alias-label-secondary);border-radius:6px}
.pt-history .pt-history-del:hover{color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-base)}
.pt-history .hn{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;display:flex;align-items:center;gap:6px}
.pt-history .hs{font-size:10.5px;color:var(--dsw-alias-label-secondary);flex:none}
.pt-history .hs.error{color:var(--dsw-alias-state-error-primary)}
.pt-empty{padding:24px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12.5px;border:1px dashed var(--dsw-alias-border-l1);border-radius:10px}
.pt-logs{margin-top:11px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}
.pt-logs summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary)}
.pt-logs pre{max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);border-radius:7px;padding:9px;margin:7px 0 0}
.pt-menu{position:fixed;z-index:1000;min-width:218px;max-width:284px;max-height:min(72vh,460px);overflow:auto;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;box-shadow:0 12px 34px rgba(0,0,0,.26);padding:5px;box-sizing:border-box}
.pt-menu-head{padding:6px 9px;font-size:11px;color:var(--dsw-alias-label-secondary);border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-menu-item{display:flex;align-items:center;gap:9px;width:100%;border:0;background:transparent;color:inherit;font:inherit;font-size:12.5px;text-align:left;padding:7px 9px;border-radius:6px;cursor:pointer;min-width:0}
.pt-menu-item:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.pt-menu-item:disabled{opacity:.42;cursor:not-allowed}
.pt-menu-item.danger{color:var(--dsw-alias-state-error-primary)}
.pt-menu-item .ico{flex:none;display:grid;place-items:center;color:var(--dsw-alias-label-secondary)}
.pt-menu-item.danger .ico{color:inherit}
.pt-menu-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-menu-sep{height:1px;background:var(--dsw-alias-border-l1);margin:4px 6px}
.pt-overlay{position:fixed;inset:0;z-index:1100;background:rgba(0,0,0,.42);display:flex;align-items:center;justify-content:center;padding:18px;box-sizing:border-box}
.pt-modal{width:min(480px,100%);max-height:min(84vh,660px);display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.32);overflow:hidden}
.pt-modal.wide{width:min(640px,100%)}
.pt-modal-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.pt-modal-head h3{font-size:15px;font-weight:600;margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-modal-body{padding:15px 16px;overflow:auto;font-size:13px;min-height:0}
.pt-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:11px 16px;border-top:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap}
.pt-modal-note{font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);border-radius:7px;padding:8px 10px;margin:0 0 12px;line-height:1.6}
.pt-radio-list{display:flex;flex-direction:column;gap:2px;max-height:300px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:5px;background:var(--dsw-alias-bg-base)}
.pt-radio{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer;font-size:12.5px;min-width:0}
.pt-radio:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-radio input{margin:0;flex:none}
.pt-radio span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-import-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 5px;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0}
.pt-import-row:last-child{border-bottom:0}
.pt-import-main{min-width:0;flex:1}
.pt-import-name{font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-import-path{font-size:10.5px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.pt-loading{padding:20px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12.5px}
.pt-toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:1200;max-width:min(540px,calc(100vw - 32px));background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.28);padding:9px 14px;font-size:12.5px;display:flex;align-items:center;gap:8px;box-sizing:border-box}
.pt-toast.ok{border-color:var(--dsw-alias-state-success-primary)}
.pt-toast.err{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.pt-toast span{min-width:0;word-break:break-word}
/* Skill dock (console sidebar bookmark) */
.pt-skill-dock{display:flex;flex-direction:column;gap:8px;min-height:0;flex:1}
.pt-skill-toolbar{display:flex;gap:5px;flex-wrap:wrap}
.pt-skill-status{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-height:16px}
.pt-skill-list{flex:none;max-height:32%;overflow:auto;display:flex;flex-direction:column;gap:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:4px;background:var(--dsw-alias-bg-base)}
.pt-skill-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;cursor:pointer;min-width:0}
.pt-skill-row:hover{background:var(--dsw-alias-bg-layer-2)}
.pt-skill-row.active{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.pt-skill-row.off .pt-skill-name{color:var(--dsw-alias-label-secondary)}
.pt-scope-badge{flex:none;font-size:9.5px;border-radius:4px;padding:1px 5px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);white-space:nowrap}
.pt-scope-badge.base{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.pt-scope-badge.workflow{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.pt-skill-main{flex:1;min-width:0;display:flex;flex-direction:column}
.pt-skill-name{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-skill-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-skill-builtin{flex:none;font-size:9.5px;border-radius:4px;padding:1px 4px;border:1px solid var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.pt-skill-toggle{flex:none;margin:0}
.pt-skill-editor{flex:none;display:flex;flex-direction:column;gap:2px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px}
.pt-skill-editor .pt-field{margin-top:4px}
.pt-skill-editor-empty{font-size:12px;padding:6px 2px}
.pt-skill-enabled{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);margin:2px 0 4px}
.pt-skill-enabled input{margin:0}
.pt-skill-content{resize:vertical;min-height:110px;font-family:ui-monospace,monospace;font-size:11.5px;line-height:1.45}
.pt-skill-preview{flex:none;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px;display:flex;flex-direction:column;gap:5px;max-height:34%;overflow:auto}
.pt-skill-preview-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.pt-skill-preview-title{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.pt-skill-preview-mode{width:auto;max-width:130px;padding:3px 6px;font-size:11.5px}
.pt-skill-preview-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.pt-skill-preview-warn{font-size:10.5px;color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:4px 7px}
.pt-skill-preview-text{margin:0;padding:6px 8px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:7px;font-size:10.5px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere;max-height:170px;overflow:auto}
.pt-skill-preview-empty{font-size:11px;color:var(--dsw-alias-label-secondary)}
/* PT-08 §5: multi-select preview selection (workflow skills) */
.pt-skill-pickbar{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.pt-skill-pick-title{flex:none;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.pt-skill-pick-summary{flex:1 1 100%;font-size:10.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-height:14px}
.pt-skill-pickbar .pt-btn.small{padding:2px 7px;font-size:10.5px;border-radius:6px}
.pt-skill-pick-empty{font-size:10.5px;color:var(--dsw-alias-label-secondary)}
.pt-skill-pick{flex:none;margin:0;width:12px;height:12px;cursor:pointer}
.pt-skill-pick-space{flex:none;width:12px;height:12px}
.pt-skill-row .pt-skill-pick{cursor:pointer}
.pt-skill-row.off .pt-skill-pick{cursor:default}
/* ---- Environment panel: dependency self-check and guided install ---- */
.pt-env{display:flex;flex-direction:column;gap:10px;padding:2px}
.pt-env-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.pt-env-title{font-weight:650;font-size:13px}
.pt-env-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-top:2px}
.pt-env-status{border-radius:8px;padding:8px 10px;font-size:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.pt-env-status.tone-ok{border-color:var(--dsw-alias-state-success-primary)}
.pt-env-status.tone-warn{border-color:var(--dsw-alias-state-warn-primary)}
.pt-env-status.tone-err{border-color:var(--dsw-alias-state-error-primary)}
.pt-env-item{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:3px;background:var(--dsw-alias-bg-layer-1)}
.pt-env-item.missing{border-color:var(--dsw-alias-state-warn-primary)}
.pt-env-item-row{display:flex;align-items:center;gap:8px;justify-content:space-between}
.pt-env-item-name{font-size:12.5px;font-weight:600;display:flex;align-items:center;gap:6px;min-width:0}
.pt-env-item-meta{font-size:11px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.pt-env-item-why{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.pt-env-hint{font-size:11.5px;line-height:1.5;border-radius:7px;padding:6px 8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.pt-env-badge{font-size:10.5px;border-radius:999px;padding:1px 7px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.pt-env-badge.ok{color:var(--dsw-alias-state-success-primary)}
.pt-env-badge.missing{color:var(--dsw-alias-state-warn-primary);border-color:currentColor}
.pt-env-form{display:grid;gap:7px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:9px 10px;background:var(--dsw-alias-bg-layer-1)}
.pt-env-field{display:grid;gap:3px}
.pt-env-field > span{font-size:11px;color:var(--dsw-alias-label-secondary)}
.pt-env-field input,.pt-env-field select{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;padding:5px 7px;font-size:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.pt-env-actions{display:flex;gap:6px;flex-wrap:wrap}
.pt-env-steps{display:grid;gap:4px}
.pt-env-step{display:flex;gap:6px;align-items:flex-start;font-size:11.5px}
.pt-env-step .pt-env-dot{width:7px;height:7px;border-radius:50%;margin-top:4px;flex:none;background:var(--dsw-alias-state-idle-primary)}
.pt-env-step.running .pt-env-dot{background:var(--dsw-alias-brand-primary)}
.pt-env-step.ok .pt-env-dot{background:var(--dsw-alias-state-success-primary)}
.pt-env-step.failed .pt-env-dot{background:var(--dsw-alias-state-error-primary)}
.pt-env-log{max-height:180px;overflow:auto;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 8px;font:11px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;word-break:break-all;margin:0}
.pt-env-banner{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);background:transparent;border-radius:999px;padding:3px 9px;font-size:11.5px;cursor:pointer}
.pt-env-banner:hover{background:var(--dsw-alias-bg-layer-2)}
/* ---- PT-16 §4.4: model settings panel (translation / notes / API keys) ---- */
.pt-models{display:flex;flex-direction:column;gap:10px;padding:2px}
.pt-models-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.pt-models-title{font-weight:650;font-size:13px;display:flex;align-items:center;gap:5px;min-width:0}
.pt-models-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.pt-models-section{display:flex;flex-direction:column;gap:7px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:9px 10px;background:var(--dsw-alias-bg-layer-1)}
.pt-models-section h4{margin:0;font-size:12.5px;font-weight:650;display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
.pt-models-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.pt-models-item{display:grid;gap:3px;min-width:0}
.pt-models-item > span,.pt-models-item > label{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-models-item select,.pt-models-item input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;padding:5px 7px;font:inherit;font-size:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.pt-models-item select:focus,.pt-models-item input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.pt-models-item input[type=number]{font-variant-numeric:tabular-nums}
.pt-models-budget-row{display:flex;align-items:center;gap:6px;min-width:0}
.pt-models-budget-row input[type=number]{flex:1 1 auto;min-width:0}
.pt-models-budget-row input[type=number]:disabled{opacity:.55;cursor:not-allowed}
.pt-models-check{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;cursor:pointer;flex:0 0 auto}
.pt-models-item input[type=checkbox]{width:auto;padding:0;border-radius:3px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.pt-models-preset-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pt-models-hint{font-size:10.5px;color:var(--dsw-alias-label-secondary);line-height:1.5;overflow-wrap:anywhere}
.pt-models-hint.warn{color:var(--dsw-alias-state-warn-primary)}
.pt-models-subhead{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);margin-top:2px}
.pt-models-muted{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.pt-models-badge{display:inline-flex;align-items:center;border-radius:999px;padding:1px 7px;font-size:10.5px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap;font-weight:500}
.pt-models-badge.ok{color:var(--dsw-alias-state-success-primary);border-color:currentColor}
.pt-models-badge.warn{color:var(--dsw-alias-state-warn-primary);border-color:currentColor}
.pt-models-badge.err{color:var(--dsw-alias-state-error-primary);border-color:currentColor}
.pt-models-badge.muted{color:var(--dsw-alias-label-secondary)}
.pt-models-badge.dirty{color:var(--dsw-alias-state-warn-primary);border-color:currentColor}
.pt-models-error{border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;padding:7px 9px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-1);overflow-wrap:anywhere}
.pt-models-errors{margin:4px 0 0;padding-left:17px;display:flex;flex-direction:column;gap:2px}
.pt-models-notice{border:1px solid var(--dsw-alias-state-success-primary);border-radius:8px;padding:7px 9px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-bg-layer-1)}
.pt-models-actions{display:flex;gap:6px;flex-wrap:wrap}
.pt-models-stage{display:flex;flex-direction:column;gap:6px;border-top:1px dashed var(--dsw-alias-border-l1);padding-top:7px}
.pt-models-stage-toggle{display:inline-flex;align-items:center;gap:4px;border:0;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:11.5px;padding:0;cursor:pointer;text-align:left}
.pt-models-stage-toggle:hover{text-decoration:underline}
.pt-models-key-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.pt-models-key-row input{flex:1 1 150px;min-width:0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;padding:5px 7px;font:inherit;font-size:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.pt-models-key-row input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
@media (max-width:1200px){
  .pt-brand-sub{display:none}
  .pt-topbar{gap:8px}
  .pt-top-right{gap:5px}
}
@media (max-width:1000px){
  .pt-main-view{padding:10px}
}
@media (max-width:820px){
  .pt-main-view{padding:8px}
  .pt-split{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;gap:8px}
  .pt-split-resizer{display:none}
  .pt-translate-pane{min-height:130px;justify-content:flex-start}
  .pt-top-right .pt-pill{display:none}
  .pt-win-actions .pt-btn{padding:4px 6px;font-size:11px}
}
`;

    const DICT = {
      'zh-CN': {
        panelLabel: '论文翻译',
        appTitle: '论文工作台',
        appSubtitle: '素材库、论文视窗与翻译队列：阅读与翻译解耦，互不阻塞。',
        langToggle: 'EN',
        engine: '引擎',
        ready: '就绪',
        unavailable: '不可用',
        docsPill: '文献',
        translatedPill: '已译',
        runningPill: '翻译中',
        focus: '专注视窗',
        exitFocus: '退出专注',
        dismiss: '知道了',
        loading: '加载中…',
        refresh: '刷新',
        library: '素材库',
        upload: '上传',
        uploading: '上传中…',
        newFolder: '新建文件夹',
        importWorkspace: '导入工作区 PDF',
        uploadTo: '上传到',
        rootFolder: '根目录',
        dropToUpload: '松开以上传到',
        pdfOnly: '仅支持 PDF / DOCX 文件',
        libraryEmpty: '素材库还是空的：上传 PDF，或导入工作区里已有的 PDF。',
        railHint: '右键论文：翻译 / 随笔 / 移除',
        expand: '展开',
        collapse: '折叠',
        moreActions: '更多操作',
        statusTranslated: '已翻译',
        statusRunning: '翻译中',
        statusFailed: '失败',
        statusUntranslated: '未翻译',
        openWindow: '打开论文视窗',
        openCompare: '在对照视窗打开',
        compareDisabledHint: '译文完成且质量检查通过后可在对照视窗打开',
        translateThis: '翻译这篇',
        translating: '翻译中…',
        writeNotes: '写随笔',
        notesDisabledHint: '翻译完成后可写随笔',
        rename: '重命名',
        move: '移动到文件夹',
        remove: '从素材库移除',
        newSubfolder: '新建子文件夹',
        deleteFolder: '删除文件夹',
        windowTitle: '论文视窗',
        windowEmptyTitle: '拖入 PDF/DOCX 或从素材库打开',
        windowEmptyHint: '支持 PDF / DOCX 上传；阅读与翻译相互独立，素材库里的论文随时可以打开。',
        uploadPdf: '上传文件',
        source: '源论文',
        translationPane: '译文',
        untranslatedTitle: '尚未翻译',
        untranslatedHint: '翻译后会在这里自动显示对照译文；也可以右键素材库中的论文翻译或写随笔。',
        runningTitle: '正在翻译',
        runningHint: '翻译进行中只显示进度；完成并通过质量检查后，视窗才会自动切换为对照阅读。',
        failedTitle: '翻译失败',
        retry: '重试',
        cancel: '取消任务',
        cancelled: '已取消',
        deleteJob: '删除任务',
        deleteJobTitle: '删除任务记录？',
        deleteJobBody: '将删除该任务的历史记录与任务目录（含输出文件）。已聚合到文档工作文件夹中的成稿保留，文档本身不会被移除。',
        deleteJobAction: '删除任务',
        deleteJobHint: '只删除历史记录与任务目录；文档工作文件夹中的成稿保留。',
        deleteJobRunningHint: '运行中的任务请先取消，再删除。',
        jobDeleted: '任务已删除',
        tabView: '视窗',
        tabPreview: '预览',
        tabGlossary: '术语',
        tabFiles: '文件',
        compare: '对照',
        compareHint: '对照开关：打开后，译文完成且质量检查通过时视窗才使用对照阅读；左右两栏保留原文结构、各自独立滚动；悬停某句时两侧同时标记对应句，不做空间对齐/自动滚动。',
        qualityBlocked: '质量未通过',
        qualityWarn: '质量问题',
        qualityPassed: '质量通过',
        qualityBlockedTitle: '质量检查未通过，阅读器暂不打开',
        qualityWarnTitle: '存在质量问题（译文仍可阅读）',
        qualityBlockedHint: '确定性检查（公式可解析、未翻译率、LaTeX 残留）未通过；请重新翻译后重试。',
        qualityChecked: '检查项',
        qualityIssues: '问题',
        qualitySummary: '质量问题摘要',
        qualityReason: '原因',
        qualityVision: '视觉 QA',
        retryTranslate: '重新翻译',
        retryUnavailableHint: '历史任务无法直接重新翻译；请在素材库中打开该论文后重试。',
        translatedBlocks: '已翻译块',
        translate: '翻译这篇',
        starting: '创建任务…',
        windowUpdated: '翻译完成，视窗已更新',
        openWorkbench: '工作台窗口',
        windowOpened: '已打开独立工作台窗口',
        windowFallback: '弹窗被拦截，已在页面内打开（回退）',
        windowUnavailable: '无法确定本地服务地址，已回退到页面内视窗',
        windowLaunchFailed: '无法打开工作台窗口（启动凭证申请失败），已保留页面内视窗',
        legacyViewer: '论文视窗',
        sidebar: '侧栏',
        sidebarResize: '拖动调整宽度，双击恢复默认',
        sidebarCollapse: '收起侧栏',
        splitResize: '拖动调整原文/译文宽度，双击复位',
        readAnyway: '仍然阅读译文（质量警告）',
        openWorkbenchWindow: '在工作台窗口打开',
        duplicateJob: '该论文已在翻译中，已选中现有任务',
        skillsDockTitle: '技能坞',
        skillNew: '新建技能',
        skillRefresh: '刷新',
        skillRestore: '恢复内置',
        skillEmpty: '技能库为空；点「新建技能」或「恢复内置」。',
        skillApiMissing: '技能 API 不可用（Host 可能尚未重载）。',
        skillLoadFailed: '技能加载失败',
        skillSelectHint: '选择一个技能进行编辑，或点「新建技能」。',
        skillTitleLabel: '标题',
        skillDescLabel: '描述',
        skillScopeLabel: '类型',
        skillContentLabel: '技能正文',
        skillEnabledLabel: '启用',
        skillSave: '保存',
        skillSaved: '技能已保存',
        skillDeleted: '技能已删除',
        skillDelete: '删除',
        skillConfirmDelete: '确定删除该技能？此操作不可恢复。',
        skillRestored: '已恢复内置技能',
        skillRestoreNone: '没有缺失的内置技能',
        skillBuiltin: '内置',
        skillIdLabel: 'id',
        skillScopeBase: '基础（base · 两种模式都注入）',
        skillScopeWorkflow: '流程（workflow · 仅代码模式注入）',
        skillPreview: '注入预览',
        skillPreviewChat: '对话模式',
        skillPreviewCode: '代码模式',
        skillPreviewRun: '预览注入',
        skillPreviewEmpty: '该模式没有可注入技能。',
        skillPreviewInjected: '已注入',
        skillPreviewChars: '字符',
        skillPreviewUnlimited: '无上限',
        skillPreviewSkills: '技能',
        skillPreviewSelection: '选择',
        skillPreviewSelAuto: '自动（全部）',
        skillPreviewSelNone: '不注入 workflow',
        skillPreviewSelCount: '已选 {n} 个',
        skillPreviewFallback: '显式选择预览失败，已回退为旧版「全部」预览；当前 Host 可能尚不支持多选选择。',
        skillInjectLabel: '注入选择',
        skillPickAll: '全选',
        skillPickClear: '清空',
        skillPickAuto: '自动（全部）',
        skillPickSummaryAuto: '全部（自动）',
        skillPickSummaryNone: '不注入 workflow',
        skillPickSummaryCount: '已选 {n} 个',
        skillPickRowLabel: '选择注入',
        skillPickBaseAlways: 'base 技能在两种模式都注入，无需选择',
        skillPickDisabledHint: '技能未启用，不会注入',
        skillPickEmpty: '没有已启用的 workflow 技能可选；可用「新建技能」或「恢复内置」。',
        skillRequiredTitle: '请填写标题（1–120 字符）',
        skillRequiredContent: '请填写技能正文（1–200000 字符）',
        settings: '设置',
        settingsTitle: '工作文件夹设置',
        docsRootLabel: '文档工作文件夹（docsRoot）',
        docsRootHint: '仅影响之后新上传/导入的文档；已有文档保留各自工作文件夹。路径必须在工作区内，且不能与 jobs/uploads/library/files 重叠。',
        docsRootDefault: '默认位置',
        settingsSaved: '工作文件夹设置已保存',
        deleteWorkspace: '删除工作文件夹',
        deleteWorkspaceHint: '仅删除该文档的 workspace 文件夹，原论文文件与素材库登记不受影响',
        workspaceMissingHint: '该文档尚无工作文件夹',
        deleteWorkspaceTitle: '删除工作文件夹？',
        deleteWorkspaceBody: '将物理删除该文档的 workspace 文件夹（随笔/证据/输出等）。工作区原论文文件与素材库登记不会被删除。',
        deleteWorkspaceAction: '删除工作文件夹',
        workspaceDeleted: '工作文件夹已删除',
        notesHint: '随笔已打开：在阅读工作台右侧栏记录。',
        reader: '阅读工作台',
        readerHint: '阅读工作台：一个“对照”按钮切换单栏/并排；两栏各自独立滚动、保留原文结构与排版，悬停时两侧同时标记对应句；原文/译文可独立缩放；右键即可添加随笔。',
        noPreview: '预览尚未生成。',
        jobNoDoc: '该历史任务没有关联素材库文档；完成并通过质量检查后可直接阅读。',
        jobNotReady: '翻译尚未就绪',
        jobFailed: '任务失败',
        historyJob: '历史任务',
        logs: '运行日志',
        progress: '翻译进度',
        phaseQueued: '排队中',
        phaseExtract: '提取',
        phaseGlossary: '术语校验',
        phaseTranslate: '翻译',
        phaseInline: '行内公式',
        phaseEquation: '公式重建',
        phaseRender: '排版',
        phaseQa: '质量检查',
        phaseDone: '完成',
        phaseFailed: '失败',
        preview: '译文预览',
        glossary: '术语表',
        downloads: '下载',
        extraction: '提取信息',
        term: '术语',
        translation: '译名',
        glossaryDomain: '领域',
        glossaryDefinition: '定义/性质',
        glossaryUsage: '常用方向',
        glossarySources: '来源',
        glossarySourceCount: '条',
        note: '备注',
        noGlossary: '本任务没有生成术语表。',
        verified: '已确认',
        pages: '页数',
        figures: '图表',
        tables: '表格',
        equations: '公式',
        blocks: '文本块',
        warnings: '警告',
        fallbackNote: 'Python 排版器失败，已使用内置回退排版；公式以图片形式保证可见。',
        assetNote: '图表使用 PDF 原件裁切（assets/locked，按 asset_index 固定），不重排表格；PDF 由 headless Chromium + KaTeX 重建排版后打印。',
        deleteHint: '任务文件保存在工作区 .dsh-paper-translator/jobs 下。',
        downloadHtml: '下载 HTML',
        downloadPdf: '下载 PDF',
        downloadMd: '下载 Markdown',
        downloadGlossary: '下载术语 JSON',
        downloadManifest: '下载图表索引',
        download: '下载',
        fileHtmlDesc: 'KaTeX · 图表 · 术语表',
        filePdfDesc: 'A4 · 公式/图表嵌入',
        fileTranslationsDesc: '术语、译文与联网证据',
        fileManifestDesc: '原件裁切索引、方向、旋转、sha256',
        fileExtractionDesc: 'PDF 提取的文本块、公式、图表坐标',
        refreshPreview: '刷新预览',
        options: '翻译选项',
        targetDoc: '当前论文',
        noTarget: '尚未选中文档',
        noTargetHint: '在素材库中打开一篇论文后即可开始翻译。',
        targetLang: '目标语言',
        glossarySize: '术语数量',
        glossarySizeAuto: '自动（模型决定）',
        glossarySizeHint: '自动时由模型决定术语数量；显式值 4–64 仅作软上限。',
        start: '开始翻译',
        selectFirst: '请先在素材库选择要翻译的论文。',
        jobCreated: '任务已创建。',
        queue: '任务与队列',
        currentJob: '当前任务',
        noCurrentJob: '当前没有运行中的任务。',
        history: '最近任务',
        noHistory: '还没有任务。',
        open: '打开',
        newFolderTitle: '新建文件夹',
        folderName: '文件夹名称',
        parentFolder: '位置',
        create: '创建',
        renameDocTitle: '重命名论文',
        renameFolderTitle: '重命名文件夹',
        nameLabel: '名称',
        save: '保存',
        moveTitle: '移动到文件夹',
        moveHint: '选择目标文件夹；根目录表示素材库顶层。',
        moveAction: '移动',
        removeTitle: '从素材库移除',
        removeBody: '只移除素材库登记，不会删除工作区原文件。',
        removeAction: '移除',
        deleteFolderTitle: '删除文件夹',
        deleteFolderBody: '文件夹及其中的文档登记都会被移除；不会删除工作区原文件。',
        deleteAction: '删除',
        importTitle: '导入工作区 PDF',
        importHint: '选择工作区中已有的 PDF 登记到素材库（不复制文件）。',
        importAction: '导入',
        importing: '导入中…',
        noPdfs: '工作区里还没有 PDF。',
        close: '关闭',
        cancelBtn: '取消',
        uploaded: '已上传',
        imported: '已导入',
        moved: '已移动',
        renamed: '已重命名',
        removed: '已移除',
        folderCreated: '文件夹已创建',
        folderDeleted: '文件夹已删除',
        apiMissing: '素材库接口暂不可用：Host 可能尚未重载。',
        docGone: '该文档已从素材库移除。',
        alreadyTranslated: '已有译文',
        uploadFailed: '上传失败',
        importFailed: '导入失败',
        actionFailed: '操作失败',
        dropHint: '支持 PDF / DOCX，文件会保存到素材库',
        completed: '完成',
        running: '进行中',
        queued: '排队中',
        failed: '失败',
        errorTitle: '出错了',
        tokenHint: '认证失败；同源请求会自动使用当前 Harness 会话。请刷新页面后重试。',
      },
      en: {
        panelLabel: 'Paper Translator',
        appTitle: 'Paper Workspace',
        appSubtitle: 'Library, paper viewer and translation queue: reading and translation are decoupled and never block each other.',
        langToggle: '中文',
        engine: 'Engine',
        ready: 'ready',
        unavailable: 'unavailable',
        docsPill: 'papers',
        translatedPill: 'translated',
        runningPill: 'translating',
        focus: 'Focus viewer',
        exitFocus: 'Exit focus',
        dismiss: 'Dismiss',
        loading: 'Loading…',
        refresh: 'Refresh',
        library: 'Library',
        upload: 'Upload',
        uploading: 'Uploading…',
        newFolder: 'New folder',
        importWorkspace: 'Import workspace PDF',
        uploadTo: 'Upload to',
        rootFolder: 'library root',
        dropToUpload: 'Drop to upload to',
        pdfOnly: 'Only PDF / DOCX files are supported',
        libraryEmpty: 'The library is empty: upload a PDF or import one from the workspace.',
        railHint: 'Right-click a paper: translate / notes / remove',
        expand: 'Expand',
        collapse: 'Collapse',
        moreActions: 'More actions',
        statusTranslated: 'translated',
        statusRunning: 'translating',
        statusFailed: 'failed',
        statusUntranslated: 'untranslated',
        openWindow: 'Open in paper viewer',
        openCompare: 'Open in bilingual reader',
        compareDisabledHint: 'The bilingual reader opens after the translation completes and passes the quality gate',
        translateThis: 'Translate this paper',
        translating: 'Translating…',
        writeNotes: 'Write notes',
        notesDisabledHint: 'Notes become available after translation',
        rename: 'Rename',
        move: 'Move to folder',
        remove: 'Remove from library',
        newSubfolder: 'New subfolder',
        deleteFolder: 'Delete folder',
        windowTitle: 'Paper viewer',
        windowEmptyTitle: 'Drop a PDF/DOCX or open one from the library',
        windowEmptyHint: 'PDF/DOCX upload supported; reading and translation are independent, so any library paper can be opened at any time.',
        uploadPdf: 'Upload file',
        source: 'Source paper',
        translationPane: 'Translation',
        untranslatedTitle: 'Not translated yet',
        untranslatedHint: 'The bilingual translation appears here after translation; you can also right-click a library paper to translate it or write notes.',
        runningTitle: 'Translating',
        runningHint: 'A running translation shows progress only; the viewer switches to the bilingual reader after it completes and passes the quality gate.',
        failedTitle: 'Translation failed',
        retry: 'Retry',
        cancel: 'Cancel job',
        cancelled: 'cancelled',
        deleteJob: 'Delete job',
        deleteJobTitle: 'Delete this job record?',
        deleteJobBody: 'Deletes the job history record and its job folder (including output files). Outputs already aggregated into the document workspace are kept, and the document itself is not removed.',
        deleteJobAction: 'Delete job',
        deleteJobHint: 'Only the history record and job folder are deleted; outputs in the document workspace are kept.',
        deleteJobRunningHint: 'Cancel a running job before deleting it.',
        jobDeleted: 'Job deleted',
        tabView: 'Viewer',
        tabPreview: 'Preview',
        tabGlossary: 'Glossary',
        tabFiles: 'Files',
        compare: 'Bilingual',
        compareHint: 'Bilingual toggle: when on, the viewer uses the bilingual reader only after the translation completes and passes the quality gate; the two panes keep the original paper structure and scroll independently, and hovering a sentence marks its counterpart on both sides (no spatial alignment, no auto-scroll).',
        qualityBlocked: 'Quality check failed',
        qualityWarn: 'Quality issues',
        qualityPassed: 'Quality passed',
        qualityBlockedTitle: 'Quality check failed; the reader stays closed',
        qualityWarnTitle: 'Quality issues detected (the translation stays readable)',
        qualityBlockedHint: 'Deterministic checks (formulas parse, untranslated rate, residual LaTeX) failed; translate again and retry.',
        qualityChecked: 'Checks',
        qualityIssues: 'Issues',
        qualitySummary: 'Quality issue summary',
        qualityReason: 'Reason',
        qualityVision: 'Visual QA',
        retryTranslate: 'Translate again',
        retryUnavailableHint: 'Historical jobs cannot be re-translated directly; open the paper from the library and retry.',
        translatedBlocks: 'Translated blocks',
        translate: 'Translate this paper',
        starting: 'Creating job…',
        windowUpdated: 'Translation finished; the viewer was updated.',
        openWorkbench: 'Workbench window',
        windowOpened: 'Opened the standalone workbench window.',
        windowFallback: 'Popup blocked; opened the in-page viewer instead.',
        windowUnavailable: 'Could not resolve the local service origin; used the in-page viewer.',
        windowLaunchFailed: 'Could not open the workbench window (launch credential request failed); kept the in-page viewer.',
        legacyViewer: 'Paper viewer',
        sidebar: 'Sidebar',
        sidebarResize: 'Drag to resize · double-click to reset',
        sidebarCollapse: 'Collapse sidebar',
        splitResize: 'Drag to resize source/translation panes · double-click to reset',
        readAnyway: 'Read anyway (quality warning)',
        openWorkbenchWindow: 'Open in workbench window',
        duplicateJob: 'This paper is already being translated; selected the running job',
        skillsDockTitle: 'Skill dock',
        skillNew: 'New skill',
        skillRefresh: 'Refresh',
        skillRestore: 'Restore built-ins',
        skillEmpty: 'The skill library is empty; use “New skill” or “Restore built-ins”.',
        skillApiMissing: 'The skills API is unavailable (the host may not have been reloaded yet).',
        skillLoadFailed: 'Failed to load skills',
        skillSelectHint: 'Select a skill to edit it, or create a new one.',
        skillTitleLabel: 'Title',
        skillDescLabel: 'Description',
        skillScopeLabel: 'Scope',
        skillContentLabel: 'Skill content',
        skillEnabledLabel: 'Enabled',
        skillSave: 'Save',
        skillSaved: 'Skill saved',
        skillDeleted: 'Skill deleted',
        skillDelete: 'Delete',
        skillConfirmDelete: 'Delete this skill? This cannot be undone.',
        skillRestored: 'Built-in skills restored',
        skillRestoreNone: 'No missing built-in skills',
        skillBuiltin: 'builtin',
        skillIdLabel: 'id',
        skillScopeBase: 'Base (base · injected in both modes)',
        skillScopeWorkflow: 'Workflow (workflow · code mode only)',
        skillPreview: 'Injection preview',
        skillPreviewChat: 'Chat mode',
        skillPreviewCode: 'Code mode',
        skillPreviewRun: 'Preview injection',
        skillPreviewEmpty: 'No skills would be injected in this mode.',
        skillPreviewInjected: 'Injected',
        skillPreviewChars: 'chars',
        skillPreviewUnlimited: 'no limit',
        skillPreviewSkills: 'skills',
        skillPreviewSelection: 'selection',
        skillPreviewSelAuto: 'all (auto)',
        skillPreviewSelNone: 'no workflow injection',
        skillPreviewSelCount: '{n} selected',
        skillPreviewFallback: 'Previewing the explicit selection failed, so the legacy “all” preview was used; this host may not support multi-select yet.',
        skillInjectLabel: 'Injection',
        skillPickAll: 'Select all',
        skillPickClear: 'Clear',
        skillPickAuto: 'All (auto)',
        skillPickSummaryAuto: 'All (auto)',
        skillPickSummaryNone: 'No workflow injection',
        skillPickSummaryCount: '{n} selected',
        skillPickRowLabel: 'Inject selection',
        skillPickBaseAlways: 'Base skills are injected in both modes; no selection needed',
        skillPickDisabledHint: 'Skill is disabled and will not be injected',
        skillPickEmpty: 'No enabled workflow skill to select; use “New skill” or “Restore built-ins”.',
        skillRequiredTitle: 'A title is required (1–120 characters)',
        skillRequiredContent: 'Skill content is required (1–200000 characters)',
        settings: 'Settings',
        settingsTitle: 'Document workspace settings',
        docsRootLabel: 'Document workspace root (docsRoot)',
        docsRootHint: 'Applies to documents uploaded/imported afterwards; existing documents keep their own workspace folder. The path must stay inside the workspace and must not overlap jobs/uploads/library/files.',
        docsRootDefault: 'Default location',
        settingsSaved: 'Document workspace settings saved',
        deleteWorkspace: 'Delete workspace folder',
        deleteWorkspaceHint: 'Deletes only this document workspace folder; the source paper and its library record are kept',
        workspaceMissingHint: 'This document has no workspace folder yet',
        deleteWorkspaceTitle: 'Delete the workspace folder?',
        deleteWorkspaceBody: 'This permanently deletes the document workspace folder (notes/evidence/outputs). The workspace source file and the library record are kept.',
        deleteWorkspaceAction: 'Delete workspace folder',
        workspaceDeleted: 'Workspace folder deleted',
        notesHint: 'Notes opened: use the right sidebar in the reader.',
        reader: 'Reader workspace',
        readerHint: 'Reader workspace: one “Compare” button toggles single-column/paired view; both panes keep the original structure and scroll independently, and hovering a sentence marks its counterpart on both sides. Source/translation zoom independently; right-click to add notes.',
        noPreview: 'Preview is not available yet.',
        jobNoDoc: 'This historical job has no library document; it becomes readable after it completes and passes the quality gate.',
        jobNotReady: 'Translation not ready yet',
        jobFailed: 'Job failed',
        historyJob: 'Historical job',
        logs: 'Logs',
        progress: 'Translation progress',
        phaseQueued: 'Queued',
        phaseExtract: 'Extract',
        phaseGlossary: 'Glossary',
        phaseTranslate: 'Translate',
        phaseInline: 'Inline math',
        phaseEquation: 'Formulas',
        phaseRender: 'Typeset',
        phaseQa: 'Quality check',
        phaseDone: 'Done',
        phaseFailed: 'Failed',
        preview: 'Translation preview',
        glossary: 'Glossary',
        downloads: 'Downloads',
        extraction: 'Extraction',
        term: 'Term',
        translation: 'Translation',
        glossaryDomain: 'Domain',
        glossaryDefinition: 'Definition / nature',
        glossaryUsage: 'Common usage',
        glossarySources: 'Sources',
        glossarySourceCount: 'sources',
        note: 'Note',
        noGlossary: 'This job produced no glossary.',
        verified: 'verified',
        pages: 'Pages',
        figures: 'Figures',
        tables: 'Tables',
        equations: 'Formulas',
        blocks: 'Text blocks',
        warnings: 'Warnings',
        fallbackNote: 'The Python renderer failed; the built-in fallback layout was used. Formula images keep the math visible.',
        assetNote: 'Figures and tables are the original PDF crops under assets/locked, fixed by asset_index; tables are never rebuilt. The PDF is laid out by headless Chromium with KaTeX and printed.',
        deleteHint: 'Job files live under .dsh-paper-translator/jobs in the workspace.',
        downloadHtml: 'Download HTML',
        downloadPdf: 'Download PDF',
        downloadMd: 'Download Markdown',
        downloadGlossary: 'Download glossary JSON',
        downloadManifest: 'Download asset index',
        download: 'Download',
        fileHtmlDesc: 'KaTeX · figures · glossary',
        filePdfDesc: 'A4 · embedded formulas/figures',
        fileTranslationsDesc: 'Terms, translations and web evidence',
        fileManifestDesc: 'Crop index, orientation, rotation, sha256',
        fileExtractionDesc: 'Extracted text/formula/figure coordinates',
        refreshPreview: 'Reload preview',
        options: 'Translation options',
        targetDoc: 'Current paper',
        noTarget: 'No paper selected',
        noTargetHint: 'Open a paper in the library to start translating it.',
        targetLang: 'Target language',
        glossarySize: 'Term count',
        glossarySizeAuto: 'Auto (model decides)',
        glossarySizeHint: 'Auto lets the model choose the term count; an explicit 4–64 value is only a soft limit.',
        start: 'Translate paper',
        selectFirst: 'Select a paper in the library first.',
        jobCreated: 'Job created.',
        queue: 'Jobs & queue',
        currentJob: 'Current job',
        noCurrentJob: 'No job is running right now.',
        history: 'Recent jobs',
        noHistory: 'No jobs yet.',
        open: 'Open',
        newFolderTitle: 'New folder',
        folderName: 'Folder name',
        parentFolder: 'Location',
        create: 'Create',
        renameDocTitle: 'Rename paper',
        renameFolderTitle: 'Rename folder',
        nameLabel: 'Name',
        save: 'Save',
        moveTitle: 'Move to folder',
        moveHint: 'Pick a destination folder; the library root is the top level.',
        moveAction: 'Move',
        removeTitle: 'Remove from library',
        removeBody: 'Only the library entry is removed; the workspace file is kept.',
        removeAction: 'Remove',
        deleteFolderTitle: 'Delete folder',
        deleteFolderBody: 'The folder and the document entries inside it are removed; workspace files are kept.',
        deleteAction: 'Delete',
        importTitle: 'Import workspace PDF',
        importHint: 'Register an existing workspace PDF in the library (the file is not copied).',
        importAction: 'Import',
        importing: 'Importing…',
        noPdfs: 'No PDFs in the workspace yet.',
        close: 'Close',
        cancelBtn: 'Cancel',
        uploaded: 'Uploaded',
        imported: 'Imported',
        moved: 'Moved',
        renamed: 'Renamed',
        removed: 'Removed',
        folderCreated: 'Folder created',
        folderDeleted: 'Folder deleted',
        apiMissing: 'The library API is unavailable: the host may not have been reloaded yet.',
        docGone: 'This document was removed from the library.',
        alreadyTranslated: 'Already translated',
        uploadFailed: 'Upload failed',
        importFailed: 'Import failed',
        actionFailed: 'Action failed',
        dropHint: 'PDF / DOCX only; the file is saved to the library',
        completed: 'completed',
        running: 'running',
        queued: 'queued',
        failed: 'failed',
        errorTitle: 'Something went wrong',
        tokenHint: 'Authentication failed; same-origin requests use the current Harness session. Reload the page and try again.',
      },
    };

    /*
     * Environment panel dictionary (kept in one place instead of interleaving
     * two long dictionaries). Merged into DICT right below so `t()` sees it.
     */
    const ENV_DICT = {
      'zh-CN': {
        env: '环境',
        envTitle: '运行环境自检',
        envSub: '首次使用前检查本地 Python、Python 包与浏览器；只补缺失项，不重装已有依赖。',
        envCheck: '重新检测',
        envChecking: '检测中…',
        envStatusReady: '环境就绪：翻译功能可用。',
        envStatusDegraded: '环境基本就绪：缺少可选的浏览器组件，PDF 输出会回退为 HTML / Markdown。',
        envStatusMissing: '环境未就绪：缺少 {n} 个必需依赖，补齐后才能开始翻译。',
        envStatusUnknown: '尚未检测运行环境。',
        envItemOk: '已就绪',
        envItemMissing: '缺失',
        envItemUnknown: '未知',
        envItemRequired: '必需',
        envItemOptional: '可选',
        envWhy: '用途',
        envPath: '路径',
        envVersion: '版本',
        envSource: '来源',
        envSourceConfig: '配置指定',
        envSourceManaged: '插件环境',
        envSourcePath: '系统 PATH',
        envSourceCommon: '默认安装位置',
        envSourceNone: '未找到',
        envInstallTarget: '安装位置',
        envInstallMode: '安装方式',
        envModePlugin: '插件独立环境（推荐）',
        envModeCustom: '自定义目录',
        envModeSystem: '使用已检测到的 Python（不建独立环境）',
        envDirLabel: '目录（绝对路径）',
        envDirHint: '默认放在插件工作区：{dir}',
        envMirrorLabel: 'PyPI 源',
        envInstallMissing: '一键补齐缺失项',
        envInstalling: '正在安装…',
        envCancelInstall: '取消安装',
        envNoMissing: '没有需要安装的缺失项。',
        envInstallDone: '依赖安装完成，环境已就绪。',
        envInstallFailed: '安装失败：{msg}',
        envInstallCancelled: '安装已取消。',
        envSaveSettings: '保存设置',
        envSaved: '设置已保存。',
        envSteps: '安装步骤',
        envLog: '安装日志',
        envNotReadyToast: '运行环境未就绪：请先在“环境”面板补齐依赖。',
        envOpenPanel: '去补齐环境',
        envApply: '安装',
        envPythonHint: '安装 Python 3.10 及以上版本后回到本面板点“重新检测”；Windows 可执行 winget install -e --id Python.Python.3.12。',
        envBrowserHint: '安装 Google Chrome 或 Microsoft Edge 即可恢复 PDF 输出；也可在插件配置里指定 chromePath。',
        envWorkspace: '工作区',
        envRefreshHint: '依赖清单由插件内置，界面不会安装清单以外的任何包。',
        envNeedsInstall: '待安装：{list}',
      },
      en: {
        env: 'Environment',
        envTitle: 'Runtime self-check',
        envSub: 'Checks the local Python, its packages and a browser before first use; installs only what is missing.',
        envCheck: 'Recheck',
        envChecking: 'Checking…',
        envStatusReady: 'Environment ready: translation is available.',
        envStatusDegraded: 'Mostly ready: no Chromium browser, so PDF output falls back to HTML / Markdown.',
        envStatusMissing: 'Not ready: {n} blocking dependency(ies) missing. Install them before translating.',
        envStatusUnknown: 'The runtime environment has not been checked yet.',
        envItemOk: 'Ready',
        envItemMissing: 'Missing',
        envItemUnknown: 'Unknown',
        envItemRequired: 'required',
        envItemOptional: 'optional',
        envWhy: 'Why',
        envPath: 'Path',
        envVersion: 'Version',
        envSource: 'Source',
        envSourceConfig: 'config',
        envSourceManaged: 'plugin env',
        envSourcePath: 'system PATH',
        envSourceCommon: 'default location',
        envSourceNone: 'not found',
        envInstallTarget: 'Install target',
        envInstallMode: 'Install mode',
        envModePlugin: 'Private plugin environment (recommended)',
        envModeCustom: 'Custom directory',
        envModeSystem: 'Use the detected Python (no private environment)',
        envDirLabel: 'Directory (absolute path)',
        envDirHint: 'Defaults to the plugin workspace: {dir}',
        envMirrorLabel: 'PyPI index',
        envInstallMissing: 'Install missing items',
        envInstalling: 'Installing…',
        envCancelInstall: 'Cancel install',
        envNoMissing: 'Nothing to install.',
        envInstallDone: 'Dependencies installed; the environment is ready.',
        envInstallFailed: 'Install failed: {msg}',
        envInstallCancelled: 'Install cancelled.',
        envSaveSettings: 'Save settings',
        envSaved: 'Settings saved.',
        envSteps: 'Steps',
        envLog: 'Install log',
        envNotReadyToast: 'The runtime environment is not ready: open the Environment panel and install the missing items.',
        envOpenPanel: 'Open Environment',
        envApply: 'Install',
        envPythonHint: 'Install Python 3.10+ and press Recheck; on Windows: winget install -e --id Python.Python.3.12.',
        envBrowserHint: 'Install Google Chrome or Microsoft Edge to restore PDF output, or set chromePath in the plugin config.',
        envWorkspace: 'Workspace',
        envRefreshHint: 'The dependency list is built into the plugin; the UI never installs anything outside it.',
        envNeedsInstall: 'To install: {list}',
      },
    };
    for (const key of Object.keys(ENV_DICT)) {
      if (DICT[key]) Object.assign(DICT[key], ENV_DICT[key]);
    }

    /*
     * PT-16 §4.4 model settings dictionary. Kept in one place (same convention
     * as ENV_DICT) and merged into DICT right below so `t()` resolves the keys
     * in both languages. `tools/test_models_ui.mjs` asserts ZH/EN key parity.
     */
    const MODELS_DICT = {
      'zh-CN': {
        models: '模型',
        modelsTitle: '模型配置',
        modelsSub: '翻译与随笔助手使用的模型、推理强度、批处理、上下文预算与 API Key；预算默认不限制，保存在插件数据目录。',
        modelsTranslation: '翻译模型',
        modelsNotes: '随笔助手模型',
        modelsApiKeys: 'API Key',
        modelsProvider: '服务商',
        modelsModel: '模型',
        modelsReasoning: '推理强度',
        modelsDefault: '默认',
        modelsEffortLow: 'Low',
        modelsEffortHigh: 'High',
        modelsEffortMax: 'Max',
        modelsEffortReported: '模型自报档位：{efforts}（仅作说明，四档都可选）',
        modelsFollowDsh: '跟随 DSH 默认',
        modelsProviderHint: '留空表示跟随 DSH 默认路由。',
        modelsStage: '阶段推理覆盖',
        modelsStageHint: '留空表示跟随插件或阶段默认；可选 默认/Low/High/Max，只作用于翻译链路。',
        modelsStageGlossary: '术语表',
        modelsStageTranslate: '正文翻译',
        modelsStageEquation: '公式处理',
        modelsStageQa: '质量检查',
        modelsBatchChars: '批处理字符数',
        modelsBatchBlocks: '批块数',
        modelsConcurrency: '并发数',
        modelsRange: '范围 {min}–{max}',
        modelsUnlimited: '不限制',
        modelsPreset: '充分大预设',
        modelsPresetHint: '一键填入常用的大预算值；仍可逐项修改。',
        modelsNotesHint: '随笔助手模型的选择会同时更新 DSH 默认模型，其他会话也会使用该默认值。',
        modelsContext: '上下文预算（UTF-8 字节）',
        modelsContextHint: '勾选“不限制”时该块全量注入；取消后可设字节上限，预算每轮对话生效，无需重启。',
        modelsContextGraph: '知识图谱',
        modelsContextEdge: '图谱边',
        modelsContextArticle: '文章正文',
        modelsContextAttachments: '附件',
        modelsTurnTimeout: '回合超时（分钟）',
        modelsTurnTimeoutHint: '勾选“不限制”时回合不设超时（只能手动停止）；取消后可设 1–1440 分钟。',
        modelsKeyProvider: '服务商',
        modelsKeySelectProvider: '选择服务商',
        modelsKeyPlaceholder: '输入新的 API Key（保存后不再回显）',
        modelsKeySave: '保存 Key',
        modelsKeyClear: '清除 Key',
        modelsKeyStatus: '状态',
        modelsKeyConfigured: '已配置',
        modelsKeyMissing: '未配置',
        modelsKeyReadOnly: '已配置（只读）',
        modelsKeyNoKeyNeeded: '无需 Key',
        modelsKeyUnavailable: '不可写',
        modelsKeyUnknown: '状态未知',
        modelsKeySource: '来源：{source}',
        modelsKeyRef: '凭据引用：{ref}',
        modelsKeyAccountHint: '该服务商使用 DSH 账户凭据，无需 API Key。',
        modelsKeyNoRef: '该服务商没有可写的凭据引用：请在 DSH 设置中配置该服务商的 API Key。',
        modelsKeyValueHint: 'Key 只写入 DSH 凭据库，界面不会回显。',
        modelsKeySaved: 'API Key 已保存。',
        modelsKeyCleared: 'API Key 已清除。',
        modelsSave: '保存',
        modelsReset: '重置默认',
        modelsRefresh: '刷新目录',
        modelsDirty: '有未保存的修改',
        modelsSaved: '模型配置已保存。',
        modelsResetDone: '已恢复默认模型配置。',
        modelsLoading: '正在加载模型目录…',
        modelsUnavailable: '模型配置 API 未启用：Host 可能尚未重启或版本不匹配（需要插件 1.13.0）。',
        modelsUnavailableHint: '其余功能不受影响；刷新页面或重启 DSH 后再试。',
        modelsErrorTitle: '操作失败，请修正以下问题：',
        modelsNoCatalog: '模型目录为空：请点“刷新目录”重试。',
        modelsEffective: '当前生效',
        modelsEffectivePlugin: '插件设置',
        modelsEffectiveDsh: 'DSH 默认',
      },
      en: {
        models: 'Models',
        modelsTitle: 'Model settings',
        modelsSub: 'Models, reasoning effort, batching, context budgets and API keys for translation and the notes assistant; budgets are unlimited by default and stored in the plugin data directory.',
        modelsTranslation: 'Translation model',
        modelsNotes: 'Notes assistant model',
        modelsApiKeys: 'API keys',
        modelsProvider: 'Provider',
        modelsModel: 'Model',
        modelsReasoning: 'Reasoning effort',
        modelsDefault: 'Default',
        modelsEffortLow: 'Low',
        modelsEffortHigh: 'High',
        modelsEffortMax: 'Max',
        modelsEffortReported: 'Model-reported efforts: {efforts} (informational; all four tiers stay selectable)',
        modelsFollowDsh: 'Follow DSH default',
        modelsProviderHint: 'Leave empty to follow the DSH default route.',
        modelsStage: 'Per-stage reasoning overrides',
        modelsStageHint: 'Empty follows the plugin/stage default; choose Default/Low/High/Max. Applies to the translation pipeline only.',
        modelsStageGlossary: 'Glossary',
        modelsStageTranslate: 'Translation',
        modelsStageEquation: 'Equations',
        modelsStageQa: 'Quality check',
        modelsBatchChars: 'Batch characters',
        modelsBatchBlocks: 'Blocks per batch',
        modelsConcurrency: 'Concurrency',
        modelsRange: 'Range {min}–{max}',
        modelsUnlimited: 'Unlimited',
        modelsPreset: 'Generous preset',
        modelsPresetHint: 'Fill in commonly large budgets in one click; every value can still be edited.',
        modelsNotesHint: 'Choosing a notes model also updates the DSH default model, so other sessions use it too.',
        modelsContext: 'Context budget (UTF-8 bytes)',
        modelsContextHint: 'Unlimited injects the whole block; uncheck to set a byte cap. Budgets apply from the next turn, no restart needed.',
        modelsContextGraph: 'Knowledge graph',
        modelsContextEdge: 'Graph edges',
        modelsContextArticle: 'Article text',
        modelsContextAttachments: 'Attachments',
        modelsTurnTimeout: 'Turn timeout (minutes)',
        modelsTurnTimeoutHint: 'Unlimited arms no turn timeout (only a manual stop ends it); uncheck to set 1–1440 minutes.',
        modelsKeyProvider: 'Provider',
        modelsKeySelectProvider: 'Select a provider',
        modelsKeyPlaceholder: 'Enter a new API key (never echoed back)',
        modelsKeySave: 'Save key',
        modelsKeyClear: 'Clear key',
        modelsKeyStatus: 'Status',
        modelsKeyConfigured: 'Configured',
        modelsKeyMissing: 'Not configured',
        modelsKeyReadOnly: 'Configured (read-only)',
        modelsKeyNoKeyNeeded: 'No key needed',
        modelsKeyUnavailable: 'Not writable',
        modelsKeyUnknown: 'Unknown',
        modelsKeySource: 'Source: {source}',
        modelsKeyRef: 'Credential ref: {ref}',
        modelsKeyAccountHint: 'This provider uses the DSH account credential; no API key is needed.',
        modelsKeyNoRef: 'This provider has no writable credential ref: configure its API key in DSH settings.',
        modelsKeyValueHint: 'The key is written to the DSH credential store only and is never echoed here.',
        modelsKeySaved: 'API key saved.',
        modelsKeyCleared: 'API key cleared.',
        modelsSave: 'Save',
        modelsReset: 'Reset to defaults',
        modelsRefresh: 'Refresh catalog',
        modelsDirty: 'Unsaved changes',
        modelsSaved: 'Model settings saved.',
        modelsResetDone: 'Default model settings restored.',
        modelsLoading: 'Loading model catalog…',
        modelsUnavailable: 'The model settings API is not available: the host may not have been reloaded yet or its version is older than plugin 1.13.0.',
        modelsUnavailableHint: 'Everything else keeps working; refresh the page or restart DSH and try again.',
        modelsErrorTitle: 'The request failed; please fix:',
        modelsNoCatalog: 'The model catalog is empty: press "Refresh catalog" to retry.',
        modelsEffective: 'Effective',
        modelsEffectivePlugin: 'plugin setting',
        modelsEffectiveDsh: 'DSH default',
      },
    };
    for (const key of Object.keys(MODELS_DICT)) {
      if (DICT[key]) Object.assign(DICT[key], MODELS_DICT[key]);
    }

    function detectLocale(localeService) {
      try {
        const active = localeService?.getSnapshot?.()?.active ?? localeService?.getLocale?.()?.active;
        if (typeof active === 'string' && active.toLowerCase().startsWith('zh')) return 'zh-CN';
        if (typeof active === 'string' && active.toLowerCase().startsWith('en')) return 'en';
      } catch {
        /* ignore */
      }
      try {
        if (String(navigator.language).toLowerCase().startsWith('zh')) return 'zh-CN';
      } catch {
        /* ignore */
      }
      return 'en';
    }

    function makeTranslate(localeService) {
      try {
        localeService?.register?.(NS, 'zh-CN', DICT['zh-CN']);
      } catch {
        /* already registered by another mount */
      }
      try {
        localeService?.register?.(NS, 'en', DICT.en);
      } catch {
        /* already registered by another mount */
      }
      try {
        const bound = localeService?.bind?.(NS);
        if (typeof bound === 'function') return (key) => bound(key) || key;
      } catch {
        /* fall through to the local dictionary */
      }
      return (key) => (DICT[detectLocale(localeService)] ?? DICT.en)[key] ?? key;
    }

    function formatBytes(bytes) {
      const value = Number(bytes) || 0;
      if (value < 1024) return value + ' B';
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
      return (value / 1024 / 1024).toFixed(1) + ' MB';
    }

    /* Local interpolation for DICT entries that carry counts (`{n}`), because
     * the locale service returns plain strings and never formats numbers. */
    function formatTemplate(template, values) {
      return String(template == null ? '' : template).replace(/\{(\w+)\}/g, (match, key) => (
        values && Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
      ));
    }

    /* The library accepts PDF and DOCX; the host stores bytes as-is, so the
     * upload request must declare the matching content type. */
    function uploadContentType(name) {
      return /\.docx$/i.test(String(name || ''))
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : 'application/pdf';
    }

    function formatTime(value) {
      try {
        return new Date(value).toLocaleString();
      } catch {
        return String(value ?? '');
      }
    }

    function token() {
      return (typeof window !== 'undefined' && window.__DSH_PAPER_TRANSLATOR_TOKEN__) || '';
    }

    function authHeaders(extra) {
      return { 'x-paper-translator-token': token(), ...(extra || {}) };
    }

    // File-stream links (iframe/src/download) cannot send a header; they carry
    // the separate file-link token, which the host accepts only on file routes.
    function fileToken() {
      return (typeof window !== 'undefined' && window.__DSH_PAPER_TRANSLATOR_FILE_TOKEN__) || '';
    }

    async function request(path, options) {
      const opts = options || {};
      const headers = authHeaders(opts.headers);
      if (opts.body && !(opts.body instanceof Uint8Array) && typeof opts.body === 'string') {
        headers['content-type'] = headers['content-type'] || 'application/json';
      }
      let response;
      try {
        response = await fetch(path, { ...opts, headers });
      } catch (error) {
        throw new Error('无法连接本地翻译服务：' + (error?.message ?? error));
      }
      const text = await response.text();
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { ok: false, error: text.slice(0, 400) };
      }
      if (!response.ok || data.ok === false) {
        const message = data.error || response.statusText || ('HTTP ' + response.status);
        const error = new Error(message);
        error.status = response.status;
        error.data = data;
        // 409 duplicate-job guard: the host names the already running job so the
        // console can select it instead of showing a raw error.
        if (data && data.existingJobId) error.existingJobId = String(data.existingJobId);
        throw error;
      }
      return data;
    }

    function fileUrl(jobId, name, download) {
      const query = new URLSearchParams({ job: jobId, name });
      if (fileToken()) query.set('token', fileToken());
      if (download) query.set('download', '1');
      return BASE + 'api/file?' + query.toString();
    }

    /* Source PDF stream of a library document (never a raw filesystem path). */
    function libraryFileUrl(docId, download) {
      const query = new URLSearchParams();
      if (download) query.set('download', '1');
      if (fileToken()) query.set('token', fileToken());
      const suffix = query.toString();
      return BASE + 'api/library/documents/' + encodeURIComponent(docId) + '/file' + (suffix ? '?' + suffix : '');
    }

    /*
     * Reader URL contract (client <-> reader, DESIGN §4.5):
     *   ?job=<jobId>&doc=<docId>&mode=notes&compare=<0|1>&lang=<zh-CN|en>&v=<version>
     * No token is injected into the iframe: same-origin cookie / loopback auth.
     * `v` is a local refresh counter; it changes only on deliberate reloads so a
     * running job's timestamp updates never reload the reader mid-reading.
     */
    function readerUrl(spec) {
      const query = new URLSearchParams({
        mode: 'notes',
        compare: spec.compare ? '1' : '0',
        lang: spec.lang || 'zh-CN',
        v: String(spec.version ?? 0),
      });
      if (spec.jobId) query.set('job', spec.jobId);
      if (spec.docId) query.set('doc', spec.docId);
      return BASE + 'assets/reader.html?' + query.toString();
    }

    const TARGET_LANGS = [
      ['zh-CN', '简体中文'],
      ['zh-TW', '繁體中文'],
      ['en', 'English'],
      ['ja', '日本語'],
      ['ko', '한국어'],
      ['de', 'Deutsch'],
      ['fr', 'Français'],
      ['es', 'Español'],
      ['ru', 'Русский'],
    ];

    function translationOf(doc) {
      return (doc && doc.translation) || null;
    }

    function docStatus(doc) {
      const status = doc && typeof doc.status === 'string' ? doc.status : 'untranslated';
      return ['running', 'translated', 'failed'].includes(status) ? status : 'untranslated';
    }

    function docPercent(doc) {
      const translation = translationOf(doc);
      const progress = Number(translation && translation.progress);
      if (!Number.isFinite(progress)) return 0;
      return Math.max(0, Math.min(100, Math.round(progress)));
    }

    function docJobId(doc) {
      const translation = translationOf(doc);
      return (translation && translation.jobId) || '';
    }

    /*
     * Readability contract (PT-04 §1 / Lead decision): the bilingual reader /
     * compare pane is only auto-opened after the job settled `completed` AND the
     * host marked it readable. The new host exposes `readerReady` as the
     * authoritative flag; during the transition a completed job with
     * `translationReady === true` (and a non-blocked quality gate) still counts.
     * `alignmentReady` alone no longer implies readable (an old host aliased the
     * two while the translation text was still half-done), and a running job is
     * never readable even if it leaks a ready flag.
     */
    function readableQuality(quality) {
      return !(quality && typeof quality === 'object' && quality.status === 'blocked');
    }

    function translationReadable(completed, translation) {
      if (!completed || !translation || typeof translation !== 'object') return false;
      if (translation.readerReady === true) return true;
      return translation.translationReady === true;
    }

    function docHasReader(doc) {
      const translation = translationOf(doc);
      if (!translation || !translation.jobId) return false;
      if (!translationReadable(docStatus(doc) === 'translated', translation)) return false;
      if (translation.readerReady === true) return true;
      return readableQuality(translation.qualityGate);
    }

    /* Same "readable translation" predicate for a job context (history open). */
    function jobHasReader(job) {
      if (!job) return false;
      if (!translationReadable(job.status === 'completed', job)) return false;
      if (job.readerReady === true) return true;
      return readableQuality(job.qualityGate);
    }

    /*
     * Quality gate view (PT-04 §4): `{status:'passed'|'warn'|'blocked',checked,
     * issues}` on the public job; fall back to `result.quality` for hosts that
     * expose only the full report. Returns null when the host has no gate yet.
     */
    function qualityGateOf(job) {
      if (!job || typeof job !== 'object') return null;
      const gate = job.qualityGate;
      if (gate && typeof gate === 'object' && typeof gate.status === 'string') return gate;
      const quality = job.result && typeof job.result === 'object' ? job.result.quality : null;
      if (quality && typeof quality === 'object' && typeof quality.status === 'string') {
        return {
          status: quality.status,
          checked: quality.checked,
          issues: quality.issues,
          reason: quality.reason,
        };
      }
      return null;
    }

    function qualityStatusLabel(t, status) {
      if (status === 'blocked') return t('qualityBlocked');
      if (status === 'warn') return t('qualityWarn');
      return t('qualityPassed');
    }

    function jobRunning(job) {
      return Boolean(job && ['queued', 'running'].includes(job.status));
    }

    function statusLabel(t, doc) {
      const status = docStatus(doc);
      if (status === 'translated') return t('statusTranslated');
      if (status === 'running') return t('statusRunning');
      if (status === 'failed') return t('statusFailed');
      return t('statusUntranslated');
    }

    function badgeText(t, doc) {
      const status = docStatus(doc);
      if (status === 'running') return t('statusRunning') + ' ' + docPercent(doc) + '%';
      return statusLabel(t, doc);
    }

    function jobStatusLabel(t, status) {
      if (status === 'completed') return t('completed');
      if (status === 'failed') return t('failed');
      if (status === 'queued') return t('queued');
      if (status === 'cancelled') return t('cancelled');
      return t('running');
    }

    /* PT-04 phase set (§1): every phase the host may report has a label; a
     * missing progress value falls back to the phase's contractual lower bound
     * so the progress views never render a stale 0% next to a later phase. */
    const PHASE_PROGRESS_FLOOR = {
      queued: 0,
      extract: 0,
      glossary: 25,
      translate: 40,
      inline: 70,
      equation: 78,
      render: 85,
      qa: 92,
      done: 100,
      failed: 100,
    };

    function phaseLabel(t, phase) {
      const key = 'phase' + String(phase || '').charAt(0).toUpperCase() + String(phase || '').slice(1);
      const known = ['phaseQueued', 'phaseExtract', 'phaseGlossary', 'phaseTranslate', 'phaseInline',
        'phaseEquation', 'phaseRender', 'phaseQa', 'phaseDone', 'phaseFailed'];
      if (known.includes(key)) return t(key);
      return String(phase || '');
    }

    function phaseProgressFloor(phase) {
      const value = PHASE_PROGRESS_FLOOR[String(phase || '')];
      return Number.isFinite(value) ? value : 0;
    }

    function roundPercent(value) {
      const number = Number(value);
      if (!Number.isFinite(number)) return 0;
      return Math.max(0, Math.min(100, Math.round(number)));
    }

    /*
     * Build the library tree from the host snapshot. Docs whose folder no
     * longer exists (or points at an unknown/cycle-broken parent) fall back to
     * the root so nothing silently disappears from the rail.
     */
    function buildLibraryTree(folders, documents) {
      const folderMap = new Map();
      for (const folder of Array.isArray(folders) ? folders : []) {
        if (folder && typeof folder.id === 'string' && !folderMap.has(folder.id)) folderMap.set(folder.id, folder);
      }
      const children = new Map();
      const docsByFolder = new Map();
      const rootFolders = [];
      const rootDocs = [];
      for (const folder of folderMap.values()) {
        const parentId = typeof folder.parentId === 'string' && folder.parentId !== folder.id && folderMap.has(folder.parentId)
          ? folder.parentId
          : '';
        if (!parentId) {
          rootFolders.push(folder);
          continue;
        }
        if (!children.has(parentId)) children.set(parentId, []);
        children.get(parentId).push(folder);
      }
      for (const list of children.values()) {
        list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true }));
      }
      rootFolders.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true }));
      for (const doc of Array.isArray(documents) ? documents : []) {
        if (!doc || typeof doc.id !== 'string') continue;
        const folderId = typeof doc.folderId === 'string' && folderMap.has(doc.folderId) ? doc.folderId : '';
        if (!folderId) {
          rootDocs.push(doc);
          continue;
        }
        if (!docsByFolder.has(folderId)) docsByFolder.set(folderId, []);
        docsByFolder.get(folderId).push(doc);
      }
      for (const list of docsByFolder.values()) {
        list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true }));
      }
      rootDocs.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true }));
      // Cycle guard: folders unreachable from a root are surfaced at the root.
      const reachable = new Set();
      const pending = [...rootFolders];
      while (pending.length) {
        const folder = pending.pop();
        if (!folder || reachable.has(folder.id)) continue;
        reachable.add(folder.id);
        for (const child of children.get(folder.id) || []) pending.push(child);
      }
      for (const folder of folderMap.values()) {
        if (!reachable.has(folder.id)) {
          rootFolders.push(folder);
          pending.push(folder);
        }
      }
      const docCounts = new Map();
      const countDocs = (folderId, depth) => {
        if (depth > 16) return 0;
        let total = (docsByFolder.get(folderId) || []).length;
        for (const child of children.get(folderId) || []) total += countDocs(child.id, depth + 1);
        docCounts.set(folderId, total);
        return total;
      };
      for (const folder of folderMap.values()) countDocs(folder.id, 0);
      return { folderMap, children, docsByFolder, rootFolders, rootDocs, docCounts };
    }

    function folderPathLabel(folderId, folderMap) {
      const parts = [];
      let current = folderMap.get(folderId);
      let guard = 0;
      while (current && guard < 16) {
        guard += 1;
        parts.unshift(current.name);
        current = current.parentId ? folderMap.get(current.parentId) : null;
      }
      return parts.join(' / ');
    }

    /* Depth-first folder list used by the move dialog (root row added by caller). */
    function flattenFolders(folders) {
      const tree = buildLibraryTree(folders, []);
      const out = [];
      const seen = new Set();
      const walk = (list, depth) => {
        for (const folder of list) {
          if (seen.has(folder.id)) continue;
          seen.add(folder.id);
          out.push({ folder, depth });
          walk(tree.children.get(folder.id) || [], depth + 1);
        }
      };
      walk(tree.rootFolders, 0);
      for (const folder of tree.folderMap.values()) {
        if (!seen.has(folder.id)) {
          seen.add(folder.id);
          out.push({ folder, depth: 0 });
        }
      }
      return out;
    }

    const ICON_PATHS = {
      chevronRight: ['M9 6l6 6-6 6'],
      chevronDown: ['M6 9l6 6 6-6'],
      folder: ['M3 6.5A2.5 2.5 0 0 1 5.5 4h3.2l2 2.4h7.8A2.5 2.5 0 0 1 21 8.9v8.6a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z'],
      folderPlus: ['M3 6.5A2.5 2.5 0 0 1 5.5 4h3.2l2 2.4h7.8A2.5 2.5 0 0 1 21 8.9v8.6a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z', 'M12 10v6', 'M9 13h6'],
      upload: ['M12 16V4', 'M7 9l5-5 5 5', 'M4 20h16'],
      importPdf: ['M4 5h9', 'M4 12h9', 'M4 19h9', 'M17 8v9', 'M14 14l3 3 3-3'],
      more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
      close: ['M6 6l12 12', 'M18 6L6 18'],
      cancel: ['M6 6l12 12', 'M18 6L6 18'],
      refresh: ['M20 11a8 8 0 1 0-2.3 6.2', 'M20 5v6h-6'],
      compare: ['M4 6h7v12H4z', 'M13 6h7v12h-7z'],
      notes: ['M5 4h14v16H5z', 'M8 9h8', 'M8 13h8', 'M8 17h5'],
      translate: ['M4 5h9', 'M8.5 5c0 5.5-2.3 9-5.5 11', 'M4 9.5h8', 'M13 20l4-10 4 10', 'M14.5 16.5h5'],
      open: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4'],
      focus: ['M4 9V5a1 1 0 0 1 1-1h4', 'M20 9V5a1 1 0 0 0-1-1h-4', 'M4 15v4a1 1 0 0 0 1 1h4', 'M20 15v4a1 1 0 0 1-1 1h-4'],
      trash: ['M5 7h14', 'M9 7V4h6v3', 'M7 7l1 13h8l1-13'],
      edit: ['M4 20h4L19 9l-4-4L4 16z', 'M13.5 5.5l4 4'],
      move: ['M12 3v18', 'M3 12h18', 'M9 6l3-3 3 3', 'M9 18l3 3 3-3', 'M6 9l-3 3 3 3', 'M18 9l3 3-3 3'],
      plus: ['M12 5v14', 'M5 12h14'],
      check: ['M5 13l4 4L19 7'],
      doc: ['M6 2.8h7.2L18 7.6v13.6H6z', 'M13.2 2.8v4.8H18'],
      sidePanel: ['M4 4h16v16H4z', 'M15 4v16', 'M8 8h4', 'M8 12h4'],
      queue: ['M4 6h16', 'M4 12h16', 'M4 18h10'],
      plug: ['M9 3v5', 'M15 3v5', 'M7 8h10v4a5 5 0 0 1-10 0z', 'M12 17v4'],
      warn: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
      download: ['M12 4v11', 'M7 11l5 5 5-5', 'M5 20h14'],
      models: ['M4 8h16', 'M9 6v4', 'M4 16h16', 'M15 14v4'],
    };

    function UiIcon(props) {
      const size = props.size || 16;
      const paths = ICON_PATHS[props.name] || ICON_PATHS.doc;
      const heavy = props.name === 'more';
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: heavy ? 3.2 : 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: props.style,
      }, paths.map((path, index) => h('path', { key: index, d: path })));
    }

    /* Paper glyph used by the sidebar slot and the workbench brand. */
    function Icon(props) {
      const size = props.size || 20;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: props.style,
      },
        h('path', { d: 'M6 2.8h7.2L18 7.6v13.6H6z' }),
        h('path', { d: 'M13.2 2.8v4.8H18' }),
        h('path', { d: 'M8.5 16.2h7M8.5 12.8h3.4M14.6 12.8c.4-1.1 1.2-1.7 2.3-1.7M13.3 15.2c.8.8 1.9 1.2 3.1 1.2' }),
      );
    }

    function StatusPill(props) {
      const healthy = props.health && props.health.ok;
      return h('span', { className: 'pt-pill', title: props.health ? props.health.workspace || '' : '' },
        h('i', { className: 'pt-dot ' + (healthy ? 'ok' : props.health === null ? '' : 'err') }),
        props.health ? (healthy ? props.t('ready') : props.t('unavailable')) : '…',
      );
    }

    function Toast(props) {
      const toast = props.toast;
      if (!toast) return null;
      return h('div', {
        className: 'pt-toast ' + (toast.tone === 'err' ? 'err' : 'ok'),
        role: 'status',
        'aria-live': 'polite',
      },
        h(UiIcon, { name: toast.tone === 'err' ? 'cancel' : 'check', size: 15 }),
        h('span', null, toast.text),
      );
    }

    function ModalShell(props) {
      const { title, children, footer, onClose, wide, t } = props;
      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [onClose]);
      return h('div', {
        className: 'pt-overlay',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
      },
        h('div', { className: 'pt-modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          h('header', { className: 'pt-modal-head' },
            h('h3', null, title),
            h('button', { type: 'button', className: 'pt-btn ghost small', onClick: onClose, 'aria-label': t('close') }, '×'),
          ),
          h('div', { className: 'pt-modal-body' }, children),
          footer ? h('footer', { className: 'pt-modal-foot' }, footer) : null,
        ),
      );
    }

    /*
     * Custom fixed-position context menu (DESIGN §4.2). Closes on Esc, an
     * outside mousedown, wheel/scroll and resize. Disabled entries stay visible
     * so the actions are discoverable and expose aria-disabled.
     */
    function ContextMenu(props) {
      const { menu, items, title, onClose } = props;
      const ref = useRef(null);
      useEffect(() => {
        const onDown = (event) => {
          if (ref.current && !ref.current.contains(event.target)) onClose();
        };
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
        };
        const onScroll = () => onClose();
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('wheel', onScroll, { passive: true });
        window.addEventListener('resize', onScroll);
        return () => {
          document.removeEventListener('mousedown', onDown, true);
          document.removeEventListener('keydown', onKey, true);
          window.removeEventListener('scroll', onScroll, true);
          window.removeEventListener('wheel', onScroll);
          window.removeEventListener('resize', onScroll);
        };
      }, [onClose]);
      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
      const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
      const estimatedHeight = Math.min(460, Math.round(viewportHeight * 0.72));
      const style = {
        left: Math.max(8, Math.min(Number(menu.x) || 0, Math.max(8, viewportWidth - 296))),
        top: Math.max(8, Math.min(Number(menu.y) || 0, Math.max(8, viewportHeight - estimatedHeight - 8))),
      };
      return h('div', { className: 'pt-menu', role: 'menu', ref, style, 'aria-label': title || '' },
        title ? h('div', { className: 'pt-menu-head' }, title) : null,
        items.map((item) => (
          item.separator
            ? h('div', { key: item.key, className: 'pt-menu-sep', role: 'separator' })
            : h('button', {
              key: item.key,
              type: 'button',
              role: 'menuitem',
              className: 'pt-menu-item' + (item.danger ? ' danger' : ''),
              disabled: Boolean(item.disabled),
              'aria-disabled': item.disabled ? 'true' : undefined,
              title: item.title || '',
              onClick: () => {
                if (item.disabled) return;
                onClose();
                item.onSelect();
              },
            },
              item.icon ? h('span', { className: 'ico' }, h(UiIcon, { name: item.icon, size: 15 })) : null,
              h('span', null, item.label),
            )
        )),
      );
    }

    /*
     * Library rail: collapsible folder tree + document rows with status
     * badges. Whole column accepts PDF drops (target = selected folder or root);
     * right-click and the row "⋯" button open the shared context menu.
     */
    function LibraryRail(props) {
      const {
        t, folders, documents, openedDocId, uploadFolderId, expanded,
        onToggleFolder, onSelectFolder, onOpenDoc, onMenu, onUpload, uploading,
        onNewFolder, onImport, onRefresh, loading, error,
        dropOver, onDragOver, onDragLeave, onDrop,
      } = props;
      const tree = useMemo(() => buildLibraryTree(folders, documents), [folders, documents]);
      const fileInput = useRef(null);
      const docCount = (documents || []).length;
      const folderCount = (folders || []).length;
      const targetLabel = uploadFolderId
        ? (folderPathLabel(uploadFolderId, tree.folderMap) || t('rootFolder'))
        : t('rootFolder');

      const renderDoc = (doc, depth) => h('div', {
        key: 'doc:' + doc.id,
        className: 'pt-doc-row' + (openedDocId === doc.id ? ' active' : ''),
        role: 'treeitem',
        tabIndex: 0,
        'aria-current': openedDocId === doc.id ? 'true' : undefined,
        title: doc.name + (doc.path ? '\n' + doc.path : ''),
        style: { paddingLeft: 8 + depth * 14 },
        onClick: () => onOpenDoc(doc.id),
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onOpenDoc(doc.id);
          }
        },
        onContextMenu: (event) => {
          event.preventDefault();
          event.stopPropagation();
          onMenu({ kind: 'doc', id: doc.id, x: event.clientX, y: event.clientY });
        },
      },
        h('span', { className: 'pt-doc-icon' }, 'PDF'),
        h('span', { className: 'pt-doc-main' },
          h('span', { className: 'pt-doc-name' }, doc.name),
          h('span', { className: 'pt-doc-meta' }, doc.origin === 'upload' ? formatBytes(doc.bytes) : (doc.path || formatBytes(doc.bytes))),
        ),
        h('span', { className: 'pt-doc-badge ' + docStatus(doc) }, badgeText(t, doc)),
        h('button', {
          type: 'button',
          className: 'pt-more',
          title: t('moreActions'),
          'aria-label': t('moreActions') + ': ' + doc.name,
          onClick: (event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            onMenu({ kind: 'doc', id: doc.id, x: rect.right - 8, y: rect.bottom + 4 });
          },
        }, '⋯'),
      );

      const renderFolder = (folder, depth, ancestry) => {
        const expandedNow = expanded.has(folder.id);
        const childFolders = tree.children.get(folder.id) || [];
        const childDocs = tree.docsByFolder.get(folder.id) || [];
        const hasChildren = childFolders.length > 0 || childDocs.length > 0;
        const nextAncestry = new Set(ancestry);
        nextAncestry.add(folder.id);
        const rows = [h('div', {
          key: 'folder:' + folder.id,
          className: 'pt-folder-row' + (uploadFolderId === folder.id ? ' target' : ''),
          role: 'treeitem',
          tabIndex: 0,
          'aria-expanded': String(expandedNow),
          title: folderPathLabel(folder.id, tree.folderMap) + ' · ' + t('uploadTo'),
          style: { paddingLeft: 6 + depth * 14 },
          onClick: () => {
            onSelectFolder(folder.id);
            onToggleFolder(folder.id);
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onSelectFolder(folder.id);
              onToggleFolder(folder.id);
            }
          },
          onContextMenu: (event) => {
            event.preventDefault();
            event.stopPropagation();
            onMenu({ kind: 'folder', id: folder.id, x: event.clientX, y: event.clientY });
          },
        },
          h('button', {
            type: 'button',
            className: 'pt-folder-toggle' + (hasChildren ? '' : ' blank'),
            'aria-label': expandedNow ? t('collapse') : t('expand'),
            tabIndex: hasChildren ? 0 : -1,
            onClick: (event) => {
              event.stopPropagation();
              if (hasChildren) onToggleFolder(folder.id);
            },
          }, h(UiIcon, { name: expandedNow ? 'chevronDown' : 'chevronRight', size: 13 })),
          h('span', { style: { flex: 'none', display: 'grid', placeItems: 'center', color: 'var(--dsw-alias-label-secondary)' } }, h(UiIcon, { name: 'folder', size: 14 })),
          h('span', { className: 'pt-folder-name' }, folder.name),
          tree.docCounts.get(folder.id) ? h('span', { className: 'pt-folder-count' }, String(tree.docCounts.get(folder.id))) : null,
          h('button', {
            type: 'button',
            className: 'pt-more',
            title: t('moreActions'),
            'aria-label': t('moreActions') + ': ' + folder.name,
            onClick: (event) => {
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              onMenu({ kind: 'folder', id: folder.id, x: rect.right - 8, y: rect.bottom + 4 });
            },
          }, '⋯'),
        )];
        if (!expandedNow || depth > 20) return rows;
        for (const child of childFolders) {
          if (nextAncestry.has(child.id)) continue;
          rows.push(...renderFolder(child, depth + 1, nextAncestry));
        }
        for (const doc of childDocs) rows.push(renderDoc(doc, depth + 1));
        return rows;
      };

      const empty = docCount === 0 && folderCount === 0;
      const rows = [];
      for (const folder of tree.rootFolders) rows.push(...renderFolder(folder, 0, new Set()));
      for (const doc of tree.rootDocs) rows.push(renderDoc(doc, 0));

      return h('aside', {
        className: 'pt-rail',
        'aria-label': t('library'),
        onDragOver: (event) => {
          event.preventDefault();
          onDragOver(true);
        },
        onDragLeave: (event) => {
          if (event.currentTarget && event.currentTarget.contains(event.relatedTarget)) return;
          onDragOver(false);
        },
        onDrop: (event) => {
          event.preventDefault();
          event.stopPropagation();
          onDragOver(false);
          onDrop(event.dataTransfer ? event.dataTransfer.files : null);
        },
      },
        h('div', { className: 'pt-card pt-rail-card' + (dropOver ? ' over' : '') },
          h('div', { className: 'pt-rail-head' },
            h('div', { className: 'pt-rail-title' },
              h(UiIcon, { name: 'folder', size: 15 }),
              h('span', null, t('library')),
              h('span', { className: 'pt-count' }, String(docCount)),
            ),
            h('div', { className: 'pt-rail-actions' },
              h('button', {
                type: 'button',
                className: 'pt-btn primary small',
                onClick: () => fileInput.current && fileInput.current.click(),
                disabled: uploading,
                title: t('upload'),
              }, h(UiIcon, { name: 'upload', size: 13 }), uploading ? t('uploading') : t('upload')),
              h('button', { type: 'button', className: 'pt-btn small', onClick: onNewFolder, title: t('newFolder') },
                h(UiIcon, { name: 'folderPlus', size: 13 }), t('newFolder')),
              h('button', { type: 'button', className: 'pt-btn small', onClick: onImport, title: t('importWorkspace') },
                h(UiIcon, { name: 'importPdf', size: 13 }), t('importAction')),
            ),
          ),
          h('div', { className: 'pt-rail-target' },
            h('span', { style: { flex: 'none' } }, t('uploadTo') + '：'),
            h('button', {
              type: 'button',
              onClick: () => onSelectFolder(null),
              title: t('rootFolder') + ' — ' + targetLabel,
            }, targetLabel),
            uploadFolderId ? h('button', {
              type: 'button',
              onClick: () => onSelectFolder(null),
              title: t('rootFolder'),
              style: { flex: 'none' },
            }, '×') : null,
          ),
          h('div', { className: 'pt-tree', role: 'tree', 'aria-label': t('library') },
            error ? h('div', { className: 'pt-rail-error' },
              h('span', null, error),
              h('button', { type: 'button', className: 'pt-btn small', onClick: onRefresh }, t('refresh')),
            ) : null,
            empty && loading ? h('div', { className: 'pt-loading' }, t('loading')) : null,
            empty && !loading && !error ? h('div', { className: 'pt-tree-empty' }, t('libraryEmpty')) : null,
            rows.length ? rows : null,
          ),
          h('div', { className: 'pt-rail-hint' }, t('railHint')),
          dropOver ? h('div', { className: 'pt-drag-overlay' },
            h(UiIcon, { name: 'upload', size: 22 }),
            h('span', null, t('dropToUpload') + ' 「' + targetLabel + '」'),
          ) : null,
          h('input', {
            ref: fileInput,
            type: 'file',
            accept: '.pdf,.docx',
            multiple: true,
            style: { display: 'none' },
            title: t('dropHint'),
            onChange: (event) => {
              // Chromium's FileList is live: clearing the input before snapshotting
              // empties it, which silently turned uploads into no-ops. Snapshot first.
              const files = Array.from(event.target.files || []);
              event.target.value = '';
              onUpload(files);
            },
          }),
        ),
      );
    }

    function NewFolderModal(props) {
      const { t, folders, parentId, onClose, onSubmit } = props;
      const [name, setName] = useState('');
      const [busy, setBusy] = useState(false);
      const tree = useMemo(() => buildLibraryTree(folders, []), [folders]);
      const location = parentId ? (folderPathLabel(parentId, tree.folderMap) || t('rootFolder')) : t('rootFolder');
      const submit = async () => {
        const value = name.trim();
        if (!value || busy) return;
        setBusy(true);
        try {
          await onSubmit({ name: value, parentId: parentId || null });
        } finally {
          setBusy(false);
        }
      };
      return h(ModalShell, {
        t,
        title: t('newFolderTitle'),
        onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'pt-btn', onClick: onClose }, t('cancelBtn')),
          h('button', { key: 'create', type: 'button', className: 'pt-btn primary', onClick: () => void submit(), disabled: busy || !name.trim() }, t('create')),
        ],
      },
        h('div', { className: 'pt-modal-note' }, t('parentFolder') + '：' + location),
        h('div', { className: 'pt-field', style: { marginTop: 0 } },
          h('label', { htmlFor: 'pt-new-folder-name' }, t('folderName')),
          h('input', {
            id: 'pt-new-folder-name',
            className: 'pt-input',
            value: name,
            autoFocus: true,
            maxLength: 80,
            onChange: (event) => setName(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
              }
            },
          }),
        ),
      );
    }

    function RenameModal(props) {
      const { t, title, value, onClose, onSubmit } = props;
      const [name, setName] = useState(String(value || ''));
      const [busy, setBusy] = useState(false);
      const submit = async () => {
        const next = name.trim();
        if (!next || busy) return;
        setBusy(true);
        try {
          await onSubmit(next);
        } finally {
          setBusy(false);
        }
      };
      return h(ModalShell, {
        t,
        title,
        onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'pt-btn', onClick: onClose }, t('cancelBtn')),
          h('button', { key: 'save', type: 'button', className: 'pt-btn primary', onClick: () => void submit(), disabled: busy || !name.trim() }, t('save')),
        ],
      },
        h('div', { className: 'pt-field', style: { marginTop: 0 } },
          h('label', { htmlFor: 'pt-rename-name' }, t('nameLabel')),
          h('input', {
            id: 'pt-rename-name',
            className: 'pt-input',
            value: name,
            autoFocus: true,
            maxLength: 160,
            onChange: (event) => setName(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
              }
            },
          }),
        ),
      );
    }

    function SettingsModal(props) {
      const { t, settings, onClose, onSubmit } = props;
      const initial = (settings && (settings.docsRootRelative || settings.docsRoot)) || '';
      const [value, setValue] = useState(String(initial));
      const [busy, setBusy] = useState(false);
      const submit = async () => {
        const next = value.trim();
        if (!next || busy) return;
        setBusy(true);
        try {
          await onSubmit(next);
        } catch {
          /* the caller reports the failure; keep the dialog open */
        } finally {
          setBusy(false);
        }
      };
      return h(ModalShell, {
        t,
        title: t('settingsTitle'),
        onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'pt-btn', onClick: onClose }, t('cancelBtn')),
          h('button', { key: 'save', type: 'button', className: 'pt-btn primary', onClick: () => void submit(), disabled: busy || !value.trim() }, t('save')),
        ],
      },
        h('div', { className: 'pt-field', style: { marginTop: 0 } },
          h('label', { htmlFor: 'pt-settings-docs-root' }, t('docsRootLabel')),
          h('input', {
            id: 'pt-settings-docs-root',
            className: 'pt-input',
            value,
            autoFocus: true,
            spellCheck: false,
            onChange: (event) => setValue(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void submit();
              }
            },
          }),
        ),
        h('div', { className: 'pt-modal-note' }, t('docsRootHint')),
        settings && settings.defaultDocsRootRelative
          ? h('div', { className: 'pt-modal-note' }, t('docsRootDefault') + ': ' + settings.defaultDocsRootRelative)
          : null,
      );
    }

    function MoveDocModal(props) {
      const { t, folders, currentFolderId, docName, onClose, onSubmit } = props;
      const [selected, setSelected] = useState(currentFolderId || '');
      const [busy, setBusy] = useState(false);
      const tree = useMemo(() => buildLibraryTree(folders, []), [folders]);
      const options = useMemo(() => flattenFolders(folders), [folders]);
      const submit = async () => {
        if (busy) return;
        setBusy(true);
        try {
          await onSubmit({ folderId: selected || null });
        } finally {
          setBusy(false);
        }
      };
      return h(ModalShell, {
        t,
        title: t('moveTitle'),
        onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'pt-btn', onClick: onClose }, t('cancelBtn')),
          h('button', { key: 'move', type: 'button', className: 'pt-btn primary', onClick: () => void submit(), disabled: busy || selected === (currentFolderId || '') }, t('moveAction')),
        ],
      },
        docName ? h('div', { className: 'pt-modal-note' }, docName) : null,
        h('div', { className: 'pt-modal-note' }, t('moveHint')),
        h('div', { className: 'pt-radio-list', role: 'radiogroup', 'aria-label': t('moveTitle') },
          h('label', { className: 'pt-radio' },
            h('input', { type: 'radio', name: 'pt-move-folder', checked: selected === '', onChange: () => setSelected('') }),
            h('span', null, t('rootFolder')),
          ),
          options.map(({ folder, depth }) => h('label', {
            key: folder.id,
            className: 'pt-radio',
            style: { paddingLeft: 8 + depth * 15 },
          },
            h('input', { type: 'radio', name: 'pt-move-folder', checked: selected === folder.id, onChange: () => setSelected(folder.id) }),
            h('span', null, (folderPathLabel(folder.id, tree.folderMap) || folder.name)),
          )),
        ),
      );
    }

    function ConfirmModal(props) {
      const { t, title, body, note, confirmLabel, danger, busy, onClose, onConfirm } = props;
      return h(ModalShell, {
        t,
        title,
        onClose,
        footer: [
          h('button', { key: 'cancel', type: 'button', className: 'pt-btn', onClick: onClose }, t('cancelBtn')),
          h('button', {
            key: 'confirm',
            type: 'button',
            className: 'pt-btn ' + (danger ? 'danger' : 'primary'),
            onClick: () => void onConfirm(),
            disabled: Boolean(busy),
          }, confirmLabel),
        ],
      },
        h('p', { style: { margin: '0 0 10px' } }, body),
        note ? h('div', { className: 'pt-modal-note' }, note) : null,
      );
    }

    function ImportModal(props) {
      const { t, folders, folderId, onClose, onImport } = props;
      const [loading, setLoading] = useState(true);
      const [pdfs, setPdfs] = useState([]);
      const [error, setError] = useState('');
      const [importingPath, setImportingPath] = useState('');
      const tree = useMemo(() => buildLibraryTree(folders, []), [folders]);
      const location = folderId ? (folderPathLabel(folderId, tree.folderMap) || t('rootFolder')) : t('rootFolder');
      const load = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
          const data = await request(BASE + 'api/pdfs');
          setPdfs(Array.isArray(data.pdfs) ? data.pdfs : []);
        } catch (problem) {
          setPdfs([]);
          setError(problem.message + (problem.status === 401 ? ' — ' + t('tokenHint') : ''));
        } finally {
          setLoading(false);
        }
      }, [t]);
      useEffect(() => {
        void load();
      }, [load]);
      const importOne = async (pdfPath) => {
        if (importingPath) return;
        setImportingPath(pdfPath);
        setError('');
        try {
          await onImport(pdfPath);
        } finally {
          setImportingPath('');
        }
      };
      return h(ModalShell, {
        t,
        title: t('importTitle'),
        onClose,
        wide: true,
        footer: [
          h('button', { key: 'refresh', type: 'button', className: 'pt-btn', onClick: () => void load(), disabled: loading }, t('refresh')),
          h('button', { key: 'close', type: 'button', className: 'pt-btn', onClick: onClose }, t('close')),
        ],
      },
        h('div', { className: 'pt-modal-note' }, t('importHint') + ' · ' + t('parentFolder') + '：' + location),
        error ? h('div', { className: 'pt-error', style: { margin: '0 0 10px' } }, h('div', { className: 'pt-error-box' }, error)) : null,
        loading
          ? h('div', { className: 'pt-loading' }, t('loading'))
          : pdfs.length === 0
            ? h('div', { className: 'pt-empty' }, t('noPdfs'))
            : h('div', null, pdfs.map((pdf) => h('div', { key: pdf.path, className: 'pt-import-row' },
              h('div', { className: 'pt-import-main' },
                h('div', { className: 'pt-import-name' }, pdf.name),
                h('div', { className: 'pt-import-path' }, pdf.path + ' · ' + formatBytes(pdf.bytes)),
              ),
              h('button', {
                type: 'button',
                className: 'pt-btn small primary',
                disabled: Boolean(importingPath),
                onClick: () => void importOne(pdf.path),
              }, importingPath === pdf.path ? t('importing') : t('importAction')),
            ))),
      );
    }

    function SlimProgress(props) {
      const { t, job, translation, onCancel } = props;
      const running = job ? jobRunning(job) : Boolean(translation && ['queued', 'running'].includes(translation.status));
      const phase = job ? job.phase : (translation && translation.phase);
      const rawProgress = job ? job.progress : (translation && translation.progress);
      const progress = Number.isFinite(Number(rawProgress)) && rawProgress !== null && rawProgress !== ''
        ? roundPercent(rawProgress)
        : phaseProgressFloor(phase);
      const message = (job && job.message) || (translation && translation.message) || '';
      const translatedBlocks = job && job.result && job.result.counts ? job.result.counts.translated_blocks : null;
      return h('div', { className: 'pt-slim' },
        h('div', { className: 'pt-slim-top' },
          h('span', null, (phaseLabel(t, phase) ? phaseLabel(t, phase) + ' · ' : '') + progress + '%'),
          h('span', { className: 'pt-slim-msg' }, message),
          running && onCancel
            ? h('button', { type: 'button', className: 'pt-btn small danger', onClick: onCancel }, t('cancel'))
            : null,
        ),
        h('div', { className: 'pt-bar' }, h('i', { style: { width: progress + '%' } })),
        translatedBlocks !== null && translatedBlocks !== undefined
          ? h('div', { className: 'pt-muted', style: { fontSize: 11 } }, t('translatedBlocks') + ': ' + translatedBlocks)
          : null,
      );
    }

    /*
     * Source PDF + translation/hint pane split (PT-04). The pane is draggable
     * even while the paper is untranslated (the right side then shows progress /
     * hints), persists its ratio under `pt.splitRatio`, resets on double-click
     * and supports keyboard nudging (20%–80% source width).
     */
    function SourceSplit(props) {
      const { t, view, sourceUrl, translating, onTranslate, onCancelView } = props;
      const running = view.mode === 'running';
      const failed = Boolean(view.failed);
      const [ratio, setRatio] = useState(() => {
        try { return clampSplitRatio(window.localStorage.getItem(SPLIT_RATIO_KEY)); } catch { return SPLIT_RATIO_DEFAULT; }
      });
      const [dragging, setDragging] = useState(false);
      const containerRef = useRef(null);
      const ratioRef = useRef(ratio);
      ratioRef.current = ratio;
      const draggingRef = useRef(false);
      useEffect(() => {
        try { window.localStorage.setItem(SPLIT_RATIO_KEY, String(clampSplitRatio(ratio))); } catch { /* ignore */ }
      }, [ratio]);
      const beginResize = (event) => {
        event.preventDefault();
        draggingRef.current = true;
        setDragging(true);
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      };
      const moveResize = (event) => {
        if (!draggingRef.current) return;
        const node = containerRef.current;
        if (!node) return;
        const rect = node.getBoundingClientRect();
        if (!rect.width) return;
        setRatio(clampSplitRatio(((event.clientX - rect.left) / rect.width) * 100));
      };
      const endResize = (event) => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        setDragging(false);
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
      };
      const resetRatio = () => setRatio(SPLIT_RATIO_DEFAULT);
      const nudgeRatio = (delta) => setRatio(clampSplitRatio(ratioRef.current + delta));
      return h('div', {
        className: 'pt-split' + (dragging ? ' resizing' : ''),
        ref: containerRef,
        style: { '--pt-split-src': ratio + 'fr', '--pt-split-dst': (100 - ratio) + 'fr' },
      },
        h('iframe', { className: 'pt-source-frame', src: sourceUrl, title: t('source') }),
        h('div', {
          className: 'pt-split-resizer' + (dragging ? ' resizing' : ''),
          role: 'separator',
          'aria-orientation': 'vertical',
          'aria-label': t('splitResize'),
          'aria-valuenow': ratio,
          'aria-valuemin': SPLIT_RATIO_MIN,
          'aria-valuemax': SPLIT_RATIO_MAX,
          title: t('splitResize'),
          tabIndex: 0,
          onPointerDown: beginResize,
          onPointerMove: moveResize,
          onPointerUp: endResize,
          onPointerCancel: endResize,
          onDoubleClick: resetRatio,
          onKeyDown: (event) => {
            const step = event.shiftKey ? 10 : 2;
            if (event.key === 'ArrowLeft') { event.preventDefault(); nudgeRatio(-step); }
            else if (event.key === 'ArrowRight') { event.preventDefault(); nudgeRatio(step); }
            else if (event.key === 'Home') { event.preventDefault(); resetRatio(); }
          },
        }, h('span', { className: 'pt-split-grip', 'aria-hidden': 'true' })),
        h('div', { className: 'pt-translate-pane' },
          h('div', { className: 'pt-pane-icon' + (failed ? ' err' : '') },
            h(UiIcon, { name: running ? 'translate' : failed ? 'translate' : 'doc', size: 22 })),
          h('p', { className: 'pt-pane-title' }, running ? t('runningTitle') : failed ? t('failedTitle') : t('untranslatedTitle')),
          running
            ? h('p', { className: 'pt-pane-hint' }, view.message || t('runningHint'))
            : h('p', { className: 'pt-pane-hint' }, failed ? (view.translation.error || t('untranslatedHint')) : t('untranslatedHint')),
          h('div', { className: 'pt-pane-actions' },
            running
              ? h('button', { type: 'button', className: 'pt-btn danger', onClick: onCancelView }, t('cancel'))
              : h('button', {
                type: 'button',
                className: 'pt-btn primary',
                onClick: onTranslate,
                disabled: Boolean(translating),
              }, translating ? t('starting') : failed ? t('retry') : t('translate')),
          ),
        ),
      );
    }

    function PreviewTab(props) {
      const { t, jobId, previewReady, previewTick, onRefreshPreview } = props;
      if (!previewReady) {
        return h('div', { className: 'pt-tab-body' }, h('div', { className: 'pt-empty' }, t('noPreview')));
      }
      const htmlUrl = fileUrl(jobId, 'translated.html', false) + '&v=' + encodeURIComponent(String(previewTick || 0));
      return h('div', { className: 'pt-tab-body frame' },
        h('div', { className: 'pt-actions', style: { marginTop: 0, marginBottom: 0 } },
          h('button', { type: 'button', className: 'pt-btn small', onClick: onRefreshPreview }, t('refreshPreview')),
        ),
        h('div', { className: 'pt-frame-wrap' },
          h('iframe', { className: 'pt-frame', src: htmlUrl, title: t('preview') }),
        ),
      );
    }

    /*
     * Glossary tab (PT-04 §3): 术语 | 译名 | 领域 | 定义/性质 | 常用方向 | 来源.
     * Confidence/status badges are deliberately not rendered. `sources`
     * (`[{title,url}]`) is the current shape; legacy `evidence` entries are
     * still accepted so older jobs keep showing their links.
     */
    function glossarySourcesOf(item) {
      // PT-04 §3: `sources` [{title,url}] is the current shape and takes
      // priority; legacy `evidence` entries remain readable for older jobs and
      // are used as a fallback only when `sources` is missing/empty.
      const primary = Array.isArray(item && item.sources) ? item.sources : [];
      const legacy = Array.isArray(item && item.evidence) ? item.evidence : [];
      const list = primary.length ? primary : legacy;
      return list.filter((source) => source && (source.title || source.url)).slice(0, 6);
    }

    function SourcesCell(props) {
      const { t, item } = props;
      const sources = glossarySourcesOf(item);
      if (sources.length === 0) return h('span', { className: 'pt-muted' }, '—');
      return h('details', { className: 'pt-src' },
        h('summary', null, sources.length + ' ' + t('glossarySourceCount')),
        h('ul', null, sources.map((source, index) => h('li', { key: index },
          source.url
            ? h('a', { href: source.url, target: '_blank', rel: 'noreferrer' }, source.title || source.url)
            : h('span', null, source.title || '—'),
          // PT-04 §3: the source cell shows BOTH title and url (url as muted
          // text so it stays visible without hovering the link).
          source.url && source.title
            ? h('div', { className: 'pt-muted', style: { fontSize: 10.5, wordBreak: 'break-all' } }, source.url)
            : null,
        ))),
      );
    }

    function GlossaryTab(props) {
      const { t, job } = props;
      const glossary = (job && (job.glossary || (job.result && job.result.glossary))) || [];
      if (glossary.length === 0) {
        return h('div', { className: 'pt-tab-body' }, h('div', { className: 'pt-empty' }, t('noGlossary')));
      }
      const columns = [
        t('term'),
        t('translation'),
        t('glossaryDomain'),
        t('glossaryDefinition'),
        t('glossaryUsage'),
        t('glossarySources'),
      ];
      return h('div', { className: 'pt-tab-body' },
        h('div', { className: 'pt-table-wrap' }, h('table', { className: 'pt-table' },
          h('thead', null, h('tr', null, columns.map((label) => h('th', { key: label }, label)))),
          h('tbody', null, glossary.map((item, index) => h('tr', { key: index },
            h('td', null,
              h('b', null, item.term),
              item.alternatives && item.alternatives.length
                ? h('div', { className: 'pt-muted' }, 'alt: ' + item.alternatives.join(' / '))
                : null),
            h('td', null, item.translation || h('span', { className: 'pt-muted' }, '—')),
            h('td', null, item.domain || h('span', { className: 'pt-muted' }, '—')),
            h('td', null, item.definition || item.note || h('span', { className: 'pt-muted' }, '—')),
            h('td', null, item.usage || h('span', { className: 'pt-muted' }, '—')),
            h('td', null, h(SourcesCell, { t, item })),
          ))),
        )),
      );
    }

    function FilesTab(props) {
      const { t, jobId, job } = props;
      const result = (job && job.result) || {};
      const files = result.files || {};
      const counts = result.counts || {};
      const quality = qualityGateOf(job);
      const visionIssues = result.quality && result.quality.vision && Array.isArray(result.quality.vision.issues)
        ? result.quality.vision.issues
        : [];
      const glossary = (job && (job.glossary || result.glossary)) || [];
      const stats = [
        [counts.pages ?? '—', t('pages')],
        [counts.figures ?? '—', t('figures')],
        [counts.tables ?? '—', t('tables')],
        [counts.equations ?? '—', t('equations')],
      ];
      const row = (name, desc, url, label, primary) => h('div', { className: 'pt-file-row', key: name },
        h('div', null, h('b', null, name), h('span', null, desc)),
        h('a', { className: 'pt-btn small' + (primary ? ' primary' : ''), href: url }, label),
      );
      return h('div', { className: 'pt-tab-body' },
        result.renderFallback ? h('div', { className: 'pt-note' }, t('fallbackNote')) : null,
        quality
          ? h('div', { className: 'pt-quality-pane ' + (quality.status === 'blocked' ? 'blocked' : quality.status === 'warn' ? 'warn' : 'passed') },
            h('b', null, qualityStatusLabel(t, quality.status)),
            quality.reason ? h('p', null, t('qualityReason') + ': ' + quality.reason) : null,
            h('div', { className: 'pt-quality-meta' },
              h('span', null, t('qualityChecked') + ': ' + (Number.isFinite(Number(quality.checked)) ? quality.checked : '—')),
              h('span', null, t('qualityIssues') + ': ' + (Number.isFinite(Number(quality.issues)) ? quality.issues : '—')),
              visionIssues.length ? h('span', null, t('qualityVision') + ': ' + visionIssues.length) : null,
            ),
            visionIssues.length
              ? h('ul', { className: 'pt-quality-list' }, visionIssues.slice(0, 6).map((issue, index) => h('li', { key: index },
                (issue && issue.page ? 'p.' + issue.page + ' · ' : '')
                + String([issue && issue.code, issue && (issue.detail || issue.message)].filter(Boolean).join(' · ')).slice(0, 240))))
              : null,
          )
          : null,
        h('div', { className: 'pt-note' }, t('assetNote') + (result.pdfEngine ? '  PDF engine: ' + result.pdfEngine + '.' : '')),
        h('div', { className: 'pt-stats' }, stats.map(([value, label]) => h('div', { className: 'pt-stat', key: label }, h('b', null, String(value)), h('span', null, label)))),
        h('div', { className: 'pt-stats' },
          h('div', { className: 'pt-stat' }, h('b', null, String(counts.translated_blocks ?? '—')), h('span', null, t('blocks'))),
          h('div', { className: 'pt-stat' }, h('b', null, String(counts.verified_terms ?? '—')), h('span', null, t('verified'))),
          h('div', { className: 'pt-stat' }, h('b', null, String(counts.glossary_terms ?? glossary.length)), h('span', null, t('glossary'))),
          h('div', { className: 'pt-stat' }, h('b', null, String(result.elapsedMs ? Math.round(result.elapsedMs / 1000) + 's' : '—')), h('span', null, t('completed'))),
        ),
        h('div', { className: 'pt-files' },
          row('translated.html', t('fileHtmlDesc'), fileUrl(jobId, 'translated.html', true), t('downloadHtml'), true),
          files['translated.pdf'] ? row('translated.pdf', t('filePdfDesc'), fileUrl(jobId, 'translated.pdf', true), t('downloadPdf')) : null,
          files['translated.md'] ? row('translated.md', 'Markdown', fileUrl(jobId, 'translated.md', true), t('downloadMd')) : null,
          row('translations.json', t('fileTranslationsDesc'), fileUrl(jobId, 'translations.json', true), t('downloadGlossary')),
          row('assets/manifest.json', t('fileManifestDesc'), fileUrl(jobId, 'assets/manifest.json', true), t('downloadManifest')),
          row('extraction.json', t('fileExtractionDesc'), fileUrl(jobId, 'extraction.json', true), t('download')),
        ),
        (result.warnings || []).length ? h('div', { className: 'pt-note warn', style: { marginTop: 12 } }, t('warnings') + ': ' + result.warnings.join(' · ')) : null,
        h('p', { className: 'pt-muted', style: { marginTop: 10 } }, t('deleteHint')),
      );
    }

    function WindowEmpty(props) {
      const { t, uploading, onDropUpload } = props;
      const [over, setOver] = useState(false);
      const fileInput = useRef(null);
      const pick = () => {
        if (fileInput.current) fileInput.current.click();
      };
      return h('div', {
        className: 'pt-win-empty' + (over ? ' over' : ''),
        role: 'button',
        tabIndex: 0,
        onClick: pick,
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            pick();
          }
        },
        onDragOver: (event) => { event.preventDefault(); setOver(true); },
        onDragLeave: () => setOver(false),
        onDrop: (event) => {
          event.preventDefault();
          event.stopPropagation();
          setOver(false);
          onDropUpload(event.dataTransfer ? event.dataTransfer.files : null);
        },
      },
        h('div', { className: 'pt-pane-icon' }, h(UiIcon, { name: 'doc', size: 24 })),
        h('h3', null, uploading ? t('uploading') : t('windowEmptyTitle')),
        h('p', null, t('windowEmptyHint')),
        h('p', { className: 'pt-muted', style: { margin: 0 } }, t('railHint')),
        h('button', {
          type: 'button',
          className: 'pt-btn primary',
          onClick: (event) => { event.stopPropagation(); pick(); },
          disabled: Boolean(uploading),
        }, h(UiIcon, { name: 'upload', size: 14 }), t('uploadPdf')),
        h('input', {
          ref: fileInput,
          type: 'file',
          accept: '.pdf,.docx',
          multiple: true,
          style: { display: 'none' },
          title: t('dropHint'),
          onChange: (event) => {
            // Snapshot the live FileList before resetting the input value.
            const files = Array.from(event.target.files || []);
            event.target.value = '';
            onDropUpload(files);
          },
        }),
      );
    }

    function JobProgressPane(props) {
      const { t, job, onCancelJob } = props;
      const logs = (job && job.logs) || [];
      return h('div', { className: 'pt-job-center' },
        h('div', { className: 'pt-card' },
          h('h3', null,
            h('span', { className: 'pt-card-title' }, job.sourceName || t('historyJob')),
            h('span', { className: 'pt-badge' }, jobStatusLabel(t, job.status)),
          ),
          h('div', { className: 'pt-bar' }, h('i', { style: { width: roundPercent(job.progress) + '%' } })),
          h('div', { className: 'pt-muted', style: { marginTop: 7 } },
            (phaseLabel(t, job.phase) ? phaseLabel(t, job.phase) + ' · ' : '') + roundPercent(job.progress) + '%'
            + (job.message ? ' · ' + job.message : '')),
          job.error ? h('div', { className: 'pt-error', style: { marginTop: 10 } }, job.error) : null,
          h('div', { className: 'pt-note', style: { marginTop: 10 } }, t('jobNoDoc')),
          jobRunning(job) ? h('button', { type: 'button', className: 'pt-btn danger', style: { marginTop: 4 }, onClick: () => onCancelJob(job.id) }, t('cancel')) : null,
          h('div', { className: 'pt-logs' },
            h('details', { open: jobRunning(job) },
              h('summary', null, t('logs') + ' (' + logs.length + ')'),
              h('pre', null, logs.slice(-60).map((line) => '[' + new Date(line.time).toLocaleTimeString() + '] ' + line.text).join('\n')),
            ),
          ),
        ),
      );
    }

    /*
     * Settled-but-not-readable pane (PT-04 §1/§4): shown when a job is
     * `completed` but `translationReady` is false — normally a blocked quality
     * gate. It shows stage, progress and translated-block counts (never the
     * half-built compare content) plus the reason and a "translate again"
     * action when the viewer is document-scoped.
     */
    function QualityPane(props) {
      const { t, job, blocked, onRetry, retrying, onShowFiles, onOpenReader } = props;
      const gate = qualityGateOf(job);
      const phase = job ? job.phase : '';
      const progress = roundPercent(job && job.progress);
      const counts = job && job.result && job.result.counts ? job.result.counts : {};
      const translatedBlocks = counts.translated_blocks;
      const reason = gate && (gate.reason || gate.message) ? String(gate.reason || gate.message) : '';
      // This pane is only mounted for a settled translation that is NOT
      // readable; `blocked` is the primary rendering even if the host exposed a
      // slightly different gate status.
      const status = blocked ? 'blocked' : gate && gate.status ? gate.status : 'warn';
      return h('div', { className: 'pt-job-center' },
        h('div', { className: 'pt-card' },
          h('h3', null,
            h('span', { className: 'pt-card-title' }, (job && job.sourceName) || t('historyJob')),
            h('span', { className: 'pt-badge ' + status }, qualityStatusLabel(t, status)),
          ),
          h('div', { className: 'pt-bar' }, h('i', { style: { width: progress + '%' } })),
          h('div', { className: 'pt-muted', style: { marginTop: 7 } },
            (phaseLabel(t, phase) ? phaseLabel(t, phase) + ' · ' : '') + progress + '%'
            + (job && job.message ? ' · ' + job.message : '')),
          h('div', { className: 'pt-quality-pane ' + status },
            h('b', null, blocked ? t('qualityBlockedTitle') : t('qualityWarnTitle')),
            h('p', null, reason || t('qualityBlockedHint')),
            h('div', { className: 'pt-quality-meta' },
              h('span', null, t('qualityChecked') + ': ' + (gate && Number.isFinite(Number(gate.checked)) ? String(gate.checked) : '—')),
              h('span', null, t('qualityIssues') + ': ' + (gate && Number.isFinite(Number(gate.issues)) ? String(gate.issues) : '—')),
              translatedBlocks !== undefined && translatedBlocks !== null
                ? h('span', null, t('translatedBlocks') + ': ' + String(translatedBlocks))
                : null,
            ),
            onShowFiles
              ? h('div', null, h('button', { type: 'button', className: 'pt-btn small', onClick: onShowFiles }, t('qualitySummary')))
              : null,
          ),
          blocked
            ? h('div', { className: 'pt-actions' },
              h('button', {
                type: 'button',
                className: 'pt-btn primary small',
                disabled: Boolean(retrying) || typeof onRetry !== 'function',
                title: typeof onRetry === 'function' ? '' : t('retryUnavailableHint'),
                onClick: typeof onRetry === 'function' ? onRetry : undefined,
              }, retrying ? t('starting') : t('retryTranslate')),
              // PT-04 lead decision: the gate only blocks the automatic open;
              // a manual open stays possible and keeps the warning strip.
              typeof onOpenReader === 'function'
                ? h('button', { type: 'button', className: 'pt-btn small', onClick: onOpenReader }, t('readAnyway'))
                : null)
            : null,
          job && job.error ? h('div', { className: 'pt-error', style: { marginTop: 10 } }, job.error) : null,
        ),
      );
    }

    function TranslationOptionsCard(props) {
      const { t, doc, targetLang, setTargetLang, maxTerms, setMaxTerms, onStart, busy, running, onCancelJob, blocked } = props;
      const status = doc ? docStatus(doc) : '';
      // A blocked quality gate is the one case where a settled translation can
      // be started again from this card (PT-04 §4).
      const disabled = !doc || Boolean(busy) || Boolean(running) || (status === 'translated' && !blocked);
      const title = !doc
        ? t('selectFirst')
        : status === 'translated'
          ? blocked ? t('qualityBlockedHint') : t('alreadyTranslated')
          : status === 'running'
            ? t('translating')
            : '';
      return h('div', { className: 'pt-card' },
        h('h3', null,
          h('span', { className: 'pt-card-title' }, t('options')),
          doc ? h('span', { className: 'pt-pill', title: doc.name }, doc.name) : h('span', { className: 'pt-pill' }, t('noTarget')),
        ),
        !doc ? h('div', { className: 'pt-note' }, t('noTargetHint')) : null,
        h('div', { className: 'pt-field', style: { marginTop: doc ? 0 : 11 } },
          h('label', { htmlFor: 'pt-target-lang' }, t('targetLang')),
          h('select', {
            id: 'pt-target-lang',
            className: 'pt-select',
            value: targetLang,
            onChange: (event) => setTargetLang(event.target.value),
          }, TARGET_LANGS.map(([value, label]) => h('option', { key: value, value }, label))),
        ),
        h('div', { className: 'pt-field' },
          h('label', { htmlFor: 'pt-max-terms' }, t('glossarySize')),
          h('select', {
            id: 'pt-max-terms',
            className: 'pt-select',
            value: String(normalizeMaxTerms(maxTerms)),
            onChange: (event) => setMaxTerms(event.target.value),
          }, MAX_TERM_OPTIONS.map((value) => h('option', { key: value, value: String(value) },
            value === 0 ? t('glossarySizeAuto') : String(value)))),
          h('div', { className: 'pt-muted', style: { marginTop: 4, fontSize: 11, lineHeight: 1.5 } }, t('glossarySizeHint')),
        ),
        h('div', { className: 'pt-actions' },
          h('button', {
            type: 'button',
            className: 'pt-btn primary',
            style: { flex: 1 },
            onClick: onStart,
            disabled,
            title,
          }, busy ? t('starting') : t('start')),
          running && doc ? h('button', {
            type: 'button',
            className: 'pt-btn danger',
            onClick: () => onCancelJob(docJobId(doc)),
          }, t('cancel')) : null,
        ),
      );
    }

    function JobsCard(props) {
      const { t, jobs, currentJob, onOpenJob, onCancelJob, onDeleteJob, onRefresh } = props;
      return h('div', { className: 'pt-card' },
        h('h3', null,
          h('span', { className: 'pt-card-title' }, t('queue')),
          h('button', { type: 'button', className: 'pt-btn ghost small', onClick: onRefresh, title: t('refresh') },
            h(UiIcon, { name: 'refresh', size: 13 })),
        ),
        h('div', { className: 'pt-muted', style: { marginBottom: 5 } }, t('currentJob')),
        currentJob
          ? h('div', { style: { marginBottom: 8 } },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
              h('span', { className: 'pt-doc-name', title: currentJob.sourceName }, currentJob.sourceName || t('historyJob')),
              h('span', {
                className: 'pt-doc-badge ' + (currentJob.status === 'failed' ? 'failed' : currentJob.status === 'completed' ? 'translated' : 'running'),
              }, jobStatusLabel(t, currentJob.status)),
            ),
            h('div', { className: 'pt-bar', style: { margin: '6px 0 4px' } }, h('i', { style: { width: roundPercent(currentJob.progress) + '%' } })),
            h('div', { className: 'pt-muted' },
              (phaseLabel(t, currentJob.phase) ? phaseLabel(t, currentJob.phase) + ' · ' : '')
              + roundPercent(currentJob.progress) + '%'
              + (currentJob.message ? ' · ' + currentJob.message : '')),
            jobRunning(currentJob)
              ? h('div', { className: 'pt-actions', style: { marginTop: 7 } },
                h('button', { type: 'button', className: 'pt-btn small danger', onClick: () => onCancelJob(currentJob.id) }, t('cancel')))
              : null,
            h('div', { className: 'pt-logs' },
              h('details', { open: jobRunning(currentJob) },
                h('summary', null, t('logs') + ' (' + (currentJob.logs || []).length + ')'),
                h('pre', null, (currentJob.logs || []).slice(-40).map((line) => '[' + new Date(line.time).toLocaleTimeString() + '] ' + line.text).join('\n')),
              ),
            ),
          )
          : h('div', { className: 'pt-muted', style: { marginBottom: 8 } }, t('noCurrentJob')),
        h('div', { className: 'pt-muted', style: { margin: '6px 0 4px' } }, t('history')),
        jobs.length === 0
          ? h('div', { className: 'pt-muted' }, t('noHistory'))
          : h('div', { className: 'pt-history' }, jobs.slice(0, 20).map((job) => {
            // Only settled jobs can be deleted; queued/running jobs must be
            // cancelled first (the host rejects DELETE with 409 otherwise).
            const settled = !jobRunning(job);
            return h('div', { key: job.id, className: 'pt-history-row' },
              h('button', {
                type: 'button',
                className: 'pt-history-open',
                onClick: () => onOpenJob(job),
                title: job.sourceName,
              },
                h('span', { className: 'hn' },
                  job.docId ? h(UiIcon, { name: 'folder', size: 12, style: { flex: 'none', opacity: 0.7 } }) : null,
                  job.sourceName || t('historyJob'),
                ),
                h('span', { className: 'hs' + (job.status === 'failed' ? ' error' : '') }, jobStatusLabel(t, job.status)),
              ),
              settled && onDeleteJob
                ? h('button', {
                  type: 'button',
                  className: 'pt-history-del',
                  title: t('deleteJob') + ' — ' + t('deleteJobHint'),
                  'aria-label': t('deleteJob') + ': ' + (job.sourceName || job.id),
                  onClick: (event) => {
                    event.stopPropagation();
                    onDeleteJob(job);
                  },
                }, h(UiIcon, { name: 'trash', size: 12 }))
                : null,
            );
          })),
      );
    }

    /*
     * Compact skill dock for the console right sidebar (WORKBENCH-UX-03).
     * Edits the plugin runtime skill store through the public skills API only;
     * every failure path degrades to a readable empty state (no throw) so the
     * console keeps working when the host has not been reloaded yet.
     */
    function SkillDockPanel(props) {
      const { t, syncTick, onMutated, showToast } = props;
      const tRef = useRef(t);
      tRef.current = t;
      const [panel, setPanel] = useState({ loading: false, error: '', items: [], selectedId: '', creating: false });
      // PT-08 §H1/§5: preview selection. `null` = auto (every enabled workflow
      // skill, the legacy behavior); an array (possibly empty) = explicit subset.
      const [pick, setPick] = useState(null);
      const [form, setForm] = useState({ title: '', description: '', scope: 'workflow', enabled: true, content: '' });
      const [saving, setSaving] = useState(false);
      const [status, setStatus] = useState('');
      const [preview, setPreview] = useState({ mode: 'chat', text: '', skills: [], chars: 0, error: '', running: false, loaded: false, fallback: false, explicit: false, selectedCount: 0 });

      // Only enabled workflow skills can be put into the host `skills` body.
      const pickableSkills = useMemo(() => (panel.items || []).filter((item) => (
        item && item.id && item.enabled && item.scope !== 'base'
      )), [panel.items]);
      const pickableIds = useMemo(() => pickableSkills.map((item) => item.id), [pickableSkills]);

      const load = useCallback(async () => {
        setPanel((previous) => ({ ...previous, loading: true }));
        try {
          const data = await request(BASE + 'api/skills');
          const items = Array.isArray(data && data.skills) ? data.skills.slice() : [];
          setPanel((previous) => {
            const keep = previous.selectedId && items.some((item) => item.id === previous.selectedId);
            return {
              loading: false,
              error: '',
              items,
              selectedId: keep ? previous.selectedId : '',
              creating: keep ? false : previous.creating,
            };
          });
          // Drop explicit picks that are no longer enabled workflow skills; auto
          // (`null`) needs no pruning because it always means "all enabled".
          const known = new Set(items.filter((item) => (
            item && item.id && item.enabled && item.scope !== 'base'
          )).map((item) => item.id));
          setPick((previous) => (previous === null ? previous : previous.filter((id) => known.has(id))));
          setStatus(items.length
            ? tRef.current('skillsDockTitle') + ': ' + items.length
            : tRef.current('skillEmpty'));
        } catch (problem) {
          const message = problem && (problem.status === 404 || problem.status === 405)
            ? tRef.current('skillApiMissing')
            : String((problem && problem.message) || problem || tRef.current('skillLoadFailed'));
          setPanel({ loading: false, error: message, items: [], selectedId: '', creating: false });
          setStatus(message);
        }
      }, []);

      useEffect(() => { void load(); }, [load, syncTick]);

      const select = useCallback(async (skillId) => {
        if (!skillId) return;
        setPanel((previous) => ({ ...previous, selectedId: skillId, creating: false }));
        try {
          const data = await request(BASE + 'api/skills/' + encodeURIComponent(skillId));
          const skill = data && data.skill;
          if (!skill) throw new Error(tRef.current('skillLoadFailed'));
          setForm({
            title: skill.title || '',
            description: skill.description || '',
            scope: skill.scope === 'base' ? 'base' : 'workflow',
            enabled: Boolean(skill.enabled),
            content: skill.content || '',
          });
          setStatus(skill.id + ' · ' + tRef.current('skillEnabledLabel') + ': ' + (skill.enabled ? '✓' : '—'));
        } catch (problem) {
          setStatus(String((problem && problem.message) || problem || ''));
        }
      }, []);

      const startNew = useCallback(() => {
        setPanel((previous) => ({ ...previous, selectedId: '', creating: true }));
        setForm({ title: '', description: '', scope: 'workflow', enabled: true, content: '' });
        setStatus(tRef.current('skillNew'));
      }, []);

      const save = useCallback(async () => {
        if (saving) return;
        const title = String(form.title || '').trim();
        const content = String(form.content || '');
        if (!title || title.length > 120) { setStatus(tRef.current('skillRequiredTitle')); return; }
        // PT-07 §B2: skill injection has no character/token budget any more;
        // the UI mirrors the host's 200000-char store limit (not an injection cap).
        if (!content || content.length > 200000) { setStatus(tRef.current('skillRequiredContent')); return; }
        const creating = panel.creating || !panel.selectedId;
        const payload = {
          title,
          description: String(form.description || '').trim(),
          scope: form.scope === 'base' ? 'base' : 'workflow',
          enabled: Boolean(form.enabled),
          content,
        };
        setSaving(true);
        try {
          const path = creating ? BASE + 'api/skills' : BASE + 'api/skills/' + encodeURIComponent(panel.selectedId);
          const data = await request(path, { method: creating ? 'POST' : 'PATCH', body: JSON.stringify(payload) });
          const skill = data && data.skill;
          const savedId = (skill && skill.id) || panel.selectedId;
          setPanel((previous) => ({ ...previous, creating: false, selectedId: savedId }));
          await load();
          if (savedId) await select(savedId);
          if (showToast) showToast(tRef.current('skillSaved'));
          if (onMutated) onMutated();
        } catch (problem) {
          setStatus(String((problem && problem.message) || problem || tRef.current('skillLoadFailed')));
        } finally {
          setSaving(false);
        }
      }, [form, load, onMutated, panel.creating, panel.selectedId, saving, select, showToast]);

      const toggleEnabled = useCallback(async (item) => {
        if (!item || !item.id) return;
        try {
          await request(BASE + 'api/skills/' + encodeURIComponent(item.id), {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !item.enabled }),
          });
          if (onMutated) onMutated();
          await load();
        } catch (problem) {
          setStatus(String((problem && problem.message) || problem || ''));
        }
      }, [load, onMutated]);

      const remove = useCallback(async () => {
        const skillId = panel.selectedId;
        if (!skillId) return;
        const title = String(form.title || skillId);
        if (typeof window.confirm === 'function' && !window.confirm(tRef.current('skillConfirmDelete') + '\n' + title)) return;
        try {
          await request(BASE + 'api/skills/' + encodeURIComponent(skillId), { method: 'DELETE' });
          setPanel((previous) => ({ ...previous, selectedId: '', creating: false }));
          setForm({ title: '', description: '', scope: 'workflow', enabled: true, content: '' });
          await load();
          if (showToast) showToast(tRef.current('skillDeleted'));
          if (onMutated) onMutated();
        } catch (problem) {
          setStatus(String((problem && problem.message) || problem || ''));
        }
      }, [form.title, load, onMutated, panel.selectedId, showToast]);

      const restore = useCallback(async () => {
        try {
          const data = await request(BASE + 'api/skills/restore', { method: 'POST', body: JSON.stringify({}) });
          const restored = Array.isArray(data && data.restored) ? data.restored : [];
          await load();
          if (showToast) {
            showToast(restored.length
              ? tRef.current('skillRestored') + ' × ' + restored.length
              : tRef.current('skillRestoreNone'));
          }
          if (onMutated) onMutated();
        } catch (problem) {
          setStatus(String((problem && problem.message) || problem || ''));
        }
      }, [load, onMutated, showToast]);

      /* ---- PT-08 §5: multi-select preview selection ---------------------- */
      const pickAll = useCallback(() => { setPick(pickableIds.slice()); }, [pickableIds]);
      const pickClear = useCallback(() => { setPick([]); }, []);
      const pickAuto = useCallback(() => { setPick(null); }, []);
      const togglePick = useCallback((skillId) => {
        if (!skillId || pickableIds.indexOf(skillId) < 0) return;
        const next = pick === null
          ? pickableIds.slice()
          : pick.filter((id) => pickableIds.indexOf(id) >= 0);
        const at = next.indexOf(skillId);
        if (at >= 0) next.splice(at, 1);
        else next.push(skillId);
        setPick(next);
      }, [pick, pickableIds]);

      const previewErrorText = useCallback((problem) => {
        if (problem && (problem.status === 404 || problem.status === 405)) return tRef.current('skillApiMissing');
        return String((problem && problem.message) || problem || '');
      }, []);

      // Shared response -> state mapping for the new and the legacy preview call.
      const applyPreview = useCallback((mode, data, meta) => {
        const context = (data && data.context) || {};
        const text = String(context.text || '');
        // `budget.usedChars` is only the injected character count now (the
        // host reports maxChars:0 / unlimited:true); never show a budget cap.
        const chars = context.budget && Number.isFinite(Number(context.budget.usedChars))
          ? Number(context.budget.usedChars)
          : text.length;
        setPreview({
          mode,
          text,
          skills: Array.isArray(context.skills) ? context.skills : [],
          chars,
          error: '',
          running: false,
          loaded: true,
          fallback: Boolean(meta && meta.fallback),
          explicit: Boolean(meta && meta.explicit),
          selectedCount: Math.max(0, Number(meta && meta.selectedCount) || 0),
        });
      }, []);

      const runPreview = useCallback(async () => {
        const mode = preview.mode === 'code' ? 'code' : 'chat';
        const explicit = pick !== null;
        const requested = explicit ? pick.slice() : [];
        // §H1: only an explicit selection sends `skills`; auto keeps the legacy
        // `{mode}` body (meaning: every enabled workflow skill).
        const body = { mode };
        if (explicit) body.skills = requested;
        setPreview((previous) => ({ ...previous, running: true, error: '' }));
        try {
          const data = await request(BASE + 'api/skills/preview', { method: 'POST', body: JSON.stringify(body) });
          applyPreview(mode, data, { fallback: false, explicit, selectedCount: requested.length });
        } catch (problem) {
          const legacyHost = explicit && problem && (problem.status === 400 || problem.status === 404);
          if (!legacyHost) {
            setPreview({
              mode, text: '', skills: [], chars: 0, error: previewErrorText(problem),
              running: false, loaded: true, fallback: false, explicit, selectedCount: requested.length,
            });
            return;
          }
          // Older host: the explicit `skills` body is unknown/rejected. Fall back
          // to the legacy `{mode}` call so the preview keeps working, and show
          // the user that the explicit selection was not applied.
          try {
            const data = await request(BASE + 'api/skills/preview', { method: 'POST', body: JSON.stringify({ mode }) });
            applyPreview(mode, data, { fallback: true, explicit, selectedCount: requested.length });
          } catch (legacyProblem) {
            setPreview({
              mode, text: '', skills: [], chars: 0, error: previewErrorText(legacyProblem),
              running: false, loaded: true, fallback: false, explicit, selectedCount: requested.length,
            });
          }
        }
      }, [pick, preview.mode, applyPreview, previewErrorText]);

      const showEditor = panel.creating || Boolean(panel.selectedId);
      const previewIds = (preview.skills || []).map((item) => item && item.id).filter(Boolean);
      const injectedChars = Number.isFinite(Number(preview.chars)) ? Number(preview.chars) : 0;
      const pickSummary = pick === null
        ? t('skillPickSummaryAuto')
        : pick.length
          ? formatTemplate(t('skillPickSummaryCount'), { n: pick.length })
          : t('skillPickSummaryNone');
      const pickSummaryTitle = pick === null
        ? t('skillPickSummaryAuto')
        : pick.length
          ? pick.map((id) => {
            const found = pickableSkills.find((item) => item.id === id);
            return found ? (found.title || found.id) : id;
          }).join(', ')
          : t('skillPickSummaryNone');
      const previewSelection = preview.explicit
        ? (preview.selectedCount
          ? formatTemplate(t('skillPreviewSelCount'), { n: preview.selectedCount })
          : t('skillPreviewSelNone'))
        : t('skillPreviewSelAuto');

      return h('div', { className: 'pt-skill-dock' },
        h('div', { className: 'pt-skill-toolbar' },
          h('button', { type: 'button', className: 'pt-btn small primary', onClick: startNew }, t('skillNew')),
          h('button', { type: 'button', className: 'pt-btn small', onClick: () => void load(), disabled: panel.loading }, t('skillRefresh')),
          h('button', { type: 'button', className: 'pt-btn small', onClick: () => void restore() }, t('skillRestore')),
        ),
        status ? h('div', { className: 'pt-skill-status' }, status) : null,
        !panel.error && panel.items.length > 0
          ? [
            h('div', { key: 'pickbar', className: 'pt-skill-pickbar' },
              h('span', { className: 'pt-skill-pick-title' }, t('skillInjectLabel')),
              h('span', { className: 'pt-skill-pick-summary', title: pickSummaryTitle }, pickSummary),
              h('button', {
                type: 'button',
                className: 'pt-btn small' + (pick !== null && pickableIds.length > 0 && pick.length === pickableIds.length ? ' active' : ''),
                disabled: pickableIds.length === 0,
                title: t('skillPickAll'),
                onClick: pickAll,
              }, t('skillPickAll')),
              h('button', {
                type: 'button',
                className: 'pt-btn small' + (pick !== null && pick.length === 0 ? ' active' : ''),
                disabled: pickableIds.length === 0,
                title: t('skillPickClear'),
                onClick: pickClear,
              }, t('skillPickClear')),
              h('button', {
                type: 'button',
                className: 'pt-btn small' + (pick === null ? ' active' : ''),
                'aria-pressed': String(pick === null),
                title: t('skillPickAuto'),
                onClick: pickAuto,
              }, t('skillPickAuto')),
            ),
            pickableIds.length
              ? null
              : h('div', { key: 'pickempty', className: 'pt-skill-pick-empty' }, t('skillPickEmpty')),
          ]
          : null,
        panel.error
          ? h('div', { className: 'pt-empty' }, panel.error)
          : panel.items.length === 0
            ? h('div', { className: 'pt-empty' }, t('skillEmpty'))
            : h('div', { className: 'pt-skill-list', role: 'list' }, panel.items.map((item) => {
              const selectable = Boolean(item.enabled) && item.scope !== 'base' && Boolean(item.id);
              const picked = selectable && (pick === null || pick.indexOf(item.id) >= 0);
              return h('div', {
                key: item.id,
                role: 'listitem',
                className: 'pt-skill-row' + (panel.selectedId === item.id ? ' active' : '') + (item.enabled ? '' : ' off'),
                title: item.title || item.id,
                onClick: () => void select(item.id),
              },
                selectable
                  ? h('input', {
                    type: 'checkbox',
                    className: 'pt-skill-pick',
                    checked: picked,
                    title: t('skillPickRowLabel') + ': ' + (item.title || item.id),
                    'aria-label': t('skillPickRowLabel') + ': ' + (item.title || item.id),
                    onClick: (event) => event.stopPropagation(),
                    onChange: () => togglePick(item.id),
                  })
                  : h('span', {
                    className: 'pt-skill-pick-space',
                    'aria-hidden': 'true',
                    title: item.scope === 'base' ? t('skillPickBaseAlways') : t('skillPickDisabledHint'),
                  }),
                h('span', { className: 'pt-scope-badge ' + (item.scope === 'base' ? 'base' : 'workflow') }, item.scope === 'base' ? 'base' : 'workflow'),
                h('span', { className: 'pt-skill-main' },
                  h('span', { className: 'pt-skill-name' }, item.title || item.id),
                  h('span', { className: 'pt-skill-meta' },
                    item.id + (Number.isFinite(Number(item.bytes)) ? ' · ' + formatBytes(item.bytes) : '')),
                ),
                item.builtin ? h('span', { className: 'pt-skill-builtin' }, t('skillBuiltin')) : null,
                h('input', {
                  type: 'checkbox',
                  className: 'pt-skill-toggle',
                  checked: Boolean(item.enabled),
                  title: t('skillEnabledLabel'),
                  'aria-label': t('skillEnabledLabel') + ': ' + (item.title || item.id),
                  onClick: (event) => event.stopPropagation(),
                  onChange: () => void toggleEnabled(item),
                }),
              );
            })),
        h('div', { className: 'pt-skill-editor' },
          showEditor
            ? [
              h('div', { key: 'title', className: 'pt-field' },
                h('label', { htmlFor: 'pt-skill-title' }, t('skillTitleLabel')),
                h('input', {
                  id: 'pt-skill-title',
                  className: 'pt-input',
                  value: form.title,
                  maxLength: 120,
                  onChange: (event) => setForm((previous) => ({ ...previous, title: event.target.value })),
                }),
              ),
              h('div', { key: 'desc', className: 'pt-field' },
                h('label', { htmlFor: 'pt-skill-desc' }, t('skillDescLabel')),
                h('input', {
                  id: 'pt-skill-desc',
                  className: 'pt-input',
                  value: form.description,
                  maxLength: 1000,
                  onChange: (event) => setForm((previous) => ({ ...previous, description: event.target.value })),
                }),
              ),
              h('div', { key: 'scope', className: 'pt-field' },
                h('label', { htmlFor: 'pt-skill-scope' }, t('skillScopeLabel')),
                h('select', {
                  id: 'pt-skill-scope',
                  className: 'pt-select',
                  value: form.scope,
                  onChange: (event) => setForm((previous) => ({ ...previous, scope: event.target.value })),
                },
                  h('option', { value: 'workflow' }, t('skillScopeWorkflow')),
                  h('option', { value: 'base' }, t('skillScopeBase')),
                ),
              ),
              h('label', { key: 'enabled', className: 'pt-skill-enabled' },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(form.enabled),
                  onChange: (event) => setForm((previous) => ({ ...previous, enabled: event.target.checked })),
                }),
                h('span', null, t('skillEnabledLabel')),
              ),
              h('div', { key: 'content', className: 'pt-field' },
                h('label', { htmlFor: 'pt-skill-content' }, t('skillContentLabel')),
                h('textarea', {
                  id: 'pt-skill-content',
                  className: 'pt-input pt-skill-content',
                  rows: 7,
                  value: form.content,
                  maxLength: 200000,
                  spellCheck: false,
                  onChange: (event) => setForm((previous) => ({ ...previous, content: event.target.value })),
                }),
              ),
              h('div', { key: 'actions', className: 'pt-actions' },
                h('button', {
                  type: 'button',
                  className: 'pt-btn primary small',
                  disabled: saving,
                  onClick: () => void save(),
                }, t('skillSave')),
                panel.selectedId
                  ? h('button', { type: 'button', className: 'pt-btn small danger', onClick: () => void remove() }, t('skillDelete'))
                  : null,
              ),
            ]
            : h('div', { className: 'pt-muted pt-skill-editor-empty' }, t('skillSelectHint')),
        ),
        h('div', { className: 'pt-skill-preview' },
          h('div', { className: 'pt-skill-preview-head' },
            h('span', { className: 'pt-skill-preview-title' }, t('skillPreview')),
            h('select', {
              className: 'pt-select pt-skill-preview-mode',
              value: preview.mode,
              'aria-label': t('skillPreview'),
              onChange: (event) => setPreview((previous) => ({ ...previous, mode: event.target.value === 'code' ? 'code' : 'chat' })),
            },
              h('option', { value: 'chat' }, t('skillPreviewChat')),
              h('option', { value: 'code' }, t('skillPreviewCode')),
            ),
            h('button', { type: 'button', className: 'pt-btn small', disabled: preview.running, onClick: () => void runPreview() }, t('skillPreviewRun')),
          ),
          preview.loaded
            ? h('div', { className: 'pt-skill-preview-meta' },
              preview.error
                ? preview.error
                : [
                  h('span', { key: 'chars' },
                    t('skillPreviewInjected') + ' ' + injectedChars + ' ' + t('skillPreviewChars')
                      + ' · ' + t('skillPreviewUnlimited')),
                  h('span', { key: 'ids', className: 'pt-skill-preview-ids' },
                    ' · ' + t('skillPreviewSkills') + ' '
                      + (previewIds.length ? previewIds.join(', ') : '—')),
                  h('span', { key: 'selection', className: 'pt-skill-preview-selection' },
                    ' · ' + t('skillPreviewSelection') + ': ' + previewSelection),
                ],
            )
            : null,
          preview.loaded && !preview.error && preview.fallback
            ? h('div', { className: 'pt-skill-preview-warn' }, t('skillPreviewFallback'))
            : null,
          preview.error
            ? null
            : preview.text
              ? h('pre', { className: 'pt-skill-preview-text' }, preview.text)
              : preview.loaded
                ? h('div', { className: 'pt-skill-preview-empty' }, t('skillPreviewEmpty'))
                : null,
        ),
      );
    }

    /*
     * Paper window (main visual). One viewer instance whose body switches
     * between: empty dropzone, source PDF + translation side pane, slim
     * progress, and the bilingual reader iframe. Tabs keep the previous
     * preview / glossary / downloads / extraction outputs reachable.
     */
    function PaperWindow(props) {
      const {
        t, view, viewTab, onViewTab, readerSrc, sourceUrl,
        compareOn, onToggleCompare, onRefresh, onWriteNotes, onTranslate, translating,
        onCancelView, outputJobId, outputJob, previewReady, previewTick, onRefreshPreview,
        focusMode, onToggleFocus, onDropUpload, uploading, onOpenReader,
      } = props;

      const tabs = [{ id: 'view', label: t('tabView') }];
      if (outputJobId) {
        tabs.push(
          { id: 'preview', label: t('tabPreview') },
          { id: 'glossary', label: t('tabGlossary'), count: ((outputJob && outputJob.glossary) || []).length || null },
          { id: 'files', label: t('tabFiles') },
        );
      }
      const activeTab = tabs.some((tab) => tab.id === viewTab) ? viewTab : 'view';
      const doc = view.kind === 'doc' ? view.doc : null;
      const job = view.kind === 'job' ? view.job : null;
      const title = doc ? doc.name : job ? (job.sourceName || t('historyJob')) : t('windowTitle');
      // PT-04 §4: the gate rides on the public job (list/detail), not on the
      // library document summary; `outputJob` merges both sources on this page.
      const quality = qualityGateOf(outputJob);
      const qualityBlocked = Boolean(quality && quality.status === 'blocked');
      const statusBadge = doc
        ? qualityBlocked
          ? h('span', { className: 'pt-doc-badge failed', title: qualityStatusLabel(t, quality.status) }, t('qualityBlocked'))
          : h('span', { className: 'pt-doc-badge ' + docStatus(doc) }, statusLabel(t, doc))
        : job
          ? h('span', { className: 'pt-badge ' + (qualityBlocked ? 'blocked' : '') }, qualityBlocked ? t('qualityBlocked') : jobStatusLabel(t, job.status))
          : null;
      const subBits = [];
      if (doc) {
        if (view.translation && view.translation.targetLang) subBits.push(t('targetLang') + ' ' + view.translation.targetLang);
        if (view.translation && view.translation.updatedAt) subBits.push(formatTime(view.translation.updatedAt));
        if (view.mode === 'running' && view.progress) subBits.push(view.progress + '%');
      }
      if (job) {
        if (job.targetLang) subBits.push(t('targetLang') + ' ' + job.targetLang);
        if (job.updatedAt) subBits.push(formatTime(job.updatedAt));
      }
      const canWriteNotes = doc ? docHasReader(doc) : jobHasReader(job);
      const notesTitle = canWriteNotes ? t('notesHint') : t('notesDisabledHint');
      const docStatusValue = doc ? docStatus(doc) : '';
      // A blocked quality gate keeps the "translate again" path available: the
      // normal "already translated" state must not trap the user (PT-04 §4).
      const qualityBlockedDoc = Boolean(doc) && qualityBlocked;
      const canTranslate = Boolean(doc) && !translating
        && (['untranslated', 'failed'].includes(docStatusValue) || (docStatusValue === 'translated' && qualityBlockedDoc));
      const translateLabel = docStatusValue === 'running'
        ? t('translating')
        : docStatusValue === 'translated'
          ? qualityBlockedDoc ? t('retryTranslate') : t('alreadyTranslated')
          : docStatusValue === 'failed'
            ? t('retry')
            : t('translate');
      const translateTitle = !doc
        ? t('selectFirst')
        : docStatusValue === 'translated'
          ? qualityBlockedDoc ? t('qualityBlockedHint') : t('alreadyTranslated')
          : docStatusValue === 'running'
            ? t('translating')
            : '';

      let body;
      if (view.kind === 'empty') {
        body = h(WindowEmpty, { t, uploading, onDropUpload });
      } else if (view.kind === 'missing') {
        body = h('div', { className: 'pt-tab-body' }, h('div', { className: 'pt-empty' }, t('docGone')));
      } else if (view.kind === 'job-loading') {
        body = h('div', { className: 'pt-tab-body' }, h('div', { className: 'pt-loading' }, t('loading')));
      } else if (activeTab === 'preview') {
        body = h(PreviewTab, { t, jobId: outputJobId, previewReady, previewTick, onRefreshPreview });
      } else if (activeTab === 'glossary') {
        body = h(GlossaryTab, { t, job: outputJob });
      } else if (activeTab === 'files') {
        body = h(FilesTab, { t, jobId: outputJobId, job: outputJob });
      } else if (view.kind === 'job') {
        body = view.mode === 'reader'
          ? h('div', { className: 'pt-tab-body frame' },
            view.forcedReader
              ? h('div', { className: 'pt-quality-pane blocked', style: { margin: 0, flex: 'none' } },
                h('b', null, t('qualityBlockedTitle')),
                h('p', null, (quality && (quality.reason || quality.message)) || t('qualityBlockedHint')))
              : null,
            h('div', { className: 'pt-frame-wrap' },
              h('iframe', { key: 'reader:' + view.jobId, className: 'pt-frame', src: readerSrc, title: t('reader'), 'data-job': view.jobId })))
          : view.mode === 'blocked'
            ? h(QualityPane, {
              t,
              job: view.job,
              blocked: true,
              onRetry: null,
              retrying: translating,
              onShowFiles: outputJobId ? () => onViewTab('files') : null,
              onOpenReader: onOpenReader || null,
            })
            : h(JobProgressPane, { t, job: view.job, onCancelJob: onCancelView });
      } else if (view.mode === 'blocked') {
        body = h(QualityPane, {
          t,
          job: outputJob,
          blocked: true,
          onRetry: view.kind === 'doc' ? onTranslate : null,
          retrying: translating,
          onShowFiles: outputJobId ? () => onViewTab('files') : null,
          onOpenReader: onOpenReader || null,
        });
      } else if (view.mode === 'reader') {
        body = h('div', { className: 'pt-tab-body frame' },
          view.forcedReader
            ? h('div', { className: 'pt-quality-pane blocked', style: { margin: 0, flex: 'none' } },
              h('b', null, t('qualityBlockedTitle')),
              h('p', null, (quality && (quality.reason || quality.message)) || t('qualityBlockedHint')))
            : null,
          h('div', { className: 'pt-frame-wrap' },
            h('iframe', { key: 'reader:' + view.jobId, className: 'pt-frame', src: readerSrc, title: t('reader'), 'data-doc': doc ? doc.id : '', 'data-job': view.jobId })));
      } else {
        body = [
          view.mode === 'running'
            ? h(SlimProgress, {
              key: 'slim',
              t,
              job: outputJob,
              translation: view.translation,
              onCancel: onCancelView,
            })
            : null,
          h(SourceSplit, {
            key: 'split',
            t,
            view,
            sourceUrl,
            translating,
            onTranslate,
            onCancelView,
          }),
        ];
      }

      return h('section', { className: 'pt-window', 'aria-label': t('windowTitle') },
        h('div', { className: 'pt-win-chrome' },
          h('div', { className: 'pt-win-title-wrap' },
            h('div', { className: 'pt-win-title' },
              h(UiIcon, { name: 'doc', size: 16, style: { flex: 'none', opacity: 0.7 } }),
              h('span', { className: 'name', title }, title),
            ),
            h('div', { className: 'pt-win-sub' },
              statusBadge,
              subBits.map((text, index) => h('span', { key: index, className: text === '·' ? 'sep' : '' }, text)),
              // PT-04 §4: warn keeps the reader usable but surfaces a one-click
              // summary entry (details live in the Files tab); blocked is
              // already shown as the status badge and the blocking pane.
              quality && quality.status === 'warn'
                ? h('button', {
                  type: 'button',
                  className: 'pt-badge warn',
                  title: t('qualityWarnTitle'),
                  onClick: () => onViewTab('files'),
                }, t('qualityWarn') + (Number.isFinite(Number(quality.issues)) ? ' (' + quality.issues + ')' : ''))
                : null,
            ),
          ),
          h('div', { className: 'pt-win-actions' },
            h('button', {
              type: 'button',
              className: 'pt-btn small' + (compareOn ? ' active' : ''),
              onClick: onToggleCompare,
              disabled: !view.reader,
              title: view.reader ? t('compareHint') : t('compareDisabledHint'),
              'aria-pressed': String(Boolean(compareOn)),
            }, h(UiIcon, { name: 'compare', size: 13 }), t('compare')),
            h('button', {
              type: 'button',
              className: 'pt-btn small',
              onClick: onRefresh,
              disabled: view.kind === 'empty' || view.kind === 'missing',
              title: t('refresh'),
            }, h(UiIcon, { name: 'refresh', size: 13 }), t('refresh')),
            h('button', {
              type: 'button',
              className: 'pt-btn small',
              onClick: onWriteNotes,
              disabled: !canWriteNotes,
              title: notesTitle,
            }, h(UiIcon, { name: 'notes', size: 13 }), t('writeNotes')),
            h('button', {
              type: 'button',
              className: 'pt-btn small primary',
              onClick: onTranslate,
              disabled: !canTranslate,
              title: translateTitle,
            }, h(UiIcon, { name: 'translate', size: 13 }), translating ? t('starting') : translateLabel),
            h('button', {
              type: 'button',
              className: 'pt-btn small' + (focusMode ? ' active' : ''),
              onClick: onToggleFocus,
              title: focusMode ? t('exitFocus') : t('focus'),
              'aria-pressed': String(Boolean(focusMode)),
            }, h(UiIcon, { name: 'focus', size: 13 }), focusMode ? t('exitFocus') : t('focus')),
          ),
        ),
        view.kind === 'empty'
          ? null
          : h('div', { className: 'pt-tabs', role: 'tablist' },
            tabs.map((tab) => h('button', {
              key: tab.id,
              type: 'button',
              role: 'tab',
              'aria-selected': String(activeTab === tab.id),
              className: 'pt-tab' + (activeTab === tab.id ? ' active' : ''),
              onClick: () => onViewTab(tab.id),
            }, tab.label, tab.count ? h('span', { className: 'n' }, '(' + tab.count + ')') : null)),
          ),
        h('div', { className: 'pt-win-body' }, body),
      );
    }

    function requestErrorMessage(problem, t) {
      const message = String((problem && problem.message) || problem || '');
      return problem && problem.status === 401 ? message + ' — ' + t('tokenHint') : message;
    }

    /**
     * Environment panel: the single place that explains what the plugin needs
     * from the local machine and installs only what is missing. It is a pure
     * renderer over the host report; every action is a host HTTP route.
     */
    function EnvPanel(props) {
      const { t, lang, env, install, busy, draft, workspace, onDraft, onRecheck, onInstallAll, onCancel, onSaveSettings } = props;
      const loc = (value) => {
        if (!value) return '';
        if (typeof value === 'string') return value;
        return value[lang === 'zh-CN' ? 'zh' : 'en'] || value.en || value.zh || '';
      };
      const statusTone = !env ? 'tone-warn' : env.ok ? (env.degraded && env.degraded.length ? 'tone-warn' : 'tone-ok') : 'tone-err';
      const statusText = !env
        ? t('envStatusUnknown')
        : env.ok
          ? (env.degraded && env.degraded.length ? t('envStatusDegraded') : t('envStatusReady'))
          : t('envStatusMissing').replace('{n}', String((env.blocking || []).length));
      const needsInstall = Array.isArray(env?.needsInstall) ? env.needsInstall : [];
      const installing = Boolean(install && install.status === 'running');
      const sourceLabel = (source) => {
        if (source === 'config') return t('envSourceConfig');
        if (source === 'managed') return t('envSourceManaged');
        if (source === 'PATH' || source === 'py-launcher') return t('envSourcePath');
        if (source === 'common') return t('envSourceCommon');
        return t('envSourceNone');
      };
      const items = Array.isArray(env?.items) ? env.items : [];
      return h('div', { className: 'pt-env' },
        h('div', { className: 'pt-env-head' },
          h('div', null,
            h('div', { className: 'pt-env-title' }, h(UiIcon, { name: 'plug', size: 13 }), ' ', t('envTitle')),
            h('div', { className: 'pt-env-sub' }, t('envSub')),
          ),
          h('button', {
            type: 'button',
            className: 'pt-btn ghost small',
            onClick: onRecheck,
            disabled: busy,
            title: t('envCheck'),
          }, h(UiIcon, { name: 'refresh', size: 13 }), ' ', busy ? t('envChecking') : t('envCheck')),
        ),
        h('div', { className: 'pt-env-status ' + statusTone }, statusText),
        items.length === 0
          ? null
          : h('div', { style: { display: 'grid', gap: '8px' } }, items.map((item) => {
            const ok = item.status === 'ok';
            return h('div', { key: item.id, className: 'pt-env-item' + (ok ? '' : ' missing') },
              h('div', { className: 'pt-env-item-row' },
                h('div', { className: 'pt-env-item-name' },
                  h('span', { className: 'pt-env-badge ' + (ok ? 'ok' : 'missing') }, ok ? t('envItemOk') : t('envItemMissing')),
                  h('span', null, loc(item.title)),
                  h('span', { className: 'pt-env-badge' }, item.level === 'blocking' ? t('envItemRequired') : t('envItemOptional')),
                ),
                item.installable
                  ? h('button', {
                    type: 'button',
                    className: 'pt-btn ghost small',
                    disabled: installing || busy,
                    onClick: () => onInstallAll([item.id]),
                  }, t('envApply'))
                  : null,
              ),
              h('div', { className: 'pt-env-item-why' }, loc(item.why)),
              h('div', { className: 'pt-env-item-meta' },
                item.version ? `${t('envVersion')}: ${item.version}` : null,
                item.version && item.path ? ' · ' : null,
                item.path ? `${t('envPath')}: ${item.path}` : null,
                item.path || item.version ? ' · ' : null,
                `${t('envSource')}: ${sourceLabel(item.source)}`,
              ),
              item.status !== 'ok' && item.hint
                ? h('div', { className: 'pt-env-hint' }, loc(item.hint))
                : null,
              item.status !== 'ok' && item.detail
                ? h('div', { className: 'pt-env-item-meta' }, item.detail)
                : null,
            );
          })),
        h('div', { className: 'pt-env-form' },
          h('div', { className: 'pt-env-field' },
            h('span', null, t('envInstallMode')),
            h('select', {
              value: draft.mode,
              disabled: installing,
              onChange: (event) => onDraft({ mode: event.target.value }),
            },
              h('option', { value: 'plugin' }, t('envModePlugin')),
              h('option', { value: 'custom' }, t('envModeCustom')),
              h('option', { value: 'system' }, t('envModeSystem')),
            ),
          ),
          draft.mode === 'system'
            ? null
            : h('div', { className: 'pt-env-field' },
              h('span', null, t('envDirLabel')),
              h('input', {
                type: 'text',
                value: draft.dir,
                disabled: installing || draft.mode !== 'custom',
                placeholder: env?.install?.dir || '',
                onChange: (event) => onDraft({ dir: event.target.value, mode: 'custom' }),
              }),
              h('div', { className: 'pt-env-item-meta' }, t('envDirHint').replace('{dir}', String(env?.install?.dir || ''))),
            ),
          h('div', { className: 'pt-env-field' },
            h('span', null, t('envMirrorLabel')),
            h('select', {
              value: draft.mirrorId,
              disabled: installing,
              onChange: (event) => onDraft({ mirrorId: event.target.value }),
            }, (env?.mirrors || []).map((mirror) => h('option', { key: mirror.id, value: mirror.id }, loc(mirror.title)))),
          ),
          h('div', { className: 'pt-env-actions' },
            h('button', {
              type: 'button',
              className: 'pt-btn',
              disabled: installing || busy || needsInstall.length === 0,
              onClick: () => onInstallAll(null),
            }, installing ? t('envInstalling') : t('envInstallMissing')),
            installing
              ? h('button', { type: 'button', className: 'pt-btn ghost', onClick: onCancel }, t('envCancelInstall'))
              : null,
            h('button', {
              type: 'button',
              className: 'pt-btn ghost',
              disabled: installing || busy,
              onClick: onSaveSettings,
            }, t('envSaveSettings')),
          ),
          needsInstall.length === 0
            ? h('div', { className: 'pt-env-item-meta' }, t('envNoMissing'))
            : h('div', { className: 'pt-env-item-meta' }, t('envNeedsInstall').replace('{list}', needsInstall.join(', '))),
          h('div', { className: 'pt-env-item-meta' }, t('envRefreshHint')),
          workspace ? h('div', { className: 'pt-env-item-meta' }, `${t('envWorkspace')}: ${workspace}`) : null,
        ),
        install
          ? h('div', { className: 'pt-env-form' },
            h('div', { className: 'pt-env-field' }, h('span', null, t('envSteps'))),
            h('div', { className: 'pt-env-steps' }, (install.steps || []).map((step, index) => h('div', {
              key: step.id + '-' + String(index),
              className: 'pt-env-step ' + step.status,
            },
              h('span', { className: 'pt-env-dot', 'aria-hidden': 'true' }),
              h('span', null, loc(step.title) + (step.status === 'failed' && step.detail ? ' — ' + step.detail : '')),
            ))),
            install.status !== 'running' && install.error
              ? h('div', { className: 'pt-env-hint' }, t('envInstallFailed').replace('{msg}', String(install.error)))
              : null,
            h('div', { className: 'pt-env-field' }, h('span', null, t('envLog'))),
            h('pre', { className: 'pt-env-log', ref: (node) => { if (node) node.scrollTop = node.scrollHeight; } },
              (install.log || []).join('\n') || '…'),
          )
          : null,
      );
    }

    /*
     * PT-16 §4.4: model settings panel helpers.
     *
     * The panel is a pure renderer over the host snapshot (`GET /api/models`)
     * and a local draft; every action is a host HTTP route. Draft values are
     * strings because they feed controlled <select>/<input> elements;
     * `modelsDraftToPayload` converts them back to the JSON shape the host
     * validates. These helpers plus `ModelPanel` are exposed through the
     * module's `__test__` surface so tools/test_models_ui.mjs can exercise them
     * offline (no browser, no Host).
     */
    const MODELS_GROUPS = ['translation', 'notes'];
    const MODELS_STAGES = ['glossary', 'translate', 'equation', 'qa'];
    const MODELS_CONTEXT_KEYS = ['graph', 'edge', 'article', 'attachments'];
    // PT-17 §3.3: the four selectable reasoning tiers. '' = DSH/plugin default;
    // the old 'off' tier is gone (legacy values are normalized to '').
    const MODELS_EFFORTS = ['', 'low', 'high', 'max'];
    // Keep in sync with CONTRACT §3.1 defaults (host is authoritative; these
    // only prefill the form before the first GET /api/models completes).
    // Every budget defaults to 0 = unlimited; concurrency is not a budget.
    const MODELS_DEFAULTS = {
      translation: {
        provider: '', model: '', reasoningEffort: '',
        batchChars: 0, batchBlocks: 0, concurrency: 8,
        stageReasoning: { glossary: '', translate: '', equation: '', qa: '' },
      },
      notes: {
        provider: '', model: '', reasoningEffort: '',
        context: { graph: 0, edge: 0, article: 0, attachments: 0 },
        turnTimeoutMinutes: 0,
      },
    };
    // Client-side fallback bounds. `min: 0` on a budget means "unlimited"
    // (the "Unlimited" checkbox stores the literal 0).
    const MODELS_LIMIT_FALLBACK = {
      batchChars: { min: 0, max: 1000000, step: 100 },
      batchBlocks: { min: 0, max: 1000, step: 1 },
      concurrency: { min: 1, max: 32, step: 1 },
      context: { min: 0, max: 1000000, step: 100 },
      turnTimeoutMinutes: { min: 0, max: 1440, step: 1 },
    };
    // "Generous preset" values (§3.1 `MODEL_LIMITS.presets`); the host report
    // overrides these when present.
    const MODELS_PRESET_FALLBACK = {
      translation: { batchChars: 60000, batchBlocks: 100, concurrency: 8 },
      notes: {
        context: { graph: 200000, edge: 200000, article: 200000, attachments: 100000 },
        turnTimeoutMinutes: 120,
      },
    };
    const MODELS_API = {
      root: BASE + 'api/models',
      reset: BASE + 'api/models/reset',
      apiKey: BASE + 'api/models/api-key',
    };

    function modelsText(value) {
      return value === null || value === undefined ? '' : String(value);
    }

    function modelsLocalized(value, lang) {
      if (!value) return '';
      if (typeof value === 'string') return value;
      if (typeof value === 'object') {
        return modelsText(value[lang === 'zh-CN' ? 'zh' : 'en'] || value.en || value.zh);
      }
      return '';
    }

    function modelsNumberText(value, fallback) {
      // Missing/empty values (and NaN-producing junk) fall back to the default;
      // an explicit 0 is preserved: every PT-17 budget defines 0 as "unlimited".
      if (value === null || value === undefined || value === '') return String(fallback);
      const number = Number(value);
      return Number.isFinite(number) ? String(number) : String(fallback);
    }

    /* Invalid numeric text is sent as-is (a string) on purpose: the host owns
     * range/type validation and reports it through the 400 errors[] list this
     * panel renders, so the client never silently "fixes" user input. */
    function modelsNumberPayload(value) {
      const text = modelsText(value).trim();
      if (text === '') return 0;
      const number = Number(text);
      return Number.isFinite(number) ? number : text;
    }

    /* PT-17: the four reasoning tiers only. Legacy persisted values ('off' from
     * PT-16, or 'default') mean "follow the default" and render as ''. */
    function modelsEffortText(value) {
      const text = modelsText(value).trim().toLowerCase();
      if (text === '' || text === 'default' || text === 'off') return '';
      return text;
    }

    /** A budget control is "unlimited" when its value is 0 (an empty field counts as 0). */
    function modelsValueUnlimited(value) {
      const text = modelsText(value).trim();
      if (text === '') return true;
      const number = Number(text);
      return Number.isFinite(number) ? number === 0 : false;
    }

    function modelsPresetNumber(value, fallback) {
      const number = Number(value);
      return Number.isFinite(number) && number >= 0 ? number : fallback;
    }

    /** Normalize the host `limits.presets` payload (falls back per field). */
    function modelsPresetsOf(data) {
      const limits = data && typeof data === 'object' && data.limits && typeof data.limits === 'object'
        ? data.limits : {};
      const source = limits.presets && typeof limits.presets === 'object' ? limits.presets : {};
      const translation = source.translation && typeof source.translation === 'object' ? source.translation : {};
      const notes = source.notes && typeof source.notes === 'object' ? source.notes : {};
      const context = notes.context && typeof notes.context === 'object' ? notes.context : {};
      const contextPresets = {};
      for (const key of MODELS_CONTEXT_KEYS) {
        contextPresets[key] = modelsPresetNumber(context[key], MODELS_PRESET_FALLBACK.notes.context[key]);
      }
      return {
        translation: {
          batchChars: modelsPresetNumber(translation.batchChars, MODELS_PRESET_FALLBACK.translation.batchChars),
          batchBlocks: modelsPresetNumber(translation.batchBlocks, MODELS_PRESET_FALLBACK.translation.batchBlocks),
          concurrency: modelsPresetNumber(translation.concurrency, MODELS_PRESET_FALLBACK.translation.concurrency),
        },
        notes: {
          context: contextPresets,
          turnTimeoutMinutes: modelsPresetNumber(
            notes.turnTimeoutMinutes, MODELS_PRESET_FALLBACK.notes.turnTimeoutMinutes,
          ),
        },
      };
    }

    /**
     * Apply one "generous preset" group to the draft:
     *  - `batch`: batchChars/batchBlocks/concurrency (60000/100/8);
     *  - `notes`: the four context budgets (200000×3/100000) and the 120 min timeout.
     * Unknown kinds are a no-op so a stale button can never corrupt the draft.
     */
    function modelsApplyPreset(draft, kind, presets) {
      const base = draft && typeof draft === 'object' ? draft : modelsDraftFromSettings(null);
      const values = presets && typeof presets === 'object' ? presets : MODELS_PRESET_FALLBACK;
      if (kind === 'batch') {
        const translation = base.translation && typeof base.translation === 'object' ? { ...base.translation } : {};
        const batch = values.translation && typeof values.translation === 'object' ? values.translation : {};
        for (const key of ['batchChars', 'batchBlocks', 'concurrency']) {
          translation[key] = modelsNumberText(batch[key], MODELS_DEFAULTS.translation[key]);
        }
        return { ...base, translation };
      }
      if (kind === 'notes') {
        const notes = base.notes && typeof base.notes === 'object' ? { ...base.notes } : {};
        const noteValues = values.notes && typeof values.notes === 'object' ? values.notes : {};
        const contextValues = noteValues.context && typeof noteValues.context === 'object' ? noteValues.context : {};
        const context = notes.context && typeof notes.context === 'object' ? { ...notes.context } : {};
        for (const key of MODELS_CONTEXT_KEYS) {
          context[key] = modelsNumberText(contextValues[key], MODELS_DEFAULTS.notes.context[key]);
        }
        notes.context = context;
        notes.turnTimeoutMinutes = modelsNumberText(
          noteValues.turnTimeoutMinutes, MODELS_DEFAULTS.notes.turnTimeoutMinutes,
        );
        return { ...base, notes };
      }
      return base;
    }

    function modelsDraftFromSettings(settings) {
      const source = settings && typeof settings === 'object' ? settings : {};
      const translation = source.translation && typeof source.translation === 'object' ? source.translation : {};
      const notes = source.notes && typeof source.notes === 'object' ? source.notes : {};
      const defaultsTranslation = MODELS_DEFAULTS.translation;
      const defaultsNotes = MODELS_DEFAULTS.notes;
      const stageSource = translation.stageReasoning && typeof translation.stageReasoning === 'object'
        ? translation.stageReasoning : {};
      const contextSource = notes.context && typeof notes.context === 'object' ? notes.context : {};
      const stageReasoning = {};
      for (const stage of MODELS_STAGES) stageReasoning[stage] = modelsEffortText(stageSource[stage]);
      const context = {};
      for (const contextKey of MODELS_CONTEXT_KEYS) {
        context[contextKey] = modelsNumberText(contextSource[contextKey], defaultsNotes.context[contextKey]);
      }
      return {
        translation: {
          provider: modelsText(translation.provider),
          model: modelsText(translation.model),
          reasoningEffort: modelsEffortText(translation.reasoningEffort),
          batchChars: modelsNumberText(translation.batchChars, defaultsTranslation.batchChars),
          batchBlocks: modelsNumberText(translation.batchBlocks, defaultsTranslation.batchBlocks),
          concurrency: modelsNumberText(translation.concurrency, defaultsTranslation.concurrency),
          stageReasoning,
        },
        notes: {
          provider: modelsText(notes.provider),
          model: modelsText(notes.model),
          reasoningEffort: modelsEffortText(notes.reasoningEffort),
          context,
          turnTimeoutMinutes: modelsNumberText(notes.turnTimeoutMinutes, defaultsNotes.turnTimeoutMinutes),
        },
      };
    }

    function modelsDraftFromResponse(data) {
      const source = data && typeof data === 'object' ? data : {};
      return modelsDraftFromSettings(source.settings);
    }

    function modelsDraftToPayload(draft) {
      const source = draft && typeof draft === 'object' ? draft : modelsDraftFromSettings(null);
      const translation = source.translation && typeof source.translation === 'object' ? source.translation : {};
      const notes = source.notes && typeof source.notes === 'object' ? source.notes : {};
      const stageSource = translation.stageReasoning && typeof translation.stageReasoning === 'object'
        ? translation.stageReasoning : {};
      const contextSource = notes.context && typeof notes.context === 'object' ? notes.context : {};
      const stageReasoning = {};
      for (const stage of MODELS_STAGES) stageReasoning[stage] = modelsEffortText(stageSource[stage]);
      const context = {};
      for (const contextKey of MODELS_CONTEXT_KEYS) context[contextKey] = modelsNumberPayload(contextSource[contextKey]);
      return {
        translation: {
          provider: modelsText(translation.provider),
          model: modelsText(translation.model),
          reasoningEffort: modelsEffortText(translation.reasoningEffort),
          batchChars: modelsNumberPayload(translation.batchChars),
          batchBlocks: modelsNumberPayload(translation.batchBlocks),
          concurrency: modelsNumberPayload(translation.concurrency),
          stageReasoning,
        },
        notes: {
          provider: modelsText(notes.provider),
          model: modelsText(notes.model),
          reasoningEffort: modelsEffortText(notes.reasoningEffort),
          context,
          turnTimeoutMinutes: modelsNumberPayload(notes.turnTimeoutMinutes),
        },
      };
    }

    function modelsDraftSignature(draft) {
      return JSON.stringify(modelsDraftToPayload(draft));
    }

    function modelsIsDirty(draft, baselineSignature) {
      return modelsDraftSignature(draft) !== modelsText(baselineSignature);
    }

    function modelsSetPath(draft, path, value) {
      const parts = modelsText(path).split('.').filter(Boolean);
      if (parts.length === 0) return draft;
      const root = draft && typeof draft === 'object' ? { ...draft } : modelsDraftFromSettings(null);
      let cursor = root;
      for (let index = 0; index < parts.length - 1; index += 1) {
        const part = parts[index];
        const child = cursor[part];
        // Unknown path segment: keep the previous draft reference so callers
        // (and React state) never see a spurious no-op update.
        if (!child || typeof child !== 'object') return draft;
        cursor[part] = { ...child };
        cursor = cursor[part];
      }
      cursor[parts[parts.length - 1]] = value;
      return root;
    }

    /* §4.4: a provider change resets the dependent selects (model/reasoning)
     * and — for the translation group — the per-stage overrides, because a
     * saved payload must never mix a provider with foreign stage reasoning. */
    function modelsWithProvider(draft, group, providerId) {
      if (!MODELS_GROUPS.includes(group)) return draft;
      const groupSource = draft && draft[group] && typeof draft[group] === 'object' ? draft[group] : {};
      const nextProvider = modelsText(providerId);
      if (groupSource.provider === nextProvider) return draft;
      const nextGroup = { ...groupSource, provider: nextProvider, model: '', reasoningEffort: '' };
      if (group === 'translation') {
        nextGroup.stageReasoning = { glossary: '', translate: '', equation: '', qa: '' };
      }
      return { ...draft, [group]: nextGroup };
    }

    function modelsWithModel(draft, group, modelId) {
      if (!MODELS_GROUPS.includes(group)) return draft;
      const groupSource = draft && draft[group] && typeof draft[group] === 'object' ? draft[group] : {};
      const nextModel = modelsText(modelId);
      if (groupSource.model === nextModel) return draft;
      // A different model may declare a different effort set: reset to default.
      return { ...draft, [group]: { ...groupSource, model: nextModel, reasoningEffort: '' } };
    }

    function modelsWithStage(draft, stage, value) {
      if (!MODELS_STAGES.includes(stage)) return draft;
      const translation = draft && draft.translation && typeof draft.translation === 'object' ? draft.translation : {};
      const stageSource = translation.stageReasoning && typeof translation.stageReasoning === 'object'
        ? translation.stageReasoning : {};
      return {
        ...draft,
        translation: { ...translation, stageReasoning: { ...stageSource, [stage]: modelsEffortText(value) } },
      };
    }

    function modelsCatalogProviders(data) {
      const catalog = data && data.catalog && typeof data.catalog === 'object' ? data.catalog : null;
      if (!catalog || !Array.isArray(catalog.providers)) return [];
      return catalog.providers.filter((provider) => provider && typeof provider.id === 'string');
    }

    function modelsModelsFor(data, providerId) {
      const selected = modelsText(providerId);
      if (!selected) return [];
      const provider = modelsCatalogProviders(data).find((entry) => entry.id === selected);
      if (!provider || !Array.isArray(provider.models)) return [];
      return provider.models.filter((model) => model && typeof model.id === 'string');
    }

    function modelsEffortsFor(data, providerId, modelId) {
      const selectedModel = modelsText(modelId);
      const model = selectedModel
        ? modelsModelsFor(data, providerId).find((entry) => entry.id === selectedModel)
        : null;
      const reasoning = model && model.reasoning && typeof model.reasoning === 'object' ? model.reasoning : null;
      const efforts = reasoning && Array.isArray(reasoning.efforts)
        ? reasoning.efforts
          .filter((effort) => effort && typeof effort.id === 'string')
          .map((effort) => ({ id: effort.id, name: modelsText(effort.name) || effort.id }))
        : [];
      return { efforts, defaultEffort: reasoning ? modelsText(reasoning.defaultEffort) : '' };
    }

    function modelsApiKeyEntry(data, providerId) {
      const providers = data && Array.isArray(data.providers) ? data.providers : [];
      const selected = modelsText(providerId);
      if (!selected) return null;
      return providers.find((provider) => provider && provider.id === selected) || null;
    }

    /* Keep the API-key provider on a provider the catalog still knows; used
     * after every snapshot refresh so the status badge never goes stale. */
    function modelsDefaultApiKeyProvider(providers, currentProvider) {
      const ids = (Array.isArray(providers) ? providers : [])
        .filter((provider) => provider && typeof provider.id === 'string' && provider.id !== '')
        .map((provider) => provider.id);
      const current = modelsText(currentProvider);
      if (ids.length === 0) return '';
      return ids.includes(current) ? current : ids[0];
    }

    /* Map one `providers[]` entry to the status badge shown in the API-key
     * section. Only booleans/source/ref cross this boundary: the host never
     * ships a key value and the UI must never render one either. */
    function modelsApiKeyBadge(entry) {
      const apiKey = entry && entry.apiKey && typeof entry.apiKey === 'object' ? entry.apiKey : null;
      if (!apiKey) {
        return { tone: 'muted', key: 'modelsKeyUnknown', source: '', configured: false, writable: false, account: false };
      }
      const source = modelsText(apiKey.source);
      const configured = apiKey.configured === true;
      const writable = apiKey.writable === true;
      const account = apiKey.account === true;
      if (account) return { tone: 'ok', key: 'modelsKeyNoKeyNeeded', source, configured, writable: false, account };
      if (configured && writable) return { tone: 'ok', key: 'modelsKeyConfigured', source, configured, writable, account };
      if (configured) return { tone: 'ok', key: 'modelsKeyReadOnly', source, configured, writable, account };
      if (!writable) return { tone: 'warn', key: 'modelsKeyUnavailable', source, configured, writable, account };
      return { tone: 'warn', key: 'modelsKeyMissing', source, configured, writable, account };
    }

    /* 400 responses carry errors[]; accept plain strings and {path,message}
     * objects so the panel always has one line per host-reported problem. */
    function modelsErrorsOf(problem) {
      const data = problem && problem.data && typeof problem.data === 'object' ? problem.data : null;
      const errors = [];
      if (data && Array.isArray(data.errors)) {
        for (const item of data.errors) {
          const text = typeof item === 'string'
            ? item
            : item && typeof item === 'object'
              ? [modelsText(item.path || item.field), modelsText(item.message || item.error)].filter(Boolean).join(': ')
              : modelsText(item);
          if (text) errors.push(text);
        }
      }
      if (errors.length === 0) {
        // Fall back to the request error / response `error` string; a bare
        // object without either contributes no line (never "[object Object]").
        const raw = problem && typeof problem === 'object'
          ? (problem.message !== undefined ? problem.message : (data ? data.error : ''))
          : problem;
        const message = modelsText(raw).trim();
        if (message) errors.push(message);
      }
      return errors;
    }

    /* An old host/reload-in-flight answers 404/405/501: the panel degrades to a
     * "host not enabled / version mismatch" notice instead of throwing. */
    function modelsUnavailable(problem) {
      const status = Number(problem && problem.status);
      return status === 404 || status === 405 || status === 501;
    }

    function modelsLimitOf(raw, fallback) {
      const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const rawMin = Array.isArray(raw) ? raw[0] : item.min;
      const rawMax = Array.isArray(raw) ? raw[1] : item.max;
      const rawStep = Array.isArray(raw) ? raw[2] : item.step;
      const min = Number.isFinite(Number(rawMin)) ? Number(rawMin) : fallback.min;
      const max = Number.isFinite(Number(rawMax)) ? Number(rawMax) : fallback.max;
      const step = Number.isFinite(Number(rawStep)) && Number(rawStep) > 0 ? Number(rawStep) : fallback.step;
      return { min, max, step };
    }

    function modelsLimitsOf(data) {
      const source = data && data.limits && typeof data.limits === 'object' ? data.limits : {};
      // The Host returns lib/model-settings' MODEL_LIMITS:
      //   {translation:{batchChars:{min,max},batchBlocks,concurrency},
      //    notes:{context:{graph:{min,max},edge,article,attachments},turnTimeoutMinutes},
      //    reasoningEfforts, stages, presets}
      // A flat {batchChars:{min,max}, context:{min,max}} shape (older host/tests)
      // is still accepted; per-block context bounds fall back to the shared one.
      // A budget `min` of 0 is the "unlimited" end of the range.
      const translation = source.translation && typeof source.translation === 'object' ? source.translation : null;
      const notes = source.notes && typeof source.notes === 'object' ? source.notes : null;
      const nestedContext = notes && notes.context && typeof notes.context === 'object' ? notes.context : null;
      const flatContext = source.context && typeof source.context === 'object' ? source.context : null;
      const context = {};
      for (const contextKey of MODELS_CONTEXT_KEYS) {
        const raw = nestedContext && nestedContext[contextKey] !== undefined
          ? nestedContext[contextKey]
          : flatContext;
        context[contextKey] = modelsLimitOf(raw, MODELS_LIMIT_FALLBACK.context);
      }
      return {
        batchChars: modelsLimitOf(translation ? translation.batchChars : source.batchChars, MODELS_LIMIT_FALLBACK.batchChars),
        batchBlocks: modelsLimitOf(translation ? translation.batchBlocks : source.batchBlocks, MODELS_LIMIT_FALLBACK.batchBlocks),
        concurrency: modelsLimitOf(translation ? translation.concurrency : source.concurrency, MODELS_LIMIT_FALLBACK.concurrency),
        context,
        turnTimeoutMinutes: modelsLimitOf(
          notes ? notes.turnTimeoutMinutes : source.turnTimeoutMinutes,
          MODELS_LIMIT_FALLBACK.turnTimeoutMinutes,
        ),
        presets: modelsPresetsOf(data),
      };
    }

    function modelsViewModel(data) {
      const source = data && typeof data === 'object' ? data : {};
      const catalog = source.catalog && typeof source.catalog === 'object' ? source.catalog : null;
      // The Host catalog can be present but unavailable (no live catalog
      // service): treat it like a missing API and show catalog.unavailableReason.
      const catalogUnavailable = Boolean(catalog && catalog.unavailable === true);
      return {
        unavailable: source.unavailable === true || catalogUnavailable || !catalog,
        message: modelsText(source.message)
          || (catalogUnavailable ? modelsText(catalog.unavailableReason) : ''),
        settings: source.settings && typeof source.settings === 'object' ? source.settings : {},
        effective: source.effective && typeof source.effective === 'object' ? source.effective : null,
        catalogProviders: modelsCatalogProviders(source),
        keyProviders: Array.isArray(source.providers)
          ? source.providers.filter((provider) => provider && typeof provider.id === 'string')
          : [],
        limits: modelsLimitsOf(source),
      };
    }

    /* PUT/POST return "the same shape as GET"; merge them over the previous
     * snapshot so a partial response never blanks the catalog or the limits. */
    function modelsMergeResponse(previous, next) {
      const base = previous && typeof previous === 'object' && previous.unavailable !== true ? previous : {};
      const patch = next && typeof next === 'object' ? next : {};
      const merged = { ...base, ...patch, unavailable: false };
      for (const key of ['version', 'settings', 'effective', 'catalog', 'providers', 'limits']) {
        if (patch[key] === undefined && base[key] !== undefined) merged[key] = base[key];
      }
      return merged;
    }

    /**
     * PT-16 §4.4: model settings panel.
     *
     * A pure renderer: all state (snapshot, draft, busy flags, errors) lives in
     * `Page`; all actions are props. The only writer of an API key value is the
     * password input's onChange path, and the value is cleared after save, so a
     * key is never echoed from the host or kept in a rendered snapshot.
     */
    function ModelPanel(props) {
      const {
        t, lang, data, draft, dirty, busy, errors, notice, error, apiKey, stageOpen,
        onField, onProviderChange, onModelChange, onStageChange, onToggleStage, onPreset,
        onApiKeyProvider, onApiKeyValue, onSave, onReset, onRefresh, onSaveKey, onClearKey,
      } = props;
      const call = (handler, ...args) => (typeof handler === 'function' ? handler(...args) : undefined);
      const view = modelsViewModel(data);
      const limits = view.limits;
      const localize = (value) => modelsLocalized(value, lang);
      const rangeHint = (limit) => t('modelsRange').replace('{min}', String(limit.min)).replace('{max}', String(limit.max));
      const withStale = (options, items, selected) => {
        if (selected && !items.some((item) => item.id === selected)) {
          options.push(h('option', { key: '__stale', value: selected }, selected));
        }
        return options;
      };
      const providerOptions = (selected) => {
        const options = [h('option', { key: '__default', value: '' }, t('modelsFollowDsh'))];
        for (const provider of view.catalogProviders) {
          options.push(h('option', { key: provider.id, value: provider.id }, localize(provider.name) || provider.id));
        }
        return withStale(options, view.catalogProviders, selected);
      };
      const modelOptions = (providerId, selected) => {
        const models = modelsModelsFor(data, providerId);
        const options = [h('option', { key: '__default', value: '' }, t('modelsFollowDsh'))];
        for (const model of models) {
          options.push(h('option', { key: model.id, value: model.id }, localize(model.name) || model.id));
        }
        return withStale(options, models, selected);
      };
      const effortLabel = (value) => {
        if (value === 'low') return t('modelsEffortLow');
        if (value === 'high') return t('modelsEffortHigh');
        if (value === 'max') return t('modelsEffortMax');
        return t('modelsDefault');
      };
      /* §3.3: every reasoning dropdown always offers the four standard tiers.
       * Model-advertised efforts are informational only (rendered as a hint),
       * never a filter and never a save constraint. */
      const effortOptions = (selected) => {
        const options = MODELS_EFFORTS.map((value) => h(
          'option', { key: value || '__default', value }, effortLabel(value),
        ));
        return withStale(options, MODELS_EFFORTS.map((value) => ({ id: value })), selected);
      };
      const effortHint = (providerId, modelId) => {
        const { efforts } = modelsEffortsFor(data, providerId, modelId);
        if (efforts.length === 0) return null;
        return t('modelsEffortReported').replace('{efforts}', efforts.map((effort) => effort.id).join(', '));
      };
      const selectField = (id, label, value, options, onChange, hint) => h('div', { className: 'pt-models-item' },
        h('label', { htmlFor: id }, label),
        h('select', {
          id,
          className: 'pt-select',
          value,
          onChange: (event) => call(onChange, event.target.value),
        }, options),
        hint ? h('div', { className: 'pt-models-hint' }, hint) : null,
      );
      const numberField = (id, label, path, value, limit) => h('div', { className: 'pt-models-item' },
        h('label', { htmlFor: id }, label),
        h('input', {
          id,
          className: 'pt-input',
          type: 'number',
          inputMode: 'numeric',
          value,
          min: limit.min,
          max: limit.max,
          step: limit.step,
          onChange: (event) => call(onField, path, event.target.value),
        }),
        h('div', { className: 'pt-models-hint' }, rangeHint(limit)),
      );
      /*
       * §3.3 budget control: a "Unlimited" checkbox (checked = the value is 0)
       * plus the numeric input. Unchecking seeds the generous preset so the user
       * never gets a confusing 1-byte cap; checking the box writes 0 back.
       */
      const budgetField = (id, label, path, value, limit, preset, hint) => {
        const unlimited = modelsValueUnlimited(value);
        return h('div', { className: 'pt-models-item' },
          h('label', { htmlFor: id }, label),
          h('div', { className: 'pt-models-budget-row' },
            h('input', {
              id,
              className: 'pt-input',
              type: 'number',
              inputMode: 'numeric',
              value,
              min: limit.min,
              max: limit.max,
              step: limit.step,
              disabled: unlimited,
              onChange: (event) => call(onField, path, event.target.value),
            }),
            h('label', { className: 'pt-models-check', htmlFor: id + '-unlimited' },
              h('input', {
                id: id + '-unlimited',
                type: 'checkbox',
                checked: unlimited,
                onChange: (event) => call(onField, path, event.target.checked ? '0' : String(preset)),
              }),
              t('modelsUnlimited'),
            ),
          ),
          h('div', { className: 'pt-models-hint' }, rangeHint(limit) + (hint ? ' · ' + hint : '')),
        );
      };
      const presetButton = (id, kind) => h('button', {
        type: 'button',
        id,
        className: 'pt-btn ghost small',
        title: t('modelsPresetHint'),
        onClick: () => call(onPreset, kind),
      }, t('modelsPreset'));
      const effectiveLine = (group) => {
        const effective = view.effective && typeof view.effective === 'object' ? view.effective[group] : null;
        if (!effective || typeof effective !== 'object') return null;
        const provider = modelsText(effective.provider) || t('modelsFollowDsh');
        const model = modelsText(effective.model);
        const reasoning = modelsText(effective.reasoningEffort);
        const sourceLabel = effective.source === 'plugin' ? t('modelsEffectivePlugin') : t('modelsEffectiveDsh');
        return h('div', { className: 'pt-models-hint' },
          t('modelsEffective') + ': ' + sourceLabel + ' · ' + provider + (model ? '/' + model : '') + (reasoning ? ' · ' + reasoning : ''));
      };
      const stageLabel = (stage) => {
        if (stage === 'glossary') return t('modelsStageGlossary');
        if (stage === 'translate') return t('modelsStageTranslate');
        if (stage === 'equation') return t('modelsStageEquation');
        return t('modelsStageQa');
      };
      const contextLabel = (contextKey) => {
        if (contextKey === 'graph') return t('modelsContextGraph');
        if (contextKey === 'edge') return t('modelsContextEdge');
        if (contextKey === 'article') return t('modelsContextArticle');
        return t('modelsContextAttachments');
      };

      const head = h('div', { className: 'pt-models-head' },
        h('div', { className: 'pt-models-title' }, h(UiIcon, { name: 'models', size: 13 }), ' ', t('modelsTitle')),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          dirty ? h('span', { className: 'pt-models-badge dirty' }, t('modelsDirty')) : null,
          h('button', {
            type: 'button',
            id: 'pt-models-refresh-top',
            className: 'pt-btn ghost small',
            disabled: busy,
            onClick: () => call(onRefresh),
            title: t('modelsRefresh'),
          }, h(UiIcon, { name: 'refresh', size: 13 }), ' ', busy ? t('modelsLoading') : t('modelsRefresh')),
        ),
      );

      if (view.unavailable) {
        return h('div', { className: 'pt-models' },
          head,
          h('div', { className: 'pt-models-error', role: 'alert' },
            h('div', null, t('modelsUnavailable')),
            view.message ? h('div', { className: 'pt-models-hint' }, view.message) : null,
            error ? h('div', { className: 'pt-models-hint' }, error) : null,
            h('div', { className: 'pt-models-hint' }, t('modelsUnavailableHint')),
          ),
        );
      }

      const translation = draft && draft.translation ? draft.translation : modelsDraftFromSettings(null).translation;
      const notes = draft && draft.notes ? draft.notes : modelsDraftFromSettings(null).notes;
      const keyProviders = view.keyProviders.length ? view.keyProviders : view.catalogProviders;
      const keyEntry = modelsApiKeyEntry(data, apiKey.provider);
      const badge = modelsApiKeyBadge(keyEntry);
      const keyApi = keyEntry && keyEntry.apiKey && typeof keyEntry.apiKey === 'object' ? keyEntry.apiKey : null;
      const canWriteKey = Boolean(keyApi && keyApi.writable === true && keyApi.account !== true && apiKey.provider);
      const canClearKey = Boolean(canWriteKey && keyApi.configured === true);
      const keyValue = modelsText(apiKey.value);
      const keyProviderOptions = () => {
        const options = [];
        if (!apiKey.provider) options.push(h('option', { key: '__none', value: '' }, t('modelsKeySelectProvider')));
        for (const provider of keyProviders) {
          options.push(h('option', { key: provider.id, value: provider.id }, localize(provider.name) || provider.id));
        }
        if (apiKey.provider && !keyProviders.some((provider) => provider.id === apiKey.provider)) {
          options.push(h('option', { key: '__stale', value: apiKey.provider }, apiKey.provider));
        }
        return options;
      };
      const keyHint = keyApi && keyApi.account === true
        ? t('modelsKeyAccountHint')
        : apiKey.provider && keyApi && keyApi.writable !== true
          ? t('modelsKeyNoRef')
          : t('modelsKeyValueHint');

      return h('div', { className: 'pt-models' },
        head,
        h('div', { className: 'pt-models-sub' }, t('modelsSub')),
        error ? h('div', { className: 'pt-models-error', role: 'alert' }, error) : null,
        errors && errors.length
          ? h('div', { className: 'pt-models-error', role: 'alert' },
            h('div', null, t('modelsErrorTitle')),
            h('ul', { className: 'pt-models-errors' },
              errors.map((text, index) => h('li', { key: String(index) }, String(text)))))
          : null,
        notice ? h('div', { className: 'pt-models-notice', role: 'status' }, notice) : null,
        busy ? h('div', { className: 'pt-models-muted' }, t('modelsLoading')) : null,
        h('div', { className: 'pt-models-section' },
          h('h4', null, h('span', null, t('modelsTranslation')), effectiveLine('translation')),
          h('div', { className: 'pt-models-grid' },
            selectField('pt-models-provider', t('modelsProvider'), translation.provider,
              providerOptions(translation.provider), (value) => call(onProviderChange, 'translation', value), t('modelsProviderHint')),
            selectField('pt-models-model', t('modelsModel'), translation.model,
              modelOptions(translation.provider, translation.model), (value) => call(onModelChange, 'translation', value), null),
            selectField('pt-models-reasoning', t('modelsReasoning'), translation.reasoningEffort,
              effortOptions(translation.reasoningEffort),
              (value) => call(onField, 'translation.reasoningEffort', value),
              effortHint(translation.provider, translation.model)),
          ),
          h('div', { className: 'pt-models-grid' },
            budgetField('pt-models-batch-chars', t('modelsBatchChars'), 'translation.batchChars',
              translation.batchChars, limits.batchChars, limits.presets.translation.batchChars),
            budgetField('pt-models-batch-blocks', t('modelsBatchBlocks'), 'translation.batchBlocks',
              translation.batchBlocks, limits.batchBlocks, limits.presets.translation.batchBlocks),
            numberField('pt-models-concurrency', t('modelsConcurrency'), 'translation.concurrency',
              translation.concurrency, limits.concurrency),
          ),
          h('div', { className: 'pt-models-preset-row' },
            presetButton('pt-models-preset-batch', 'batch'),
            h('span', { className: 'pt-models-hint' }, t('modelsPresetHint')),
          ),
          h('div', { className: 'pt-models-stage' },
            h('button', {
              type: 'button',
              id: 'pt-models-stage-toggle',
              className: 'pt-models-stage-toggle',
              'aria-expanded': String(Boolean(stageOpen)),
              onClick: () => call(onToggleStage),
            },
              h(UiIcon, { name: stageOpen ? 'chevronDown' : 'chevronRight', size: 12 }),
              ' ',
              t('modelsStage'),
            ),
            stageOpen
              ? h('div', { className: 'pt-models-grid', id: 'pt-models-stage' },
                MODELS_STAGES.map((stage) => h('div', { key: stage, className: 'pt-models-item' },
                  h('label', { htmlFor: 'pt-models-stage-' + stage }, stageLabel(stage)),
                  h('select', {
                    id: 'pt-models-stage-' + stage,
                    className: 'pt-select',
                    value: translation.stageReasoning ? translation.stageReasoning[stage] : '',
                    onChange: (event) => call(onStageChange, stage, event.target.value),
                  }, MODELS_EFFORTS.map((value) => h(
                    'option', { key: value || '__default', value }, effortLabel(value),
                  ))),
                )))
              : null,
            h('div', { className: 'pt-models-hint' }, t('modelsStageHint')),
          ),
        ),
        h('div', { className: 'pt-models-section' },
          h('h4', null, h('span', null, t('modelsNotes')), effectiveLine('notes')),
          h('div', { className: 'pt-models-grid' },
            selectField('pt-models-notes-provider', t('modelsProvider'), notes.provider,
              providerOptions(notes.provider), (value) => call(onProviderChange, 'notes', value), null),
            selectField('pt-models-notes-model', t('modelsModel'), notes.model,
              modelOptions(notes.provider, notes.model), (value) => call(onModelChange, 'notes', value), null),
            selectField('pt-models-notes-reasoning', t('modelsReasoning'), notes.reasoningEffort,
              effortOptions(notes.reasoningEffort),
              (value) => call(onField, 'notes.reasoningEffort', value),
              effortHint(notes.provider, notes.model)),
          ),
          h('div', { className: 'pt-models-hint warn' }, t('modelsNotesHint')),
          h('div', { className: 'pt-models-subhead' }, t('modelsContext')),
          h('div', { className: 'pt-models-grid' },
            MODELS_CONTEXT_KEYS.map((contextKey) => budgetField(
              'pt-models-context-' + contextKey,
              contextLabel(contextKey),
              'notes.context.' + contextKey,
              notes.context ? notes.context[contextKey] : '',
              limits.context[contextKey],
              limits.presets.notes.context[contextKey],
            )),
          ),
          h('div', { className: 'pt-models-grid' },
            budgetField('pt-models-turn-timeout', t('modelsTurnTimeout'), 'notes.turnTimeoutMinutes',
              notes.turnTimeoutMinutes, limits.turnTimeoutMinutes, limits.presets.notes.turnTimeoutMinutes,
              t('modelsTurnTimeoutHint')),
          ),
          h('div', { className: 'pt-models-preset-row' },
            presetButton('pt-models-preset-notes', 'notes'),
            h('span', { className: 'pt-models-hint' }, t('modelsPresetHint')),
          ),
          h('div', { className: 'pt-models-hint' }, t('modelsContextHint')),
        ),
        h('div', { className: 'pt-models-section' },
          h('h4', null,
            h('span', null, t('modelsApiKeys')),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
              h('span', { className: 'pt-models-hint' }, t('modelsKeyStatus')),
              h('span', { className: 'pt-models-badge ' + badge.tone }, t(badge.key)),
            ),
          ),
          h('div', { className: 'pt-models-grid' },
            selectField('pt-models-key-provider', t('modelsKeyProvider'), apiKey.provider,
              keyProviderOptions(), (value) => call(onApiKeyProvider, value), null),
          ),
          h('div', { className: 'pt-models-key-row' },
            h('input', {
              id: 'pt-models-key-input',
              className: 'pt-input',
              type: 'password',
              autoComplete: 'new-password',
              spellCheck: false,
              placeholder: t('modelsKeyPlaceholder'),
              value: keyValue,
              disabled: Boolean(apiKey.provider) && !canWriteKey,
              onChange: (event) => call(onApiKeyValue, event.target.value),
            }),
            h('button', {
              type: 'button',
              id: 'pt-models-key-save',
              className: 'pt-btn small',
              disabled: Boolean(busy) || !canWriteKey || !keyValue,
              onClick: () => call(onSaveKey),
            }, t('modelsKeySave')),
            h('button', {
              type: 'button',
              id: 'pt-models-key-clear',
              className: 'pt-btn ghost small',
              disabled: Boolean(busy) || !canClearKey,
              onClick: () => call(onClearKey),
            }, t('modelsKeyClear')),
          ),
          h('div', { className: 'pt-models-hint' }, keyHint),
          keyApi && keyApi.ref ? h('div', { className: 'pt-models-hint' }, t('modelsKeyRef').replace('{ref}', modelsText(keyApi.ref))) : null,
          badge.source ? h('div', { className: 'pt-models-hint' }, t('modelsKeySource').replace('{source}', badge.source)) : null,
        ),
        h('div', { className: 'pt-models-actions' },
          h('button', {
            type: 'button',
            id: 'pt-models-save',
            className: 'pt-btn primary',
            disabled: Boolean(busy) || !dirty,
            onClick: () => call(onSave),
          }, t('modelsSave')),
          h('button', {
            type: 'button',
            id: 'pt-models-reset',
            className: 'pt-btn',
            disabled: Boolean(busy),
            onClick: () => call(onReset),
          }, t('modelsReset')),
          h('button', {
            type: 'button',
            id: 'pt-models-refresh',
            className: 'pt-btn ghost',
            disabled: Boolean(busy),
            onClick: () => call(onRefresh),
          }, t('modelsRefresh')),
        ),
        view.catalogProviders.length === 0 ? h('div', { className: 'pt-models-muted' }, t('modelsNoCatalog')) : null,
      );
    }

    function Page(props) {
      const localeService = props.locale;
      const [lang, setLang] = useState(() => {
        try {
          const stored = window.localStorage?.getItem(LANG_KEY);
          if (stored === 'zh-CN' || stored === 'en') return stored;
        } catch {
          /* ignore */
        }
        return detectLocale(localeService);
      });
      const t = useMemo(() => {
        const dict = DICT[lang] ?? DICT.en;
        return (key) => dict[key] ?? DICT.en[key] ?? key;
      }, [lang]);
      const tRef = useRef(t);
      tRef.current = t;

      /* ----------------------------------------------------------- state */
      const [health, setHealth] = useState(null);
      const [library, setLibrary] = useState({ folders: [], documents: [] });
      const [counts, setCounts] = useState({ folders: 0, documents: 0, translated: 0, running: 0 });
      const [libraryLoading, setLibraryLoading] = useState(true);
      const [libraryError, setLibraryError] = useState('');
      const [jobs, setJobs] = useState([]);
      const [extraJobs, setExtraJobs] = useState([]);
      const [opened, setOpened] = useState(null);
      const [viewTab, setViewTab] = useState('view');
      // `doc:<id>` / `job:<id>` whose blocked-completed translation the user
      // explicitly chose to read anyway (PT-04: quality gate only blocks the
      // automatic open, manual open stays allowed with a warning).
      const [readerOverride, setReaderOverride] = useState('');
      // Translation prefs are shared across console/workbench windows through
      // localStorage `pt.translateOpts`; the host health defaults fill them in
      // when no preference was ever saved.
      const [targetLang, setTargetLang] = useState(() => {
        const saved = readTranslateOpts();
        return (saved && normalizeTranslateLang(saved.targetLang)) || 'zh-CN';
      });
      const [maxTerms, setMaxTerms] = useState(() => {
        const saved = readTranslateOpts();
        // No stored preference yet: "auto — model decides" (host default 0).
        return saved && saved.maxTerms !== undefined ? normalizeMaxTerms(saved.maxTerms) : 0;
      });
      const [compareOn, setCompareOn] = useState(() => {
        try { return window.localStorage.getItem(COMPARE_KEY) !== '0'; } catch { return true; }
      });
      const [focusMode, setFocusMode] = useState(() => {
        try { return window.localStorage.getItem(FOCUS_KEY) === '1'; } catch { return false; }
      });
      // Right sidebar (WORKBENCH-UX-03): tab bookmarks + collapsible, resizable
      // panel. Persisted per browser so it survives reloads.
      const [sidebarOpen, setSidebarOpen] = useState(() => {
        try {
          if (window.matchMedia && window.matchMedia('(max-width: 900px)').matches) return false;
          if (window.localStorage.getItem(FOCUS_KEY) === '1') return false;
          return window.localStorage.getItem(SIDEBAR_OPEN_KEY) !== '0';
        } catch { return true; }
      });
      const [sidebarTab, setSidebarTab] = useState(() => {
        try {
          const stored = window.localStorage.getItem(SIDEBAR_TAB_KEY);
          return SIDEBAR_TABS.includes(stored) ? stored : 'library';
        } catch { return 'library'; }
      });
      const [sidebarWidth, setSidebarWidth] = useState(() => {
        try { return clampSidebarWidth(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)); } catch { return SIDEBAR_WIDTH_DEFAULT; }
      });
      const [resizingSidebar, setResizingSidebar] = useState(false);
      const [compact, setCompact] = useState(() => {
        try { return window.matchMedia('(max-width: 900px)').matches; } catch { return false; }
      });
      // Bumped when another window reports a skill-store change (broadcast).
      const [skillsSyncTick, setSkillsSyncTick] = useState(0);
      const [uploadFolderId, setUploadFolderId] = useState(null);
      const [expandedFolders, setExpandedFolders] = useState(() => new Set());
      const [uploading, setUploading] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [menu, setMenu] = useState(null);
      const [modal, setModal] = useState(null);
      const [toast, setToast] = useState(null);
      const [previewTick, setPreviewTick] = useState(0);
      const [readerVersion, setReaderVersion] = useState(0);
      const [activeJobId, setActiveJobId] = useState('');
      const [dropOver, setDropOver] = useState(false);
      // Environment self-check state. `envReport` is the host's report; the panel
      // is a pure renderer over it and every action is a host route.
      const [envReport, setEnvReport] = useState(null);
      const [envInstall, setEnvInstall] = useState(null);
      const [envBusy, setEnvBusy] = useState(false);
      const [envDraft, setEnvDraft] = useState({ mode: 'plugin', dir: '', mirrorId: 'default' });
      // PT-16 §4.4 model settings: host snapshot + local draft. The draft is
      // only committed by "Save"; the panel compares signatures to show dirty.
      const [modelsData, setModelsData] = useState(null);
      const [modelsDraft, setModelsDraft] = useState(() => modelsDraftFromSettings(null));
      const [modelsBaseline, setModelsBaseline] = useState(() => modelsDraftSignature(modelsDraftFromSettings(null)));
      const [modelsBusy, setModelsBusy] = useState(false);
      const [modelsErrors, setModelsErrors] = useState([]);
      const [modelsError, setModelsError] = useState('');
      const [modelsNotice, setModelsNotice] = useState('');
      const [modelsApiKey, setModelsApiKey] = useState({ provider: '', value: '' });
      const [modelsStageOpen, setModelsStageOpen] = useState(false);

      const knownFolderIdsRef = useRef(new Set());
      const ensuredJobsRef = useRef(new Set());
      const prevDocSigRef = useRef('');
      const prevJobSigRef = useRef('');
      const lastActionRef = useRef(0);
      const lastFetchRef = useRef(0);
      // PT-07 §C2: timestamp of the last user-initiated view open. A host
      // active-view readback older than this guard window must not revert a
      // just-performed open while its PUT is still in flight.
      const lastManualOpenRef = useRef(0);
      const compareOnRef = useRef(compareOn);
      compareOnRef.current = compareOn;
      // Host-persisted viewer state for the standalone workbench window; keyed by
      // `doc:<id>` / `job:<id>`. Prefetched so window.open can use saved geometry
      // synchronously inside the click gesture (popup blockers).
      const viewerStatesRef = useRef(new Map());
      // Last document/job key whose standalone window was opened successfully.
      // Kept as an explicit record so follow-up actions can target the same
      // window name instead of spawning duplicates.
      const lastWindowedKeyRef = useRef('');
      const healthRef = useRef(health);
      healthRef.current = health;
      const sidebarOpenRef = useRef(sidebarOpen);
      sidebarOpenRef.current = sidebarOpen;
      const sidebarWidthRef = useRef(sidebarWidth);
      sidebarWidthRef.current = sidebarWidth;
      // Cross-window invalidation channel (WORKBENCH-UX-03 / D). Messages carry
      // only a kind; the host snapshot is always re-read from the API.
      const broadcastRef = useRef(null);
      const prefsInitRef = useRef(false);
      const resizingRef = useRef(false);
      // PT-16 model panel: latest draft/snapshot/mutation inputs for async
      // handlers (save runs after a render, so it must not read stale state).
      const modelsDataRef = useRef(null);
      modelsDataRef.current = modelsData;
      const modelsDraftRef = useRef(modelsDraft);
      modelsDraftRef.current = modelsDraft;
      const modelsApiKeyRef = useRef(modelsApiKey);
      modelsApiKeyRef.current = modelsApiKey;
      const modelsAttemptedRef = useRef(false);

      const folders = Array.isArray(library.folders) ? library.folders : [];
      const documents = Array.isArray(library.documents) ? library.documents : [];
      const folderMap = useMemo(() => {
        const map = new Map();
        for (const folder of folders) if (folder && typeof folder.id === 'string') map.set(folder.id, folder);
        return map;
      }, [folders]);
      const jobsById = useMemo(() => {
        const map = new Map();
        for (const job of jobs) if (job && job.id) map.set(job.id, job);
        for (const job of extraJobs) if (job && job.id && !map.has(job.id)) map.set(job.id, job);
        return map;
      }, [jobs, extraJobs]);
      const allJobs = useMemo(() => {
        const merged = jobs.slice();
        const seen = new Set(jobs.map((job) => job.id));
        for (const job of extraJobs) {
          if (job && job.id && !seen.has(job.id)) {
            merged.push(job);
            seen.add(job.id);
          }
        }
        return merged.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      }, [jobs, extraJobs]);

      const docsRef = useRef(documents);
      docsRef.current = documents;
      const openedRef = useRef(opened);
      openedRef.current = opened;

      const openedDoc = opened && opened.kind === 'doc' ? documents.find((doc) => doc.id === opened.id) || null : null;
      const openedJob = opened && opened.kind === 'job' ? jobsById.get(opened.id) || null : null;
      const outputJobId = openedDoc ? docJobId(openedDoc) : opened && opened.kind === 'job' ? opened.id : '';
      const outputJob = outputJobId ? jobsById.get(outputJobId) || null : null;
      const outputJobIdRef = useRef(outputJobId);
      outputJobIdRef.current = outputJobId;
      const jobsRef = useRef(jobs);
      jobsRef.current = jobs;

      const viewModel = useMemo(() => {
        if (!opened) return { kind: 'empty' };
        if (opened.kind === 'doc') {
          const doc = documents.find((item) => item.id === opened.id) || null;
          if (!doc) return { kind: 'missing' };
          const status = docStatus(doc);
          const translation = translationOf(doc) || {};
          // The gate lives on the public job, not on the library document
          // summary. Lead decision: `readerReady === true` is authoritative;
          // otherwise a completed + translationReady translation counts only when
          // the quality gate is not blocked. `alignmentReady` alone never counts
          // (R1 finding: an old host aliased translationReady to it).
          const output = translation.jobId ? jobsById.get(translation.jobId) || null : null;
          const gate = qualityGateOf(output);
          const summaryReaderReady = translation.readerReady === true;
          const reader = summaryReaderReady || (docHasReader(doc) && readableQuality(gate));
          // PT-04 §1: running → progress only; a completed doc that is not
          // readable (quality gate blocked / render missing) → blocking pane,
          // never a half-built reader.
          const completed = status === 'translated';
          const mode = reader ? 'reader' : status === 'running' ? 'running' : completed ? 'blocked' : 'source';
          return {
            kind: 'doc',
            mode,
            doc,
            status,
            translation,
            jobId: translation.jobId || '',
            reader,
            completed,
            blockedCompleted: completed && !reader,
            failed: status === 'failed',
            progress: roundPercent(translation.progress),
            message: translation.message || '',
          };
        }
        const job = jobsById.get(opened.id) || null;
        if (!job) return { kind: 'job-loading', jobId: opened.id };
        const reader = jobHasReader(job);
        const completed = job.status === 'completed';
        const mode = reader ? 'reader' : completed ? 'blocked' : 'progress';
        return {
          kind: 'job',
          mode,
          job,
          jobId: job.id,
          reader,
          completed,
          blockedCompleted: completed && !reader,
          failed: job.status === 'failed' || job.status === 'cancelled',
          progress: roundPercent(job.progress),
          message: job.message || '',
        };
      }, [opened, documents, jobsById]);

      // Manual "read anyway" override for a completed-but-blocked translation:
      // the quality gate only blocks the AUTOMATIC open + ready toast; the user
      // may still open the reader and then sees the quality warning strip.
      const viewerKey = viewModel.kind === 'doc' && viewModel.doc
        ? 'doc:' + viewModel.doc.id
        : viewModel.kind === 'job' && viewModel.job ? 'job:' + viewModel.job.id : '';
      const forcedReader = Boolean(viewModel.blockedCompleted && viewerKey && readerOverride === viewerKey);
      const effectiveView = forcedReader ? { ...viewModel, mode: 'reader', reader: true, forcedReader: true } : viewModel;

      const readerSrc = effectiveView.reader && effectiveView.jobId
        ? readerUrl({
          jobId: effectiveView.jobId,
          docId: effectiveView.kind === 'doc' && effectiveView.doc ? effectiveView.doc.id : '',
          compare: compareOn,
          lang,
          version: readerVersion,
        })
        : '';
      const sourceUrl = viewModel.kind === 'doc' && viewModel.doc ? libraryFileUrl(viewModel.doc.id) : '';
      // The preview tab shows the final typeset HTML; it stays closed (progress
      // view) until the translation is actually readable (PT-04 §1).
      const previewReady = effectiveView.reader === true;
      const currentJob = (() => {
        const active = activeJobId ? jobsById.get(activeJobId) : null;
        if (active && jobRunning(active)) return active;
        const runningJob = allJobs.find((job) => jobRunning(job));
        if (runningJob) return runningJob;
        return active || null;
      })();

      /* -------------------------------------------------------- feedback */
      const showToast = useCallback((text, tone) => {
        if (!text) return;
        setToast({ text: String(text), tone: tone === 'err' ? 'err' : 'ok', id: Date.now() + Math.random() });
      }, []);
      useEffect(() => {
        if (!toast) return undefined;
        const timer = window.setTimeout(() => setToast(null), 3600);
        return () => window.clearTimeout(timer);
      }, [toast]);
      const fail = useCallback((problem) => {
        const message = requestErrorMessage(problem, tRef.current);
        setError(message);
        showToast(tRef.current('actionFailed') + '：' + message, 'err');
      }, [showToast]);
      const markAction = useCallback(() => {
        lastActionRef.current = Date.now();
      }, []);

      /* ------------------------------------------------ environment panel */
      const applyEnvReport = useCallback((env) => {
        setEnvReport(env || null);
        if (env && env.settings) {
          setEnvDraft({
            mode: env.settings.mode || 'plugin',
            dir: env.settings.envDirIsDefault ? '' : (env.settings.envDir || ''),
            mirrorId: env.settings.mirrorId || 'default',
          });
        }
        return env || null;
      }, []);

      const loadEnv = useCallback(async (refresh) => {
        setEnvBusy(true);
        try {
          const data = await request(BASE + 'api/env' + (refresh ? '?refresh=1' : ''));
          return applyEnvReport(data && data.env);
        } catch (problem) {
          if (!(problem && problem.status === 401)) fail(problem);
          return null;
        } finally {
          setEnvBusy(false);
        }
      }, [applyEnvReport, fail]);

      const openEnvPanel = useCallback(() => {
        setSidebarTab('env');
        setSidebarOpen(true);
      }, []);

      const pollEnvInstall = useCallback(async (id) => {
        try {
          const data = await request(BASE + 'api/env/install' + (id ? '?id=' + encodeURIComponent(id) : ''));
          const view = data && data.install;
          if (!view) {
            setEnvInstall(null);
            return null;
          }
          setEnvInstall(view);
          if (view.status !== 'running') {
            void loadEnv(true);
            if (view.status === 'succeeded') showToast(tRef.current('envInstallDone'));
            else if (view.status === 'cancelled') showToast(tRef.current('envInstallCancelled'));
            else showToast(tRef.current('envInstallFailed').replace('{msg}', String(view.error || '')), 'err');
          }
          return view;
        } catch (problem) {
          fail(problem);
          return null;
        }
      }, [fail, loadEnv, showToast]);

      useEffect(() => {
        void loadEnv(false);
      }, [loadEnv]);

      useEffect(() => {
        if (!envInstall || envInstall.status !== 'running') return undefined;
        const id = envInstall.id;
        const timer = window.setInterval(() => { void pollEnvInstall(id); }, 900);
        return () => window.clearInterval(timer);
      }, [envInstall && envInstall.id, envInstall && envInstall.status, pollEnvInstall]);

      const startEnvInstall = useCallback(async (ids) => {
        setEnvBusy(true);
        try {
          const body = {
            mode: envDraft.mode,
            mirrorId: envDraft.mirrorId,
          };
          if (Array.isArray(ids) && ids.length > 0) body.ids = ids.filter((id) => typeof id === 'string');
          if (envDraft.mode === 'custom' && envDraft.dir.trim()) body.dir = envDraft.dir.trim();
          const data = await request(BASE + 'api/env/install', { method: 'POST', body: JSON.stringify(body) });
          if (data && data.install) setEnvInstall(data.install);
        } catch (problem) {
          if (problem && problem.data && problem.data.install) setEnvInstall(problem.data.install);
          fail(problem);
        } finally {
          setEnvBusy(false);
        }
      }, [envDraft.dir, envDraft.mirrorId, envDraft.mode, fail]);

      const cancelEnvInstall = useCallback(async () => {
        try {
          const data = await request(BASE + 'api/env/install/cancel', { method: 'POST' });
          if (data && data.install) setEnvInstall(data.install);
        } catch (problem) {
          fail(problem);
        }
      }, [fail]);

      const saveEnvSettings = useCallback(async () => {
        setEnvBusy(true);
        try {
          const body = { mode: envDraft.mode, mirrorId: envDraft.mirrorId, envDir: '' };
          if (envDraft.mode === 'custom' && envDraft.dir.trim()) body.envDir = envDraft.dir.trim();
          const data = await request(BASE + 'api/env/settings', { method: 'POST', body: JSON.stringify(body) });
          applyEnvReport(data && data.env);
          showToast(tRef.current('envSaved'));
        } catch (problem) {
          fail(problem);
        } finally {
          setEnvBusy(false);
        }
      }, [applyEnvReport, envDraft.dir, envDraft.mirrorId, envDraft.mode, fail, showToast]);

      /* -------------------------------------------------------- models panel */
      const refreshHealth = useCallback(async () => {
        try {
          const data = await request(BASE + 'api/health');
          if (data && typeof data === 'object') setHealth(data);
        } catch {
          /* The save already succeeded; the health pill keeps its last value. */
        }
      }, []);

      /* Commit one host snapshot: new baseline draft (dirty resets), no stale
       * error list, and an API-key provider that still exists in the catalog. */
      const applyModelsResponse = useCallback((next, keepPrevious) => {
        const merged = modelsMergeResponse(keepPrevious ? modelsDataRef.current : null, next);
        const draft = modelsDraftFromResponse(merged);
        setModelsData(merged);
        setModelsDraft(draft);
        setModelsBaseline(modelsDraftSignature(draft));
        setModelsErrors([]);
        setModelsError('');
        setModelsApiKey((previous) => {
          const provider = modelsDefaultApiKeyProvider(merged.providers, previous.provider);
          if (provider === previous.provider) return previous;
          return { ...previous, provider, value: '' };
        });
        return merged;
      }, []);

      const loadModels = useCallback(async (refresh) => {
        // The panel loads lazily on first open; only an explicit refresh re-reads
        // (the host caches the catalog for ~30s, `refresh=1` asks it to bypass).
        modelsAttemptedRef.current = true;
        setModelsBusy(true);
        setModelsError('');
        try {
          const data = await request(MODELS_API.root + (refresh ? '?refresh=1' : ''));
          return applyModelsResponse(data || {}, false);
        } catch (problem) {
          if (modelsUnavailable(problem)) {
            // Old host / reload in flight: degrade to the "not enabled" notice
            // instead of surfacing a raw request failure.
            setModelsData({ unavailable: true, message: requestErrorMessage(problem, tRef.current) });
            setModelsErrors([]);
            setModelsError('');
          } else {
            setModelsError(requestErrorMessage(problem, tRef.current));
          }
          return null;
        } finally {
          setModelsBusy(false);
        }
      }, [applyModelsResponse]);

      useEffect(() => {
        if (sidebarTab !== 'models' || modelsAttemptedRef.current) return;
        void loadModels(false);
      }, [sidebarTab, loadModels]);

      const changeModelsField = useCallback((path, value) => {
        setModelsDraft((previous) => modelsSetPath(previous, path, value));
        setModelsNotice('');
      }, []);

      const changeModelsProvider = useCallback((group, providerId) => {
        setModelsDraft((previous) => modelsWithProvider(previous, group, providerId));
        setModelsNotice('');
      }, []);

      const changeModelsModel = useCallback((group, modelId) => {
        setModelsDraft((previous) => modelsWithModel(previous, group, modelId));
        setModelsNotice('');
      }, []);

      const changeModelsStage = useCallback((stage, value) => {
        setModelsDraft((previous) => modelsWithStage(previous, stage, value));
        setModelsNotice('');
      }, []);

      /* §3.3 "generous preset": one click fills a whole budget group with the
       * host-advertised preset values (host report wins over the fallback). */
      const applyModelsPreset = useCallback((kind) => {
        setModelsDraft((previous) => modelsApplyPreset(previous, kind, modelsPresetsOf(modelsDataRef.current)));
        setModelsNotice('');
      }, []);

      const saveModels = useCallback(async () => {
        if (modelsBusy) return;
        setModelsBusy(true);
        setModelsErrors([]);
        setModelsError('');
        try {
          const payload = modelsDraftToPayload(modelsDraftRef.current);
          const data = await request(MODELS_API.root, { method: 'PUT', body: JSON.stringify(payload) });
          applyModelsResponse(data || {}, true);
          setModelsNotice(tRef.current('modelsSaved'));
          void refreshHealth();
        } catch (problem) {
          if (problem && problem.status === 400) setModelsErrors(modelsErrorsOf(problem));
          else fail(problem);
        } finally {
          setModelsBusy(false);
        }
      }, [applyModelsResponse, fail, modelsBusy, refreshHealth]);

      const resetModels = useCallback(async () => {
        if (modelsBusy) return;
        setModelsBusy(true);
        setModelsErrors([]);
        setModelsError('');
        try {
          const data = await request(MODELS_API.reset, { method: 'POST' });
          applyModelsResponse(data || {}, true);
          setModelsNotice(tRef.current('modelsResetDone'));
          void refreshHealth();
        } catch (problem) {
          fail(problem);
        } finally {
          setModelsBusy(false);
        }
      }, [applyModelsResponse, fail, modelsBusy, refreshHealth]);

      const changeModelsApiKey = useCallback((patch) => {
        setModelsApiKey((previous) => ({ ...previous, ...patch }));
        setModelsErrors([]);
        setModelsError('');
      }, []);

      const saveModelsApiKey = useCallback(async () => {
        const { provider, value } = modelsApiKeyRef.current;
        if (!provider || !value || modelsBusy) return;
        setModelsBusy(true);
        setModelsErrors([]);
        setModelsError('');
        try {
          await request(MODELS_API.apiKey, { method: 'POST', body: JSON.stringify({ provider, apiKey: value }) });
          // Never keep the typed secret in state longer than the request.
          setModelsApiKey((previous) => ({ ...previous, value: '' }));
          setModelsNotice(tRef.current('modelsKeySaved'));
          await loadModels(true);
        } catch (problem) {
          setModelsApiKey((previous) => ({ ...previous, value: '' }));
          if (problem && problem.status === 400) setModelsErrors(modelsErrorsOf(problem));
          else fail(problem);
        } finally {
          setModelsBusy(false);
        }
      }, [fail, loadModels, modelsBusy]);

      const clearModelsApiKey = useCallback(async () => {
        const provider = modelsApiKeyRef.current.provider;
        if (!provider || modelsBusy) return;
        setModelsBusy(true);
        setModelsErrors([]);
        setModelsError('');
        try {
          await request(MODELS_API.apiKey + '?provider=' + encodeURIComponent(provider), { method: 'DELETE' });
          setModelsNotice(tRef.current('modelsKeyCleared'));
          await loadModels(true);
        } catch (problem) {
          if (problem && problem.status === 400) setModelsErrors(modelsErrorsOf(problem));
          else fail(problem);
        } finally {
          setModelsBusy(false);
        }
      }, [fail, loadModels, modelsBusy]);

      /*
       * Cross-window invalidation channel. Declared BEFORE every `useCallback`
       * that posts to it and lists it in its dependency array: dependency arrays
       * are evaluated during render, so referencing a later `const` would be a
       * TDZ ReferenceError (invisible to `node --check`).
       */
      const broadcast = useCallback((kind) => {
        const channel = broadcastRef.current;
        if (!channel) return;
        try { channel.postMessage({ kind: String(kind || ''), at: Date.now() }); } catch { /* channel closed */ }
      }, []);

      /* ------------------------------------------- host active view (PT-07 §C2) */
      const resetSignatures = useCallback(() => {
        prevDocSigRef.current = '';
        prevJobSigRef.current = '';
      }, []);

      /*
       * The host owns the process-scoped active view (`/api/active-view`); the
       * console is its only writer and the standalone workbench follows it.
       * Writes are fire-and-forget: the in-page viewer must never wait on the
       * host roundtrip and an old host (404) is silently tolerated. Explicit
       * nulls keep the write unambiguous (`docId` is the primary key).
       */
      const putActiveView = useCallback((view) => {
        const source = view && typeof view === 'object' ? view : {};
        const payload = {};
        if (Object.prototype.hasOwnProperty.call(source, 'docId')) {
          payload.docId = source.docId === null ? null : String(source.docId || '');
        }
        if (Object.prototype.hasOwnProperty.call(source, 'jobId')) {
          payload.jobId = source.jobId === null ? null : String(source.jobId || '');
        }
        if (!Object.keys(payload).length) return;
        try {
          request(BASE + 'api/active-view', { method: 'PUT', body: JSON.stringify(payload) })
            .then(() => broadcast('view'))
            .catch(() => { /* old host or transient failure: the local view still works */ });
        } catch {
          /* ignore: the active view is a cross-window hint, never a local blocker */
        }
      }, [broadcast]);

      const markManualOpen = useCallback(() => {
        lastManualOpenRef.current = Date.now();
        markAction();
      }, [markAction]);

      /* ------------------------------------------------ shared prefs / sidebar */
      /* Read-only application of another window's preference write (storage or
       * broadcast): never re-write, avoid a ping-pong between windows. */
      const syncTranslatePrefsFromStorage = useCallback(() => {
        const saved = readTranslateOpts();
        if (!saved) return;
        const savedLang = normalizeTranslateLang(saved.targetLang);
        if (savedLang) setTargetLang(savedLang);
        if (saved.maxTerms !== undefined) setMaxTerms(normalizeMaxTerms(saved.maxTerms));
      }, []);

      const updateTranslateLang = useCallback((value) => {
        setTargetLang(value);
        const langValue = normalizeTranslateLang(value);
        if (!langValue) return;
        writeTranslateOpts({ targetLang: langValue, maxTerms: normalizeMaxTerms(maxTerms) });
        broadcast('translate-prefs');
      }, [broadcast, maxTerms]);

      const updateMaxTerms = useCallback((value) => {
        // 0 = auto (model decides); explicit values are clamped to the host's
        // 4–64 soft-cap range. Persist exactly what will be POSTed.
        const normalized = normalizeMaxTerms(value);
        setMaxTerms(normalized);
        writeTranslateOpts({ targetLang: normalizeTranslateLang(targetLang) || 'zh-CN', maxTerms: normalized });
        broadcast('translate-prefs');
      }, [broadcast, targetLang]);

      /* Persist sidebar geometry/tab. */
      useEffect(() => {
        try {
          window.localStorage.setItem(SIDEBAR_OPEN_KEY, sidebarOpen ? '1' : '0');
          window.localStorage.setItem(SIDEBAR_TAB_KEY, sidebarTab);
          window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(sidebarWidth)));
        } catch {
          /* ignore */
        }
      }, [sidebarOpen, sidebarTab, sidebarWidth]);

      /* <900px: the sidebar becomes an overlay drawer. */
      useEffect(() => {
        let mql = null;
        const onChange = (event) => setCompact(Boolean(event && event.matches));
        try {
          mql = window.matchMedia('(max-width: 900px)');
          setCompact(mql.matches);
          if (mql.addEventListener) mql.addEventListener('change', onChange);
          else if (mql.addListener) mql.addListener(onChange);
        } catch {
          mql = null;
        }
        return () => {
          try {
            if (!mql) return;
            if (mql.removeEventListener) mql.removeEventListener('change', onChange);
            else if (mql.removeListener) mql.removeListener(onChange);
          } catch {
            /* ignore */
          }
        };
      }, []);

      /* First run: seed the shared translate prefs from the host health defaults. */
      useEffect(() => {
        if (prefsInitRef.current || !health || !health.ok) return;
        prefsInitRef.current = true;
        if (readTranslateOpts()) return;
        const defaults = health.defaults && typeof health.defaults === 'object' ? health.defaults : {};
        const langValue = normalizeTranslateLang(defaults.targetLang) || 'zh-CN';
        const terms = defaults.maxTerms !== undefined ? normalizeMaxTerms(defaults.maxTerms) : 0;
        writeTranslateOpts({ targetLang: langValue, maxTerms: terms });
        setTargetLang(langValue);
        setMaxTerms(terms);
      }, [health]);

      const fetchJobDetail = useCallback(async (jobId) => {
        if (!jobId) return;
        try {
          const data = await request(BASE + 'api/jobs/' + encodeURIComponent(jobId));
          const job = data && data.job;
          if (!job || !job.id) return;
          setExtraJobs((previous) => previous.some((item) => item.id === job.id)
            ? previous.map((item) => (item.id === job.id ? job : item))
            : [job, ...previous]);
        } catch (problem) {
          if (problem && problem.status === 401) setError(requestErrorMessage(problem, tRef.current));
        }
      }, []);

      /*
       * Idempotent reconcile of the host's active view (PT-07 §C2). The host is
       * the shared source of truth across console remounts; only changes that
       * resolve against the fresh library/jobs snapshot are applied. A user
       * action from the last 2 seconds wins (its PUT may still be in flight),
       * and a stale host view (deleted doc/job) is ignored instead of applied.
       */
      const reconcileActiveView = useCallback(async (payload, documentsNow, jobsNow) => {
        if (!Array.isArray(documentsNow)) return;
        if (Date.now() - lastManualOpenRef.current < 2000) return;
        const view = payload && typeof payload === 'object' && payload.view && typeof payload.view === 'object'
          ? payload.view
          : null;
        const current = openedRef.current;
        let desired = null;
        if (view) {
          const hostDocId = view.docId ? String(view.docId) : '';
          const hostJobId = hostDocId ? '' : (view.jobId ? String(view.jobId) : '');
          if (hostDocId) {
            if (!documentsNow.some((doc) => doc && doc.id === hostDocId)) return;
            desired = { kind: 'doc', id: hostDocId };
          } else if (hostJobId) {
            const listed = (Array.isArray(jobsNow) ? jobsNow : []).some((job) => job && job.id === hostJobId);
            if (!listed) {
              try {
                const data = await request(BASE + 'api/jobs/' + encodeURIComponent(hostJobId));
                const job = data && data.job;
                if (!job || !job.id) return;
                setExtraJobs((previous) => previous.some((item) => item.id === job.id)
                  ? previous.map((item) => (item.id === job.id ? job : item))
                  : [job, ...previous]);
              } catch {
                return;
              }
            } else {
              // Same detail enrichment as a manual job open.
              void fetchJobDetail(hostJobId);
            }
            desired = { kind: 'job', id: hostJobId };
          }
        }
        const same = desired
          ? Boolean(current && current.kind === desired.kind && current.id === desired.id)
          : !current;
        if (same) return;
        resetSignatures();
        setReaderOverride('');
        setOpened(desired);
        setViewTab('view');
        setPreviewTick(0);
        setReaderVersion((value) => value + 1);
      }, [fetchJobDetail, resetSignatures]);

      /* ------------------------------------------------------- fetching */
      const refreshAll = useCallback(async () => {
        lastFetchRef.current = Date.now();
        const [healthResult, libraryResult, jobsResult, viewerStateResult, activeViewResult] = await Promise.allSettled([
          request(BASE + 'api/health'),
          request(BASE + 'api/library'),
          request(BASE + 'api/jobs'),
          request(BASE + 'api/viewer-state'),
          request(BASE + 'api/active-view'),
        ]);
        if (healthResult.status === 'fulfilled') setHealth(healthResult.value);
        else setHealth({ ok: false });
        if (viewerStateResult.status === 'fulfilled') {
          const states = viewerStateResult.value && viewerStateResult.value.states;
          if (states && typeof states === 'object') viewerStatesRef.current = new Map(Object.entries(states));
        }
        let documentsNow = null;
        if (libraryResult.status === 'fulfilled') {
          const data = libraryResult.value || {};
          const snapshot = data.library || {};
          documentsNow = Array.isArray(snapshot.documents) ? snapshot.documents : [];
          setLibrary({
            folders: Array.isArray(snapshot.folders) ? snapshot.folders : [],
            documents: documentsNow,
          });
          setCounts(data.counts && typeof data.counts === 'object' ? data.counts : { folders: 0, documents: 0, translated: 0, running: 0 });
          setLibraryError('');
        } else {
          const reason = libraryResult.reason;
          setLibraryError(reason && reason.status === 404
            ? tRef.current('apiMissing')
            : requestErrorMessage(reason, tRef.current));
        }
        let listed = [];
        if (jobsResult.status === 'fulfilled') {
          listed = Array.isArray(jobsResult.value.jobs) ? jobsResult.value.jobs : [];
          setJobs(listed);
        }
        setLibraryLoading(false);
        // Keep the opened historical job fresh when it falls outside the
        // recent-jobs list window (old path-based jobs without docId).
        const openId = openedRef.current;
        let targetJobId = '';
        if (openId && openId.kind === 'job') targetJobId = openId.id;
        if (openId && openId.kind === 'doc') {
          const doc = docsRef.current.find((item) => item.id === openId.id);
          targetJobId = doc ? docJobId(doc) : '';
        }
        if (targetJobId && !listed.some((job) => job.id === targetJobId)) {
          try {
            const data = await request(BASE + 'api/jobs/' + encodeURIComponent(targetJobId));
            const job = data && data.job;
            if (job && job.id) {
              setExtraJobs((previous) => previous.some((item) => item.id === job.id)
                ? previous.map((item) => (item.id === job.id ? job : item))
                : [job, ...previous]);
            }
          } catch {
            /* Job detail is optional: the viewer falls back to the summary. */
          }
        }
        // PT-07 §C2: reconcile the host active view after the library/jobs
        // snapshot is known, so a stale view never selects a removed paper.
        if (activeViewResult.status === 'fulfilled' && documentsNow) {
          void reconcileActiveView(activeViewResult.value, documentsNow, listed);
        }
      }, [reconcileActiveView]);


      useEffect(() => {
        markAction();
        void refreshAll();
      }, [markAction, refreshAll]);

      useEffect(() => {
        if (!outputJobId || jobsById.has(outputJobId) || ensuredJobsRef.current.has(outputJobId)) return;
        ensuredJobsRef.current.add(outputJobId);
        void fetchJobDetail(outputJobId);
      }, [outputJobId, jobsById, fetchJobDetail]);

      /*
       * Cross-window sync (WORKBENCH-UX-03 / D): BroadcastChannel only carries an
       * invalidation kind. The console re-reads the host snapshot; it never trusts
       * payload data from another window. `storage`/focus/visibility catch changes
       * made by a window that has no channel (or an older bundle).
       */
      useEffect(() => {
        let channel = null;
        try {
          if (typeof window.BroadcastChannel === 'function') {
            channel = new window.BroadcastChannel(SYNC_CHANNEL);
          }
        } catch {
          channel = null;
        }
        broadcastRef.current = channel;
        const refreshSoon = () => {
          markAction();
          void refreshAll();
        };
        const onChannelMessage = (event) => {
          const kind = event && event.data && event.data.kind;
          if (!kind) return;
          if (kind === 'skills') { setSkillsSyncTick((value) => value + 1); return; }
          if (kind === 'translate-prefs') { syncTranslatePrefsFromStorage(); return; }
          refreshSoon();
        };
        if (channel) {
          if (channel.addEventListener) channel.addEventListener('message', onChannelMessage);
          else channel.onmessage = onChannelMessage;
        }
        const onStorage = (event) => {
          try {
            if (!event || !event.key) return;
            if (event.key === TRANSLATE_OPTS_KEY) { syncTranslatePrefsFromStorage(); return; }
            if (event.key === LANG_KEY) return;
            if (String(event.key).indexOf('pt.') === 0) refreshSoon();
          } catch {
            /* ignore */
          }
        };
        const onFocus = () => refreshSoon();
        const onVisible = () => {
          try {
            if (document.visibilityState === 'visible') refreshSoon();
          } catch {
            /* ignore */
          }
        };
        window.addEventListener('storage', onStorage);
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          if (channel) { try { channel.close(); } catch { /* ignore */ } }
          broadcastRef.current = null;
          window.removeEventListener('storage', onStorage);
          window.removeEventListener('focus', onFocus);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [markAction, refreshAll, syncTranslatePrefsFromStorage]);

      /* -------------------------------------------------------- polling */
      const running = documents.some((doc) => docStatus(doc) === 'running') || allJobs.some((job) => jobRunning(job));
      const runningRef = useRef(running);
      runningRef.current = running;
      useEffect(() => {
        let disposed = false;
        let timer = null;
        const tick = async () => {
          if (disposed) return;
          let hidden = false;
          try { hidden = document.visibilityState === 'hidden'; } catch { hidden = false; }
          if (hidden) {
            timer = window.setTimeout(tick, 2000);
            return;
          }
          const now = Date.now();
          const fast = runningRef.current || now - lastActionRef.current < 15000;
          const interval = fast ? 1500 : 8000;
          if (now >= lastFetchRef.current + interval) await refreshAll();
          if (disposed) return;
          const nextDelay = Math.max(300, Math.min(2000, lastFetchRef.current + interval - Date.now()));
          timer = window.setTimeout(tick, nextDelay);
        };
        timer = window.setTimeout(tick, 1200);
        const onVisibility = () => {
          try {
            if (document.visibilityState === 'visible') lastFetchRef.current = 0;
          } catch {
            /* ignore */
          }
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
          disposed = true;
          if (timer) window.clearTimeout(timer);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [refreshAll]);

      /* ------------------------------------- auto-update of the viewer */
      // PT-04 §1: the in-page viewer may only switch to the reader after the
      // job settled `completed` AND the host marked it ready. A running job's
      // (possibly leaked) early ready flag never enters the signature; there is
      // no early "translation text is ready" toast any more.
      const docSig = viewModel.kind === 'doc'
        ? [viewModel.doc.id, viewModel.status, viewModel.jobId, viewModel.reader ? 1 : 0].join('|')
        : '';
      useEffect(() => {
        if (!docSig) {
          prevDocSigRef.current = '';
          return;
        }
        const previous = prevDocSigRef.current;
        prevDocSigRef.current = docSig;
        if (!previous) return;
        const [prevId, prevStatus, prevJobId, prevReady] = previous.split('|');
        const [curId, curStatus, curJobId, curReady] = docSig.split('|');
        if (curId !== prevId) return;
        const jobChanged = curJobId !== prevJobId;
        const completed = prevStatus === 'running' && curStatus === 'translated';
        const readableNow = curStatus === 'translated' && curReady === '1';
        if (jobChanged || completed) {
          markAction();
          setReaderVersion((value) => value + 1);
          // A new running job also changes translation.jobId (the create action
          // already toasts "job created"), so the viewer update toast is only
          // for a settled translation that is actually readable.
          if (readableNow) {
            setViewTab('view');
            showToast(tRef.current('windowUpdated'));
          }
          return;
        }
        if (prevReady !== '1' && curReady === '1' && curStatus === 'translated') {
          // Readability became true for the same settled job (e.g. a quality
          // re-check): reload the reader but never show an "early ready" toast.
          setReaderVersion((value) => value + 1);
          setViewTab('view');
        }
      }, [docSig, markAction, showToast]);

      const jobSig = viewModel.kind === 'job'
        ? [viewModel.job.id, viewModel.job.status, viewModel.reader ? 1 : 0].join('|')
        : '';
      useEffect(() => {
        if (!jobSig) {
          prevJobSigRef.current = '';
          return;
        }
        const previous = prevJobSigRef.current;
        prevJobSigRef.current = jobSig;
        if (!previous) return;
        const [prevId, prevStatus, prevReady] = previous.split('|');
        const [curId, curStatus, curReady] = jobSig.split('|');
        if (curId !== prevId) return;
        const completed = prevStatus === 'running' && curStatus === 'completed';
        const readyBecame = prevReady !== '1' && curReady === '1';
        if (completed || readyBecame) {
          setReaderVersion((value) => value + 1);
          if (curStatus === 'completed' && curReady === '1') showToast(tRef.current('windowUpdated'));
        }
      }, [jobSig, showToast]);

      /* Auto-expand folders the first time the host reports them. */
      useEffect(() => {
        setExpandedFolders((previous) => {
          let changed = false;
          const next = new Set(previous);
          for (const folder of folders) {
            if (!folder || !folder.id || knownFolderIdsRef.current.has(folder.id)) continue;
            knownFolderIdsRef.current.add(folder.id);
            next.add(folder.id);
            changed = true;
          }
          return changed ? next : previous;
        });
      }, [folders]);

      /* Drop a stale upload target when its folder disappears. */
      useEffect(() => {
        if (uploadFolderId && !folderMap.has(uploadFolderId)) setUploadFolderId(null);
      }, [folderMap, uploadFolderId]);

      /* -------------------------------------------------------- actions */
      const toggleFolder = useCallback((folderId) => {
        setExpandedFolders((previous) => {
          const next = new Set(previous);
          if (next.has(folderId)) next.delete(folderId);
          else next.add(folderId);
          return next;
        });
      }, []);
      const selectFolder = useCallback((folderId) => setUploadFolderId(folderId || null), []);

      /* ----------------------------------------------- sidebar (UX-03 / B) */
      const toggleSidebar = useCallback(() => {
        const next = !sidebarOpenRef.current;
        setSidebarOpen(next);
        if (next && focusMode) {
          setFocusMode(false);
          try { window.localStorage.setItem(FOCUS_KEY, '0'); } catch { /* ignore */ }
        }
      }, [focusMode]);
      const closeSidebar = useCallback(() => setSidebarOpen(false), []);
      const beginSidebarResize = useCallback((event) => {
        event.preventDefault();
        resizingRef.current = true;
        setResizingSidebar(true);
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      }, []);
      const moveSidebarResize = useCallback((event) => {
        if (!resizingRef.current) return;
        setSidebarWidth(clampSidebarWidth(window.innerWidth - event.clientX));
      }, []);
      const endSidebarResize = useCallback((event) => {
        if (!resizingRef.current) return;
        resizingRef.current = false;
        setResizingSidebar(false);
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
      }, []);
      const nudgeSidebarWidth = useCallback((delta) => {
        setSidebarWidth(clampSidebarWidth(sidebarWidthRef.current + delta));
      }, []);
      // Double-click / Home: restore the default width (the persisted key is
      // rewritten by the persistence effect).
      const resetSidebarWidth = useCallback(() => {
        setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
      }, []);

      const setComparePersist = useCallback((next) => {
        setCompareOn(Boolean(next));
        try { window.localStorage.setItem(COMPARE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      }, []);
      const toggleCompare = useCallback(() => {
        setCompareOn((previous) => {
          const next = !previous;
          try { window.localStorage.setItem(COMPARE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
          return next;
        });
      }, []);
      const toggleFocus = useCallback(() => {
        const next = !focusMode;
        setFocusMode(next);
        try { window.localStorage.setItem(FOCUS_KEY, next ? '1' : '0'); } catch { /* ignore */ }
        // Focus view = collapsed sidebar; leaving focus restores it.
        setSidebarOpen(!next);
      }, [focusMode]);
      const switchLang = useCallback(() => {
        setLang((previous) => {
          const next = previous === 'zh-CN' ? 'en' : 'zh-CN';
          try { window.localStorage.setItem(LANG_KEY, next); } catch { /* ignore */ }
          return next;
        });
      }, []);

      const openDoc = useCallback((docId, options) => {
        if (!docId) return;
        markManualOpen();
        resetSignatures();
        setReaderOverride('');
        setOpened({ kind: 'doc', id: docId });
        setViewTab('view');
        setPreviewTick(0);
        setReaderVersion((value) => value + 1);
        if (options && options.compare) setComparePersist(true);
        // PT-07 §C2: publish the manual open so the workbench window follows.
        putActiveView({ docId, jobId: null });
        const doc = docsRef.current.find((item) => item.id === docId);
        const jobId = doc ? docJobId(doc) : '';
        if (jobId && !ensuredJobsRef.current.has(jobId)) {
          ensuredJobsRef.current.add(jobId);
          void fetchJobDetail(jobId);
        }
      }, [fetchJobDetail, markManualOpen, putActiveView, resetSignatures, setComparePersist]);

      const openJob = useCallback((job) => {
        if (!job || !job.id) return;
        if (job.docId && docsRef.current.some((doc) => doc.id === job.docId)) {
          openDoc(job.docId);
          return;
        }
        markManualOpen();
        resetSignatures();
        setReaderOverride('');
        setOpened({ kind: 'job', id: job.id });
        setViewTab('view');
        setPreviewTick(0);
        setReaderVersion((value) => value + 1);
        putActiveView({ docId: null, jobId: job.id });
        void fetchJobDetail(job.id);
      }, [fetchJobDetail, markManualOpen, openDoc, putActiveView, resetSignatures]);

      // Explicit user action on a blocked-completed translation: open the
      // reader anyway (quality warning strip stays visible until fixed).
      const openReaderAnyway = useCallback(() => {
        const target = viewerKey;
        if (!target) return;
        markAction();
        setReaderOverride(target);
        setViewTab('view');
        setReaderVersion((value) => value + 1);
      }, [markAction, viewerKey]);

      /**
       * Open the standalone workbench window (system browser on Desktop; a real
       * same-origin popup on web). Runs synchronously inside the user gesture so
       * popup blockers allow it. Desktop performs exactly ONE window.open call and
       * treats the null return as success (DSH Desktop routes http(s) window.open
       * through setWindowOpenHandler -> shell.openExternal and always returns null
       * to JS, so a null return must never be retried or fallen back); web attempts
       * one popup and falls back to the in-page viewer only when it is blocked.
       * Returns true when the launch was started (the one-time launch URL is
       * minted asynchronously; a failure is reported by toast and leaves the
       * in-page viewer in place), false when the web popup was blocked.
       */
      const openStandalone = useCallback((target) => {
        const spec = target || {};
        const targetDocId = spec.docId ? String(spec.docId) : '';
        const targetJobId = spec.jobId ? String(spec.jobId) : '';
        // PT-07 §C2/C3: the workbench follows the host active view (the URL
        // doc/job is only read by old hosts), so opening a window for a specific
        // paper is a user action on that paper: sync the in-page view first
        // (which also PUTs the active view) so both windows show the same paper.
        const current = openedRef.current;
        const sameAsCurrent = Boolean(current && (
          (targetDocId && current.kind === 'doc' && current.id === targetDocId)
          || (targetJobId && current.kind === 'job' && current.id === targetJobId)
        ));
        if (!sameAsCurrent) {
          if (targetDocId) openDoc(targetDocId, spec.compare ? { compare: true } : undefined);
          else if (targetJobId) {
            const job = jobsRef.current.find((item) => item.id === targetJobId);
            if (job) openJob(job);
          }
        }
        const query = new URLSearchParams();
        if (targetDocId) query.set('doc', targetDocId);
        if (targetJobId) query.set('job', targetJobId);
        if (spec.compare) query.set('compare', '1');
        if (spec.notes) query.set('notes', '1');
        query.set('lang', lang);
        // PT-15: cache-busting asset generation for the workbench window (the
        // static HTML itself is cached by the browser).
        query.set('v', '20261228-pt22');
        // A system-browser window carries no Harness cookie. Each click asks
        // the host for a one-time, 60 s launch URL (`?launch=<nonce>`) that the
        // host redeems for an HttpOnly workbench session cookie when the page
        // loads; no long-lived token ever appears in a URL or in health.
        const mintLaunchUrl = async () => {
          const data = await request(BASE + 'api/workbench/launch', { method: 'POST', body: '{}' });
          const target = new URL(String((data && data.url) || ''));
          if (!/^https?:$/.test(target.protocol) || !target.searchParams.get('launch')) throw new Error('invalid launch URL');
          for (const [name, value] of query.entries()) target.searchParams.set(name, value);
          return target.toString();
        };
        const key = targetDocId ? 'doc:' + targetDocId : targetJobId ? 'job:' + targetJobId : '';
        const saved = viewerStatesRef.current.get(key) || {};
        const toInt = (value, min, max, fallbackValue) => {
          const number = Number(value);
          if (!Number.isFinite(number)) return fallbackValue;
          return Math.max(min, Math.min(max, Math.round(number)));
        };
        const availWidth = (window.screen && Number(window.screen.availWidth)) || 1600;
        const availHeight = (window.screen && Number(window.screen.availHeight)) || 1000;
        // Clamp ranges follow the frozen viewer-state contract (host accepts
        // width/height 400..10000 and left/top -10000..10000 so negative
        // multi-monitor coordinates survive a roundtrip).
        const width = toInt(saved.width, 400, 10000, Math.min(1500, availWidth));
        const height = toInt(saved.height, 400, 10000, Math.min(950, availHeight));
        const left = toInt(saved.left, -10000, 10000, Math.max(0, Math.round((availWidth - Math.min(1500, availWidth)) / 2)));
        const top = toInt(saved.top, -10000, 10000, Math.max(0, Math.round((availHeight - Math.min(950, availHeight)) / 2)));
        const features = [
          'popup=yes',
          'resizable=yes',
          'scrollbars=yes',
          'width=' + width,
          'height=' + height,
          'left=' + left,
          'top=' + top,
        ].join(',');
        const windowName = 'pt-viewer-' + (targetDocId || targetJobId || 'empty');
        markAction();
        const launchFailed = (error) => {
          // The in-page viewer was already synced above; no second openDoc/openJob.
          const detail = error && error.message ? ' (' + error.message + ')' : '';
          showToast((error && error.status === 503 ? tRef.current('windowUnavailable') : tRef.current('windowLaunchFailed')) + detail, 'err');
        };
        if (isDesktopShell()) {
          // DSH Desktop converts http(s) window.open into shell.openExternal and
          // denies the popup, so JS always gets null here (Electron applies no
          // user-gesture popup blocker). One call only, after the launch URL is
          // minted: never retry and never fall back in-page.
          void mintLaunchUrl().then((url) => {
            try { window.open(url); } catch { /* handled out of process */ }
            lastWindowedKeyRef.current = key;
            showToast(tRef.current('windowOpened'));
          }, launchFailed);
          return true;
        }
        // Web: open the popup synchronously inside the user gesture (popup
        // blockers), then navigate it once the one-time launch URL is minted.
        // A same-named workbench window that is already open is reused as is
        // (empty URL = no navigation) and must never be closed on failure.
        let opened = null;
        try { opened = window.open('', windowName, features); } catch { opened = null; }
        if (!opened) {
          // Web popup blocked: the in-page viewer already shows the target (it
          // was synced before window.open), so only report the failed popup.
          showToast(tRef.current('windowFallback'), 'err');
          return false;
        }
        const isBlankPopup = () => {
          try { return !opened.closed && opened.location.href === 'about:blank'; } catch { return false; }
        };
        const freshPopup = isBlankPopup();
        void mintLaunchUrl().then((url) => {
          try {
            if (opened.closed) throw new Error('window closed');
            opened.location.replace(url);
          } catch (error) {
            launchFailed(error);
            return;
          }
          try { opened.focus(); } catch { /* ignore */ }
          lastWindowedKeyRef.current = key;
          showToast(tRef.current('windowOpened'));
        }, (error) => {
          if (freshPopup && isBlankPopup()) {
            try { opened.close(); } catch { /* ignore */ }
          }
          launchFailed(error);
        });
        return true;
      }, [lang, markAction, openDoc, openJob, showToast]);

      const openStandaloneDoc = useCallback((docId, options) => {
        if (!docId) return false;
        return openStandalone({ docId, compare: Boolean(options && options.compare), notes: Boolean(options && options.notes) });
      }, [openStandalone]);

      const openStandaloneJob = useCallback((job) => {
        if (!job || !job.id) return false;
        if (job.docId && docsRef.current.some((doc) => doc.id === job.docId)) {
          return openStandalone({ docId: job.docId });
        }
        const openedWindow = openStandalone({ jobId: job.id });
        if (!openedWindow) openJob(job);
        return openedWindow;
      }, [openJob, openStandalone]);

      const openWorkbenchWindow = useCallback(() => {
        const current = openedRef.current;
        if (current && current.kind === 'doc') return openStandalone({ docId: current.id, compare: compareOnRef.current });
        if (current && current.kind === 'job') {
          const job = jobsRef.current.find((item) => item.id === current.id);
          if (job) return openStandaloneJob(job);
        }
        // PT-07 §C2: an empty in-page view opens the workbench WITHOUT a
        // document and without inventing one (the old docsRef[0] fallback was
        // the reported bug: an empty viewer opened a previous paper). The
        // workbench follows the host active view and shows its own empty state.
        // Desktop keeps the single window.open call; the toast is unchanged.
        return openStandalone({});
      }, [openStandalone, openStandaloneJob]);

      const startTranslation = useCallback(async (docId) => {
        const targetId = docId || (openedRef.current && openedRef.current.kind === 'doc' ? openedRef.current.id : '');
        if (!targetId) {
          setError(tRef.current('selectFirst'));
          return;
        }
        // Environment gate: mirror the host's own 412 before touching the job
        // queue, and send the user to the panel that can fix it.
        let envReady = envReport;
        if (!envReady) envReady = await loadEnv(false);
        if (!envReady || envReady.ok !== true) {
          openEnvPanel();
          showToast(tRef.current('envNotReadyToast'), 'err');
          return;
        }
        if (busy || uploading) return;
        setBusy(true);
        markAction();
        setError('');
        // A new job resets any "read anyway" override: the quality gate must be
        // re-evaluated for the fresh translation.
        setReaderOverride('');
        try {
          // Shared prefs are the single source of truth for a new job; fall back
          // to local state when nothing was ever saved.
          const savedPrefs = readTranslateOpts() || {};
          const jobLang = normalizeTranslateLang(savedPrefs.targetLang)
            || normalizeTranslateLang(targetLang)
            || 'zh-CN';
          const jobTerms = savedPrefs.maxTerms !== undefined
            ? normalizeMaxTerms(savedPrefs.maxTerms)
            : normalizeMaxTerms(maxTerms);
          const data = await request(BASE + 'api/jobs', {
            method: 'POST',
            body: JSON.stringify({ docId: targetId, targetLang: jobLang, maxTerms: jobTerms }),
          });
          const job = data && data.job;
          if (job && job.id) {
            setActiveJobId(job.id);
            setExtraJobs((previous) => previous.some((item) => item.id === job.id)
              ? previous.map((item) => (item.id === job.id ? job : item))
              : [job, ...previous]);
          }
          await refreshAll();
          broadcast('jobs');
          showToast(tRef.current('jobCreated'));
          if (!openedRef.current) openDoc(targetId);
        } catch (problem) {
          const envCode = String((problem && problem.data && problem.data.code) || '');
          if (envCode === 'env-not-ready' || envCode === 'env-python-missing') {
            openEnvPanel();
            void loadEnv(true);
            showToast(tRef.current('envNotReadyToast'), 'err');
            return;
          }
          if (problem && problem.status === 409) {
            // Host idempotency guard: this document already has a queued/running
            // job. Select it instead of surfacing a raw conflict error.
            const existingJobId = problem.existingJobId
              || (problem.data && problem.data.existingJobId)
              || '';
            if (existingJobId) setActiveJobId(String(existingJobId));
            await refreshAll();
            broadcast('jobs');
            if (existingJobId) void fetchJobDetail(String(existingJobId));
            openDoc(targetId);
            showToast(tRef.current('duplicateJob'));
            return;
          }
          fail(problem);
        } finally {
          setBusy(false);
        }
      }, [busy, envReport, fail, fetchJobDetail, loadEnv, markAction, maxTerms, openDoc, openEnvPanel, refreshAll, showToast, targetLang, uploading]);

      const cancelJob = useCallback(async (jobId) => {
        if (!jobId) return;
        markAction();
        try {
          const data = await request(BASE + 'api/jobs/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST' });
          const job = data && data.job;
          if (job && job.id) {
            setExtraJobs((previous) => previous.some((item) => item.id === job.id)
              ? previous.map((item) => (item.id === job.id ? job : item))
              : [job, ...previous]);
          }
          await refreshAll();
          broadcast('jobs');
          showToast(tRef.current('cancelled'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, refreshAll, showToast]);

      /*
       * Per-row job deletion (settled jobs only). Deletes the host record and
       * the job folder; outputs already aggregated into the document workspace
       * are kept by the host. If the deleted job is what the viewer is showing,
       * clear the opened view so later polls cannot 404 on a removed job.
       */
      const deleteJob = useCallback(async (jobId) => {
        if (!jobId) return;
        markAction();
        try {
          await request(BASE + 'api/jobs/' + encodeURIComponent(jobId), { method: 'DELETE' });
          const current = openedRef.current;
          if (current && current.kind === 'job' && current.id === jobId) {
            resetSignatures();
            setOpened(null);
            setViewTab('view');
            // PT-07 §C2: clear the shared active view (host + workbench follow).
            putActiveView({ docId: null, jobId: null });
          }
          ensuredJobsRef.current.delete(jobId);
          setExtraJobs((previous) => previous.filter((job) => job.id !== jobId));
          setActiveJobId((previous) => (previous === jobId ? '' : previous));
          await refreshAll();
          setModal(null);
          broadcast('jobs');
          showToast(tRef.current('jobDeleted'));
        } catch (problem) {
          fail(problem);
          // A 409 means the job is still queued/running: refresh so the row
          // shows its current state, but keep the dialog open for retry.
          void refreshAll();
        }
      }, [fail, markAction, putActiveView, refreshAll, resetSignatures, showToast]);

      const uploadFiles = useCallback(async (fileList, folderId) => {
        const targetFolder = folderId === undefined ? uploadFolderId : folderId;
        const all = Array.from(fileList || []);
        const files = all.filter((file) => /\.(pdf|docx)$/i.test(file.name || ''));
        if (files.length === 0) {
          if (all.length > 0) showToast(tRef.current('pdfOnly'), 'err');
          return [];
        }
        setUploading(true);
        markAction();
        setError('');
        const created = [];
        const failures = [];
        for (const file of files) {
          try {
            const buffer = await file.arrayBuffer();
            const query = new URLSearchParams({ name: file.name || 'paper.pdf' });
            if (targetFolder) query.set('folderId', targetFolder);
            const data = await request(BASE + 'api/library/documents?' + query.toString(), {
              method: 'POST',
              body: new Uint8Array(buffer),
              headers: { 'content-type': uploadContentType(file.name) },
            });
            if (data && data.document && data.document.id) created.push(data.document);
          } catch (problem) {
            failures.push(requestErrorMessage(problem, tRef.current));
          }
        }
        setUploading(false);
        await refreshAll();
        broadcast('library');
        if (created.length) {
          showToast(tRef.current('uploaded') + ' × ' + created.length);
          openDoc(created[created.length - 1].id);
        }
        if (failures.length) showToast(tRef.current('uploadFailed') + '：' + failures[0], 'err');
        return created;
      }, [markAction, openDoc, refreshAll, showToast, uploadFolderId]);

      const importPdf = useCallback(async (pdfPath) => {
        try {
          const data = await request(BASE + 'api/library/import', {
            method: 'POST',
            body: JSON.stringify({ path: pdfPath, folderId: uploadFolderId || null }),
          });
          markAction();
          await refreshAll();
          broadcast('library');
          showToast(tRef.current('imported'));
          const doc = data && data.document;
          setModal(null);
          if (doc && doc.id) openDoc(doc.id);
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, openDoc, refreshAll, showToast, uploadFolderId]);

      const createFolder = useCallback(async ({ name, parentId }) => {
        try {
          await request(BASE + 'api/library/folders', {
            method: 'POST',
            body: JSON.stringify({ name, parentId: parentId || null }),
          });
          markAction();
          await refreshAll();
          setModal(null);
          broadcast('library');
          showToast(tRef.current('folderCreated'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, refreshAll, showToast]);

      const renameFolder = useCallback(async (folderId, name) => {
        try {
          await request(BASE + 'api/library/folders/' + encodeURIComponent(folderId), {
            method: 'PATCH',
            body: JSON.stringify({ name }),
          });
          markAction();
          await refreshAll();
          setModal(null);
          broadcast('library');
          showToast(tRef.current('renamed'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, refreshAll, showToast]);

      const deleteFolder = useCallback(async (folderId) => {
        try {
          await request(BASE + 'api/library/folders/' + encodeURIComponent(folderId) + '?recursive=1', { method: 'DELETE' });
          markAction();
          await refreshAll();
          setModal(null);
          setUploadFolderId((previous) => (previous === folderId ? null : previous));
          broadcast('library');
          showToast(tRef.current('folderDeleted'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, refreshAll, showToast]);

      const renameDoc = useCallback(async (docId, name) => {
        try {
          await request(BASE + 'api/library/documents/' + encodeURIComponent(docId), {
            method: 'PATCH',
            body: JSON.stringify({ name }),
          });
          markAction();
          await refreshAll();
          setModal(null);
          broadcast('library');
          showToast(tRef.current('renamed'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, refreshAll, showToast]);

      const moveDoc = useCallback(async (docId, folderId) => {
        try {
          await request(BASE + 'api/library/documents/' + encodeURIComponent(docId), {
            method: 'PATCH',
            body: JSON.stringify({ folderId: folderId || null }),
          });
          markAction();
          await refreshAll();
          setModal(null);
          broadcast('library');
          showToast(tRef.current('moved'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, refreshAll, showToast]);

      const removeDoc = useCallback(async (docId) => {
        try {
          await request(BASE + 'api/library/documents/' + encodeURIComponent(docId), { method: 'DELETE' });
          markAction();
          if (openedRef.current && openedRef.current.kind === 'doc' && openedRef.current.id === docId) {
            resetSignatures();
            setOpened(null);
            setViewTab('view');
            putActiveView({ docId: null, jobId: null });
          }
          await refreshAll();
          setModal(null);
          broadcast('library');
          showToast(tRef.current('removed'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, putActiveView, refreshAll, resetSignatures, showToast]);

      // B2: explicit second-level delete of the document workspace folder.
      const deleteDocWorkspace = useCallback(async (docId) => {
        try {
          await request(BASE + 'api/library/documents/' + encodeURIComponent(docId) + '?workspace=1', { method: 'DELETE' });
          markAction();
          if (openedRef.current && openedRef.current.kind === 'doc' && openedRef.current.id === docId) {
            resetSignatures();
            setOpened(null);
            setViewTab('view');
            putActiveView({ docId: null, jobId: null });
          }
          await refreshAll();
          setModal(null);
          broadcast('library');
          showToast(tRef.current('workspaceDeleted'));
        } catch (problem) {
          fail(problem);
        }
      }, [fail, markAction, putActiveView, refreshAll, resetSignatures, showToast]);

      const openSettings = useCallback(async () => {
        try {
          const data = await request(BASE + 'api/settings');
          setModal({ kind: 'settings', settings: (data && data.settings) || null });
        } catch (problem) {
          fail(problem);
        }
      }, [fail]);

      const saveSettings = useCallback(async (docsRoot) => {
        await request(BASE + 'api/settings', {
          method: 'PUT',
          body: JSON.stringify({ docsRoot }),
        });
        setModal(null);
        await refreshAll();
        broadcast('settings');
        showToast(tRef.current('settingsSaved'));
      }, [refreshAll, showToast]);

      const refreshViewer = useCallback(() => {
        markAction();
        setReaderVersion((value) => value + 1);
        setPreviewTick((value) => value + 1);
        void refreshAll();
      }, [markAction, refreshAll]);

      const writeNotesForView = useCallback(() => {
        // B4: notes are document-scoped real DSH sessions. Open the standalone
        // workbench with the notes sidebar requested; the window then creates a
        // fresh root note instance. Desktop: exactly one window.open call.
        const current = openedRef.current;
        const targetDocId = current && current.kind === 'doc'
          ? current.id
          : (docsRef.current[0] ? docsRef.current[0].id : '');
        if (!targetDocId) {
          showToast(tRef.current('notesHint'));
          return;
        }
        if (!openStandaloneDoc(targetDocId, { compare: compareOnRef.current, notes: true })) {
          showToast(tRef.current('notesHint'));
        }
      }, [openStandaloneDoc, showToast]);

      const translateCurrentView = useCallback(() => {
        if (viewModel.kind === 'doc' && viewModel.doc) void startTranslation(viewModel.doc.id);
      }, [startTranslation, viewModel]);

      const cancelViewedJob = useCallback(() => {
        const jobId = viewModel.kind === 'doc' || viewModel.kind === 'job' || viewModel.kind === 'job-loading'
          ? viewModel.jobId
          : '';
        if (jobId) void cancelJob(jobId);
      }, [cancelJob, viewModel]);

      /* ---------------------------------------------------- context menu */
      const menuModel = useMemo(() => {
        if (!menu) return null;
        if (menu.kind === 'doc') {
          const doc = documents.find((item) => item.id === menu.id);
          if (!doc) return null;
          const status = docStatus(doc);
          const runningDoc = status === 'running';
          return {
            title: doc.name,
            items: [
              { key: 'open', label: t('openWindow'), icon: 'doc', onSelect: () => openDoc(doc.id) },
              {
                key: 'openWorkbench',
                label: t('openWorkbenchWindow'),
                icon: 'open',
                onSelect: () => openStandaloneDoc(doc.id),
              },
              {
                key: 'compare',
                label: t('openCompare'),
                icon: 'compare',
                // PT-04 §1: the entry stays clickable while running — the viewer
                // then shows progress only, never a half-built comparison.
                disabled: status === 'failed',
                title: status === 'running'
                  ? t('runningTitle')
                  : status === 'translated' && !docHasReader(doc) ? t('qualityBlocked') : '',
                onSelect: () => openDoc(doc.id, { compare: true }),
              },
              { key: 'sep1', separator: true },
              {
                key: 'translate',
                label: runningDoc ? t('translating') : t('translateThis'),
                icon: 'translate',
                disabled: runningDoc,
                title: runningDoc ? t('translating') : status === 'translated' ? t('alreadyTranslated') : '',
                onSelect: () => void startTranslation(doc.id),
              },
              {
                key: 'notes',
                label: t('writeNotes'),
                icon: 'notes',
                disabled: !docHasReader(doc),
                title: docHasReader(doc) ? '' : status === 'translated' ? t('qualityBlocked') : t('notesDisabledHint'),
                onSelect: () => {
                  if (!openStandaloneDoc(doc.id, { compare: compareOnRef.current, notes: true })) {
                    showToast(tRef.current('notesHint'));
                  }
                },
              },
              { key: 'sep2', separator: true },
              { key: 'rename', label: t('rename'), icon: 'edit', onSelect: () => setModal({ kind: 'renameDoc', docId: doc.id, value: doc.name }) },
              { key: 'move', label: t('move'), icon: 'move', onSelect: () => setModal({ kind: 'moveDoc', docId: doc.id }) },
              { key: 'sep3', separator: true },
              { key: 'remove', label: t('remove'), icon: 'trash', danger: true, onSelect: () => setModal({ kind: 'removeDoc', docId: doc.id }) },
            {
              key: 'deleteWorkspace',
              label: t('deleteWorkspace'),
              icon: 'trash',
              danger: true,
              disabled: !doc.workspace,
              title: doc.workspace ? t('deleteWorkspaceHint') : t('workspaceMissingHint'),
              onSelect: () => setModal({ kind: 'deleteWorkspace', docId: doc.id }),
            },
            ],
          };
        }
        const folder = folderMap.get(menu.id);
        if (!folder) return null;
        return {
          title: folder.name,
          items: [
            { key: 'newSub', label: t('newSubfolder'), icon: 'folderPlus', onSelect: () => setModal({ kind: 'newFolder', parentId: folder.id }) },
            { key: 'renameFolder', label: t('rename'), icon: 'edit', onSelect: () => setModal({ kind: 'renameFolder', folderId: folder.id, value: folder.name }) },
            { key: 'sep', separator: true },
            { key: 'delete', label: t('deleteFolder'), icon: 'trash', danger: true, onSelect: () => setModal({ kind: 'deleteFolder', folderId: folder.id }) },
          ],
        };
      }, [menu, documents, folderMap, openDoc, openStandaloneDoc, showToast, startTranslation, t]);

      const closeModal = useCallback(() => setModal(null), []);
      const closeMenu = useCallback(() => setMenu(null), []);

      /* ---------------------------------------------------------- render */
      const countsModel = counts || {};
      const docCount = Number.isFinite(Number(countsModel.documents)) ? Number(countsModel.documents) : documents.length;
      const translatedCount = Number.isFinite(Number(countsModel.translated)) ? Number(countsModel.translated) : 0;
      const runningCount = Number.isFinite(Number(countsModel.running)) ? Number(countsModel.running) : 0;
      const treeForCounts = useMemo(() => buildLibraryTree(folders, documents), [folders, documents]);

      let modalNode = null;
      if (modal) {
        if (modal.kind === 'newFolder') {
          modalNode = h(NewFolderModal, {
            t,
            folders,
            parentId: modal.parentId || null,
            onClose: closeModal,
            onSubmit: createFolder,
          });
        } else if (modal.kind === 'renameDoc') {
          const doc = documents.find((item) => item.id === modal.docId);
          if (doc) {
            modalNode = h(RenameModal, {
              t,
              title: t('renameDocTitle'),
              value: doc.name,
              onClose: closeModal,
              onSubmit: (name) => renameDoc(doc.id, name),
            });
          }
        } else if (modal.kind === 'renameFolder') {
          const folder = folderMap.get(modal.folderId);
          if (folder) {
            modalNode = h(RenameModal, {
              t,
              title: t('renameFolderTitle'),
              value: folder.name,
              onClose: closeModal,
              onSubmit: (name) => renameFolder(folder.id, name),
            });
          }
        } else if (modal.kind === 'moveDoc') {
          const doc = documents.find((item) => item.id === modal.docId);
          if (doc) {
            modalNode = h(MoveDocModal, {
              t,
              folders,
              currentFolderId: doc.folderId || '',
              docName: doc.name,
              onClose: closeModal,
              onSubmit: ({ folderId }) => moveDoc(doc.id, folderId),
            });
          }
        } else if (modal.kind === 'removeDoc') {
          const doc = documents.find((item) => item.id === modal.docId);
          if (doc) {
            modalNode = h(ConfirmModal, {
              t,
              title: t('removeTitle'),
              body: t('removeBody'),
              note: doc.name + (doc.path ? ' · ' + doc.path : ''),
              confirmLabel: t('removeAction'),
              danger: true,
              onClose: closeModal,
              onConfirm: () => removeDoc(doc.id),
            });
          }
        } else if (modal.kind === 'deleteWorkspace') {
          const doc = documents.find((item) => item.id === modal.docId);
          if (doc) {
            modalNode = h(ConfirmModal, {
              t,
              title: t('deleteWorkspaceTitle'),
              body: t('deleteWorkspaceBody'),
              note: doc.name + (doc.workspace ? ' · ' + doc.workspace : ''),
              confirmLabel: t('deleteWorkspaceAction'),
              danger: true,
              onClose: closeModal,
              onConfirm: () => deleteDocWorkspace(doc.id),
            });
          }
        } else if (modal.kind === 'deleteJob') {
          modalNode = h(ConfirmModal, {
            t,
            title: t('deleteJobTitle'),
            body: t('deleteJobBody'),
            note: (modal.jobName || modal.jobId) + ' · ' + modal.jobId
              + (modal.status ? ' · ' + jobStatusLabel(t, modal.status) : ''),
            confirmLabel: t('deleteJobAction'),
            danger: true,
            onClose: closeModal,
            onConfirm: () => deleteJob(modal.jobId),
          });
        } else if (modal.kind === 'settings') {
          modalNode = h(SettingsModal, {
            t,
            settings: modal.settings,
            onClose: closeModal,
            onSubmit: saveSettings,
          });
        } else if (modal.kind === 'deleteFolder') {
          const folder = folderMap.get(modal.folderId);
          if (folder) {
            const count = treeForCounts.docCounts.get(folder.id) || 0;
            modalNode = h(ConfirmModal, {
              t,
              title: t('deleteFolderTitle'),
              body: t('deleteFolderBody'),
              note: (folderPathLabel(folder.id, treeForCounts.folderMap) || folder.name) + ' · ' + count + ' ' + t('docsPill'),
              confirmLabel: t('deleteAction'),
              danger: true,
              onClose: closeModal,
              onConfirm: () => deleteFolder(folder.id),
            });
          }
        } else if (modal.kind === 'import') {
          modalNode = h(ImportModal, {
            t,
            folders,
            folderId: uploadFolderId || null,
            onClose: closeModal,
            onImport: importPdf,
          });
        }
      }

      const modelsDirty = modelsIsDirty(modelsDraft, modelsBaseline);
      const sidebarTabLabel = (tabId) => {
        if (tabId === 'library') return t('library');
        if (tabId === 'translate') return t('options');
        if (tabId === 'jobs') return t('queue');
        if (tabId === 'models') return t('models');
        if (tabId === 'env') return t('env');
        return t('skillsDockTitle');
      };
      const sidebarTabIcon = (tabId) => (tabId === 'library' ? 'folder' : tabId === 'translate' ? 'translate' : tabId === 'jobs' ? 'queue' : tabId === 'models' ? 'models' : tabId === 'env' ? 'plug' : 'notes');
      const sidebarContent = sidebarTab === 'library'
        ? h(LibraryRail, {
          t,
          folders,
          documents,
          openedDocId: openedDoc ? openedDoc.id : '',
          uploadFolderId,
          expanded: expandedFolders,
          onToggleFolder: toggleFolder,
          onSelectFolder: selectFolder,
          onOpenDoc: (docId) => {
            openDoc(docId);
            if (compact) setSidebarOpen(false);
          },
          onMenu: (nextMenu) => setMenu(nextMenu),
          onUpload: (files) => { void uploadFiles(files, uploadFolderId); },
          uploading,
          onNewFolder: () => setModal({ kind: 'newFolder', parentId: uploadFolderId || null }),
          onImport: () => setModal({ kind: 'import' }),
          onRefresh: () => { markAction(); void refreshAll(); },
          loading: libraryLoading,
          error: libraryError,
          dropOver,
          onDragOver: setDropOver,
          onDragLeave: setDropOver,
          onDrop: (files) => { void uploadFiles(files, uploadFolderId); },
        })
        : sidebarTab === 'translate'
          ? h('div', { className: 'pt-sidebar-panel' },
            h(TranslationOptionsCard, {
              t,
              doc: openedDoc,
              targetLang,
              setTargetLang: updateTranslateLang,
              maxTerms,
              setMaxTerms: updateMaxTerms,
              onStart: () => { void startTranslation(openedDoc ? openedDoc.id : ''); },
              busy,
              running: openedDoc ? docStatus(openedDoc) === 'running' : false,
              blocked: Boolean(qualityGateOf(outputJob) && qualityGateOf(outputJob).status === 'blocked'),
              onCancelJob: (jobId) => { void cancelJob(jobId); },
            }))
          : sidebarTab === 'jobs'
            ? h('div', { className: 'pt-sidebar-panel' },
              h(JobsCard, {
                t,
                jobs: allJobs,
                currentJob,
                onOpenJob: (job) => {
                  openJob(job);
                  if (compact) setSidebarOpen(false);
                },
                onCancelJob: (jobId) => { void cancelJob(jobId); },
                onDeleteJob: (job) => setModal({
                  kind: 'deleteJob',
                  jobId: job.id,
                  jobName: job.sourceName || '',
                  status: job.status || '',
                }),
                onRefresh: () => { markAction(); void refreshAll(); },
              }))
            : sidebarTab === 'models'
              ? h('div', { className: 'pt-sidebar-panel' },
                h(ModelPanel, {
                  t,
                  lang,
                  data: modelsData,
                  draft: modelsDraft,
                  dirty: modelsDirty,
                  busy: modelsBusy,
                  errors: modelsErrors,
                  error: modelsError,
                  notice: modelsNotice,
                  apiKey: modelsApiKey,
                  stageOpen: modelsStageOpen,
                  onToggleStage: () => setModelsStageOpen((value) => !value),
                  onField: changeModelsField,
                  onProviderChange: changeModelsProvider,
                  onModelChange: changeModelsModel,
                  onStageChange: changeModelsStage,
                  onPreset: applyModelsPreset,
                  onApiKeyProvider: (providerId) => changeModelsApiKey({ provider: providerId, value: '' }),
                  onApiKeyValue: (value) => changeModelsApiKey({ value }),
                  onSave: () => { void saveModels(); },
                  onReset: () => { void resetModels(); },
                  onRefresh: () => { void loadModels(true); },
                  onSaveKey: () => { void saveModelsApiKey(); },
                  onClearKey: () => { void clearModelsApiKey(); },
                }))
            : sidebarTab === 'env'
              ? h('div', { className: 'pt-sidebar-panel' },
                h(EnvPanel, {
                  t,
                  lang,
                  env: envReport,
                  install: envInstall,
                  busy: envBusy,
                  draft: envDraft,
                  workspace: health && health.workspace ? String(health.workspace) : '',
                  onDraft: (patch) => setEnvDraft((previous) => ({ ...previous, ...patch })),
                  onRecheck: () => { void loadEnv(true); },
                  onInstallAll: (ids) => { void startEnvInstall(ids); },
                  onCancel: () => { void cancelEnvInstall(); },
                  onSaveSettings: () => { void saveEnvSettings(); },
                }))
              : h('div', { className: 'pt-sidebar-panel' },
                h(SkillDockPanel, {
                  t,
                  syncTick: skillsSyncTick,
                  showToast,
                  onMutated: () => broadcast('skills'),
                }));

      return h('div', { className: 'pt-page' + (focusMode ? ' focus' : '') + (compact ? ' compact' : '') },
        h('style', null, CSS),
        h('div', { className: 'pt-app' },
          h('header', { className: 'pt-topbar' },
            h('div', { className: 'pt-brand' },
              h('div', { className: 'pt-brand-icon' }, h(Icon, { size: 20 })),
              h('div', { style: { minWidth: 0 } },
                h('h1', null, t('appTitle')),
                h('div', { className: 'pt-brand-sub' }, t('appSubtitle')),
              ),
            ),
            h('div', { className: 'pt-top-right' },
              h('span', { className: 'pt-pill' }, h('span', { className: 'num' }, String(docCount)), t('docsPill')),
              h('span', { className: 'pt-pill' }, h('span', { className: 'num' }, String(translatedCount)), t('translatedPill')),
              h('span', { className: 'pt-pill' }, h('span', { className: 'num' }, String(runningCount)), t('runningPill')),
              h('button', { type: 'button', className: 'pt-btn small', onClick: switchLang, title: 'Language / 语言' }, t('langToggle')),
              (() => {
                const item = envReport && Array.isArray(envReport.items)
                  ? envReport.items.find((entry) => entry.id === 'pymupdf')
                  : null;
                if (item && item.status === 'ok') return h('span', { className: 'pt-pill', title: item.path || '' }, 'PyMuPDF');
                if (!envReport && health && health.pythonPath) return h('span', { className: 'pt-pill', title: health.pythonPath }, 'PyMuPDF');
                return null;
              })(),
              envReport && envReport.ok === false
                ? h('button', {
                  type: 'button',
                  className: 'pt-env-banner',
                  title: (envReport.blocking || []).join(', ') || t('envNotReadyToast'),
                  onClick: openEnvPanel,
                },
                  h(UiIcon, { name: 'warn', size: 12 }),
                  t('envOpenPanel') + ((envReport.blocking || []).length ? ' (' + envReport.blocking.length + ')' : ''),
                )
                : null,
              health && health.provider
                ? h('span', { className: 'pt-pill', title: t('engine') }, health.provider + (health.model ? '/' + health.model : ''))
                : null,
              h(StatusPill, { health, t }),
              h('button', {
                type: 'button',
                className: 'pt-btn small' + (sidebarOpen ? ' active' : ''),
                onClick: toggleSidebar,
                title: t('sidebar'),
                'aria-pressed': String(Boolean(sidebarOpen)),
              }, h(UiIcon, { name: 'sidePanel', size: 13 }), t('sidebar')),
              h('button', {
                type: 'button',
                className: 'pt-btn small',
                onClick: openWorkbenchWindow,
                title: t('openWorkbench'),
              }, h(UiIcon, { name: 'open', size: 13 }), t('openWorkbench')),
              h('button', {
                type: 'button',
                className: 'pt-btn small',
                onClick: () => void openSettings(),
                title: t('settings'),
              }, h(UiIcon, { name: 'edit', size: 13 }), t('settings')),
              h('button', {
                type: 'button',
                className: 'pt-btn small' + (focusMode ? ' active' : ''),
                onClick: toggleFocus,
                title: focusMode ? t('exitFocus') : t('focus'),
                'aria-pressed': String(Boolean(focusMode)),
              }, h(UiIcon, { name: 'focus', size: 13 }), focusMode ? t('exitFocus') : t('focus')),
            ),
          ),
          error ? h('div', { className: 'pt-error-bar' },
            h('div', { className: 'pt-error-box' }, t('errorTitle') + '：' + error),
            h('button', {
              type: 'button',
              className: 'pt-error-close',
              onClick: () => setError(''),
              'aria-label': t('dismiss'),
              title: t('dismiss'),
            }, '×'),
          ) : null,
          h('div', { className: 'pt-body' },
            h('main', { className: 'pt-main-view' },
              h(PaperWindow, {
                t,
                view: effectiveView,
                viewTab,
                onViewTab: setViewTab,
                readerSrc,
                sourceUrl,
                compareOn,
                onToggleCompare: toggleCompare,
                onRefresh: refreshViewer,
                onWriteNotes: writeNotesForView,
                onTranslate: translateCurrentView,
                translating: busy,
                onCancelView: cancelViewedJob,
                outputJobId,
                outputJob,
                previewReady,
                previewTick,
                onRefreshPreview: () => setPreviewTick((value) => value + 1),
                focusMode,
                onToggleFocus: toggleFocus,
                onDropUpload: (files) => { void uploadFiles(files, uploadFolderId || null); },
                uploading,
                onOpenReader: openReaderAnyway,
              }),
            ),
            compact && sidebarOpen
              ? h('div', { className: 'pt-sidebar-backdrop', 'aria-hidden': 'true', onClick: closeSidebar })
              : null,
            sidebarOpen && !compact
              ? h('div', {
                className: 'pt-sidebar-resizer' + (resizingSidebar ? ' resizing' : ''),
                role: 'separator',
                'aria-orientation': 'vertical',
                'aria-label': t('sidebarResize'),
                'aria-valuenow': clampSidebarWidth(sidebarWidth),
                'aria-valuemin': SIDEBAR_WIDTH_MIN,
                'aria-valuemax': SIDEBAR_WIDTH_MAX,
                title: t('sidebarResize'),
                tabIndex: 0,
                onPointerDown: beginSidebarResize,
                onPointerMove: moveSidebarResize,
                onPointerUp: endSidebarResize,
                onPointerCancel: endSidebarResize,
                onDoubleClick: resetSidebarWidth,
                onKeyDown: (event) => {
                  // Panel sits on the right: ArrowLeft widens it; Shift = 3×;
                  // Home restores the default width.
                  const step = event.shiftKey ? 48 : 16;
                  if (event.key === 'ArrowLeft') { event.preventDefault(); nudgeSidebarWidth(step); }
                  else if (event.key === 'ArrowRight') { event.preventDefault(); nudgeSidebarWidth(-step); }
                  else if (event.key === 'Home') { event.preventDefault(); resetSidebarWidth(); }
                },
              }, h('span', { className: 'pt-sidebar-grip', 'aria-hidden': 'true' }))
              : null,
            h('aside', {
              className: 'pt-sidebar' + (sidebarOpen ? ' open' : '') + (resizingSidebar ? ' resizing' : '') + (compact ? ' overlay' : ''),
              style: { '--pt-sidebar-w': clampSidebarWidth(sidebarWidth) + 'px' },
              'aria-label': t('sidebar'),
              'aria-hidden': String(!sidebarOpen),
              inert: sidebarOpen ? undefined : '',
            },
              h('div', { className: 'pt-sidebar-inner' },
                h('div', { className: 'pt-sidebar-head' },
                  h('div', { className: 'pt-sidebar-tabs', role: 'tablist', 'aria-label': t('sidebar') },
                    SIDEBAR_TABS.map((tabId) => h('button', {
                      key: tabId,
                      type: 'button',
                      role: 'tab',
                      'aria-selected': String(sidebarTab === tabId),
                      className: 'pt-sidebar-tab' + (sidebarTab === tabId ? ' active' : ''),
                      onClick: () => setSidebarTab(tabId),
                    },
                      h(UiIcon, { name: sidebarTabIcon(tabId), size: 13 }),
                      h('span', null, sidebarTabLabel(tabId)),
                    )),
                  ),
                  h('button', {
                    type: 'button',
                    className: 'pt-btn ghost small',
                    onClick: closeSidebar,
                    title: t('sidebarCollapse'),
                    'aria-label': t('sidebarCollapse'),
                  }, '×'),
                ),
                h('div', { className: 'pt-sidebar-body' }, sidebarContent),
              ),
            ),
          ),
        ),
        menu && menuModel
          ? h(ContextMenu, { menu, items: menuModel.items, title: menuModel.title, onClose: closeMenu })
          : null,
        modalNode,
        h(Toast, { toast }),
      );
    }

    const plugin = {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = makeTranslate(ctx.locale);
        const label = () => t('panelLabel');
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'paper-translator',
          order: 20,
          label,
        }, function PaperTranslatorIcon(owner) {
          return h(Icon, { size: owner?.size || 20 });
        }));
        const PageWithLocale = (owner) => h(Page, { ...(owner || {}), locale: ctx.locale });
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'paper-translator',
        }, PageWithLocale));
      },
    };

    /*
     * Offline test surface (tools/test_models_ui.mjs). Kept non-enumerable so
     * the DSH module loader only ever sees the documented `inject`/`apply`
     * plugin shape, while the test can still exercise the PT-16 model panel
     * logic (draft mapping, provider resets, save payload, error rendering)
     * under plain `node` with a React shim and no browser/Host.
     */
    Object.defineProperty(plugin, '__test__', {
      enumerable: false,
      configurable: false,
      writable: false,
      value: {
        DICT,
        SIDEBAR_TABS,
        MODELS_DEFAULTS,
        MODELS_STAGES,
        MODELS_CONTEXT_KEYS,
        MODELS_EFFORTS,
        MODELS_PRESET_FALLBACK,
        MODELS_API,
        modelsDraftFromSettings,
        modelsDraftFromResponse,
        modelsDraftToPayload,
        modelsDraftSignature,
        modelsIsDirty,
        modelsSetPath,
        modelsWithProvider,
        modelsWithModel,
        modelsWithStage,
        modelsEffortText,
        modelsValueUnlimited,
        modelsPresetsOf,
        modelsApplyPreset,
        modelsCatalogProviders,
        modelsModelsFor,
        modelsEffortsFor,
        modelsApiKeyEntry,
        modelsApiKeyBadge,
        modelsDefaultApiKeyProvider,
        modelsErrorsOf,
        modelsUnavailable,
        modelsLimitsOf,
        modelsViewModel,
        modelsMergeResponse,
        modelsLocalized,
        ModelPanel,
        Page,
      },
    });
    return plugin;
  },
});
