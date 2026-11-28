/*!
 * PTSkillPicker — PT-08 §C2 self-contained multi-select workflow-skill picker.
 *
 * No build step, no dependency on workbench.css/workbench.js. Load this file and
 * `skill-picker.css`, then call `window.PTSkillPicker.create(...)`:
 *
 *   var picker = window.PTSkillPicker.create({
 *     container: hostElement,      // the picker appends its own root element
 *     lang: 'zh-CN' | 'en',
 *     label: '技能',                // optional main label
 *     items: [{ id, title }],      // workflow skills (scope === 'workflow')
 *     selected: ['id'] | [] | null,// null/undefined = auto (all enabled)
 *     allowAll: true,              // offer the “全部（自动）” choice
 *     onCreate: function () {},    // optional “＋ 新建技能…” entry
 *     onChange: function (selectedOrNull) {}
 *   });
 *   picker.setItems(items);
 *   picker.setSelected(idsOrNull); // null = auto
 *   picker.getSelected();          // null | array copy
 *   picker.setDisabled(bool);
 *   picker.destroy();
 *   picker.element;                // module root element
 *
 * Semantics (frozen by the contract):
 *   - `null` means AUTO: inject every enabled workflow skill (host default).
 *   - an array (including `[]`) is an explicit subset: `[]` = inject no
 *     workflow skill (base skills are unaffected).
 *   - selection changes call `onChange` immediately; closing the panel with
 *     Escape or an outside click keeps the already-applied selection.
 *   - every piece of user/model-provided text is assigned with textContent;
 *     this file never uses innerHTML.
 */
(function (global) {
  'use strict';

  var I18N = {
    'zh-CN': {
      panelLabel: '选择要注入的 workflow 技能',
      toggleLabel: '技能注入选择',
      searchPlaceholder: '搜索技能…',
      searchLabel: '搜索技能',
      selectAll: '全选',
      clear: '清空',
      auto: '全部（自动）',
      create: '＋ 新建技能…',
      empty: '没有匹配的技能。',
      noItems: '没有可选的 workflow 技能。',
      summaryAuto: '全部（自动）',
      summaryNone: '不注入 workflow',
      summaryCount: '已选 {n} 个：{names}',
      autoHint: '自动：注入全部已启用的 workflow 技能',
      disabledHint: '选择器已禁用',
    },
    en: {
      panelLabel: 'Choose workflow skills to inject',
      toggleLabel: 'Skill injection selection',
      searchPlaceholder: 'Search skills…',
      searchLabel: 'Search skills',
      selectAll: 'Select all',
      clear: 'Clear',
      auto: 'All (auto)',
      create: '＋ New skill…',
      empty: 'No matching skills.',
      noItems: 'No workflow skills available.',
      summaryAuto: 'All (auto)',
      summaryNone: 'No workflow injection',
      summaryCount: '{n} selected: {names}',
      autoHint: 'Auto injects every enabled workflow skill',
      disabledHint: 'Picker disabled',
    },
  };

  var UID = 0;

  function resolveLang(value) {
    var raw = String(
      value
      || (global.document && global.document.documentElement && global.document.documentElement.lang)
      || '',
    ).toLowerCase();
    return raw.indexOf('zh') === 0 ? 'zh-CN' : 'en';
  }

  function applyTemplate(template, values) {
    return String(template == null ? '' : template).replace(/\{(\w+)\}/g, function (match, key) {
      return values && Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match;
    });
  }

  function makeElement(tagName, className, textValue) {
    var element = document.createElement(tagName);
    if (className) element.className = className;
    if (textValue !== undefined && textValue !== null) element.textContent = String(textValue);
    return element;
  }

  function truncate(textValue, max) {
    var value = String(textValue == null ? '' : textValue);
    if (value.length <= max) return value;
    return value.slice(0, Math.max(1, max - 1)) + '…';
  }

  /* Drop base/disabled entries when the caller passes full skill summaries.
   * The contract says `items` are workflow skills already; this only makes the
   * module tolerant of a caller that hands over the raw `GET /api/skills` list. */
  function normalizeItems(rawItems) {
    var result = [];
    var seen = Object.create(null);
    if (!Array.isArray(rawItems)) return result;
    for (var index = 0; index < rawItems.length; index += 1) {
      var entry = rawItems[index];
      if (!entry || typeof entry !== 'object') continue;
      if (entry.scope === 'base' || entry.enabled === false) continue;
      var id = entry.id === null || entry.id === undefined ? '' : String(entry.id).trim();
      if (!id || seen[id]) continue;
      seen[id] = true;
      var title = entry.title === null || entry.title === undefined ? '' : String(entry.title).trim();
      result.push({ id: id, title: title || id });
    }
    return result;
  }

  function normalizeSelection(value, allowAll, items) {
    var auto = allowAll
      ? null
      : items.map(function (item) { return item.id; });
    if (value === null || value === undefined) return auto;
    if (!Array.isArray(value)) return auto;
    var result = [];
    var seen = Object.create(null);
    for (var index = 0; index < value.length; index += 1) {
      var entry = value[index];
      if (entry === null || entry === undefined) continue;
      var id = String(entry).trim();
      if (!id || seen[id]) continue;
      seen[id] = true;
      result.push(id);
    }
    return result;
  }

  /* Keep the order deterministic: item order first, unknown ids last. */
  function orderSelection(ids, items) {
    var order = Object.create(null);
    for (var index = 0; index < items.length; index += 1) order[items[index].id] = index;
    return ids.slice().sort(function (left, right) {
      var leftIndex = order[left];
      var rightIndex = order[right];
      var leftKnown = leftIndex !== undefined;
      var rightKnown = rightIndex !== undefined;
      if (leftKnown && rightKnown) return leftIndex - rightIndex;
      if (leftKnown) return -1;
      if (rightKnown) return 1;
      return 0;
    });
  }

  function create(options) {
    var opts = options || {};
    var container = opts.container && typeof opts.container.appendChild === 'function'
      ? opts.container
      : null;
    var lang = resolveLang(opts.lang);
    var messages = I18N[lang] || I18N.en;
    var label = opts.label === null || opts.label === undefined ? '' : String(opts.label);
    var allowAll = opts.allowAll !== false;
    var onCreate = typeof opts.onCreate === 'function' ? opts.onCreate : null;
    var onChange = typeof opts.onChange === 'function' ? opts.onChange : null;

    var items = normalizeItems(opts.items);
    var selected = orderedSelection(opts.selected);
    var disabled = false;
    var open = false;
    var query = '';
    var destroyed = false;
    UID += 1;
    var panelId = 'ptsp-panel-' + UID;

    function orderedSelection(value) {
      var normalized = normalizeSelection(value, allowAll, items);
      return normalized === null ? null : orderSelection(normalized, items);
    }

    /* ---- DOM ---------------------------------------------------------- */
    var root = makeElement('div', 'ptsp');
    root.setAttribute('data-lang', lang);

    if (label) {
      root.appendChild(makeElement('div', 'ptsp-label', label));
    }

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'ptsp-button';
    button.setAttribute('aria-haspopup', 'true');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', panelId);
    var summaryEl = makeElement('span', 'ptsp-summary');
    var caretEl = makeElement('span', 'ptsp-caret', '▾');
    caretEl.setAttribute('aria-hidden', 'true');
    button.appendChild(summaryEl);
    button.appendChild(caretEl);

    var panel = makeElement('div', 'ptsp-panel');
    panel.id = panelId;
    panel.hidden = true;
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', label || messages.panelLabel);

    var search = document.createElement('input');
    search.type = 'search';
    search.className = 'ptsp-search';
    search.placeholder = messages.searchPlaceholder;
    search.setAttribute('aria-label', messages.searchLabel);
    search.setAttribute('autocomplete', 'off');
    search.setAttribute('spellcheck', 'false');

    var actionBar = makeElement('div', 'ptsp-actions');
    actionBar.setAttribute('role', 'group');
    actionBar.setAttribute('aria-label', messages.panelLabel);

    function actionButton(action, textValue) {
      var element = document.createElement('button');
      element.type = 'button';
      element.className = 'ptsp-action';
      element.setAttribute('data-action', action);
      element.textContent = textValue;
      return element;
    }

    var allButton = actionButton('all', messages.selectAll);
    var noneButton = actionButton('none', messages.clear);
    var autoButton = allowAll ? actionButton('auto', messages.auto) : null;
    actionBar.appendChild(allButton);
    actionBar.appendChild(noneButton);
    if (autoButton) actionBar.appendChild(autoButton);

    var list = makeElement('div', 'ptsp-list');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', messages.panelLabel);

    var emptyEl = makeElement('div', 'ptsp-empty');
    emptyEl.hidden = true;

    var footer = makeElement('div', 'ptsp-footer');
    var createButton = null;
    if (onCreate) {
      createButton = document.createElement('button');
      createButton.type = 'button';
      createButton.className = 'ptsp-create';
      createButton.textContent = messages.create;
      footer.appendChild(createButton);
    }
    if (allowAll) {
      footer.appendChild(makeElement('span', 'ptsp-hint', messages.autoHint));
    }

    panel.appendChild(search);
    panel.appendChild(actionBar);
    panel.appendChild(list);
    panel.appendChild(emptyEl);
    if (footer.childNodes.length) panel.appendChild(footer);
    root.appendChild(button);
    root.appendChild(panel);
    if (container) container.appendChild(root);

    /* ---- state -> DOM -------------------------------------------------- */
    function selectableIds() {
      return items.map(function (item) { return item.id; });
    }

    function findItem(id) {
      for (var index = 0; index < items.length; index += 1) {
        if (items[index].id === id) return items[index];
      }
      return null;
    }

    function isChecked(id) {
      if (selected === null) return true;
      return selected.indexOf(id) >= 0;
    }

    function filteredItems() {
      if (!query) return items;
      var needle = query.toLowerCase();
      return items.filter(function (item) {
        return item.title.toLowerCase().indexOf(needle) >= 0
          || item.id.toLowerCase().indexOf(needle) >= 0;
      });
    }

    function findBox(id) {
      var boxes = list.querySelectorAll('input.ptsp-box');
      for (var index = 0; index < boxes.length; index += 1) {
        if (boxes[index].getAttribute('data-skill-id') === id) return boxes[index];
      }
      return null;
    }

    function buildRow(item) {
      var row = makeElement('label', 'ptsp-row');
      row.setAttribute('data-skill-id', item.id);
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'ptsp-box';
      box.checked = isChecked(item.id);
      box.disabled = disabled;
      box.setAttribute('data-skill-id', item.id);
      box.setAttribute('aria-label', item.title);
      box.addEventListener('change', function () { toggle(item.id); });
      var main = makeElement('span', 'ptsp-row-main');
      main.appendChild(makeElement('span', 'ptsp-row-title', item.title));
      main.appendChild(makeElement('span', 'ptsp-row-id', item.id));
      row.appendChild(box);
      row.appendChild(main);
      return row;
    }

    function renderList() {
      var active = global.document ? global.document.activeElement : null;
      var activeId = active && list.contains(active) && active.getAttribute
        ? active.getAttribute('data-skill-id')
        : null;
      while (list.firstChild) list.removeChild(list.firstChild);
      var visible = filteredItems();
      for (var index = 0; index < visible.length; index += 1) {
        list.appendChild(buildRow(visible[index]));
      }
      if (!items.length) {
        emptyEl.textContent = messages.noItems;
        emptyEl.hidden = false;
      } else if (!visible.length) {
        emptyEl.textContent = messages.empty;
        emptyEl.hidden = false;
      } else {
        emptyEl.hidden = true;
      }
      if (activeId) {
        var box = findBox(activeId);
        if (box) box.focus();
      }
    }

    function summaryText() {
      if (selected === null) return messages.summaryAuto;
      if (!selected.length) return messages.summaryNone;
      var titles = selected.map(function (id) {
        var found = findItem(id);
        return found ? found.title : id;
      });
      return applyTemplate(messages.summaryCount, {
        n: String(selected.length),
        names: truncate(titles.join(', '), 72),
      });
    }

    function refreshControls() {
      var textValue = summaryText();
      summaryEl.textContent = textValue;
      summaryEl.title = textValue;
      button.title = (label ? label + ' — ' : '') + textValue;
      button.setAttribute('aria-label', (label || messages.toggleLabel) + ': ' + textValue);
      button.disabled = disabled;
      root.classList.toggle('ptsp-disabled', disabled);

      var state = selected === null ? 'auto' : (selected.length ? 'subset' : 'none');
      allButton.disabled = disabled || !items.length;
      noneButton.disabled = disabled || !items.length;
      allButton.setAttribute('aria-pressed', String(state === 'subset' && selected.length === items.length && items.length > 0));
      noneButton.setAttribute('aria-pressed', String(state === 'none'));
      if (autoButton) {
        autoButton.disabled = disabled;
        autoButton.setAttribute('aria-pressed', String(state === 'auto'));
      }
      search.disabled = disabled;
      if (createButton) createButton.disabled = disabled;
    }

    function setSelection(nextValue, notify) {
      selected = orderedSelection(nextValue);
      renderList();
      refreshControls();
      if (notify && onChange) {
        onChange(selected === null ? null : selected.slice());
      }
    }

    function toggle(id) {
      if (disabled) return;
      var ids = selectableIds();
      if (ids.indexOf(id) < 0) return;
      var next = selected === null ? ids.slice() : selected.slice();
      var at = next.indexOf(id);
      if (at >= 0) next.splice(at, 1);
      else next.push(id);
      setSelection(next, true);
    }

    function runAction(action) {
      if (disabled) return;
      if (action === 'all') setSelection(selectableIds(), true);
      else if (action === 'none') setSelection([], true);
      else if (action === 'auto') setSelection(null, true);
    }

    /* ---- open/close + keyboard ---------------------------------------- */
    function positionPanel() {
      root.classList.remove('ptsp-panel-up');
      var rect = button.getBoundingClientRect();
      var height = panel.offsetHeight || 0;
      var viewport = global.innerHeight || 0;
      var below = viewport - rect.bottom - 10;
      var above = rect.top - 10;
      if (height && below < height && above > below) root.classList.add('ptsp-panel-up');
    }

    function openPanel() {
      if (destroyed || disabled || open) return;
      open = true;
      panel.hidden = false;
      root.classList.add('ptsp-open');
      button.setAttribute('aria-expanded', 'true');
      positionPanel();
      try { search.focus(); } catch (error) { /* focus is best effort */ }
    }

    function closePanel(returnFocus) {
      if (!open) return;
      open = false;
      panel.hidden = true;
      root.classList.remove('ptsp-open');
      root.classList.remove('ptsp-panel-up');
      button.setAttribute('aria-expanded', 'false');
      if (returnFocus) {
        try { button.focus(); } catch (error) { /* focus is best effort */ }
      }
    }

    function onDocumentPointerDown(event) {
      if (!open) return;
      var target = event.target;
      if (target && root.contains(target)) return;
      closePanel(false);
    }

    function onResize() {
      if (open) positionPanel();
    }

    button.addEventListener('click', function () {
      if (disabled) return;
      if (open) closePanel(false);
      else openPanel();
    });
    search.addEventListener('input', function () {
      query = String(search.value || '');
      renderList();
    });
    actionBar.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || !target.getAttribute) return;
      runAction(target.getAttribute('data-action'));
    });
    if (createButton) {
      createButton.addEventListener('click', function () {
        if (disabled) return;
        closePanel(false);
        if (onCreate) onCreate();
      });
    }
    root.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' && event.key !== 'Esc') return;
      if (!open) return;
      event.preventDefault();
      event.stopPropagation();
      closePanel(true);
    });
    if (global.document && global.document.addEventListener) {
      global.document.addEventListener('pointerdown', onDocumentPointerDown, true);
    }
    if (global.addEventListener) {
      global.addEventListener('resize', onResize);
    }

    renderList();
    refreshControls();

    /* ---- public API (frozen by §C2) ------------------------------------ */
    return {
      setItems: function (nextItems) {
        if (destroyed) return;
        items = normalizeItems(nextItems);
        if (selected === null) {
          if (!allowAll) selected = selectableIds();
        } else {
          var known = Object.create(null);
          for (var index = 0; index < items.length; index += 1) known[items[index].id] = true;
          selected = orderSelection(selected.filter(function (id) {
            return known[id];
          }), items);
        }
        renderList();
        refreshControls();
      },
      setSelected: function (value) {
        if (destroyed) return;
        setSelection(value, false);
      },
      getSelected: function () {
        return selected === null ? null : selected.slice();
      },
      setDisabled: function (value) {
        if (destroyed) return;
        disabled = Boolean(value);
        if (disabled) closePanel(false);
        renderList();
        refreshControls();
      },
      destroy: function () {
        if (destroyed) return;
        destroyed = true;
        if (global.document && global.document.removeEventListener) {
          global.document.removeEventListener('pointerdown', onDocumentPointerDown, true);
        }
        if (global.removeEventListener) {
          global.removeEventListener('resize', onResize);
        }
        closePanel(false);
        if (root.parentNode) root.parentNode.removeChild(root);
      },
      element: root,
    };
  }

  global.PTSkillPicker = { create: create };
}(typeof window !== 'undefined' ? window : this));
