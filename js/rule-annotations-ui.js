// Inline editor for explicit, user-authored rule notes and groups.
(function (root) {
  'use strict';
  function create({ readConfig, save, t, canEdit = () => true, onDraftChange = () => {} }) {
    const annotations = root.ProxySwitchRuleAnnotations;
    let active = null; let disposed = false;
    let cachedRaw; let cachedEntries = new Map(); let cachedValid = true;
    function annotation(type, rule) {
      const raw = readConfig().ruleAnnotations;
      if (raw !== cachedRaw) {
        try {
          cachedEntries = new Map(annotations.validate(raw).entries.map(entry => [entry.type + ':' + entry.rule, entry]));
          cachedValid = true;
        } catch (_) { cachedEntries = new Map(); cachedValid = false; }
        cachedRaw = raw;
      }
      return cachedEntries.get(annotations.key(type, rule)) || { note: '', group: '' };
    }
    const text = key => t(key) || key;
    function node(tag, className, value) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (value !== undefined) element.textContent = value;
      return element;
    }
    function close(panel) {
      if (active !== panel || panel.busy) return;
      active = null; panel.details.open = false;
      panel.body.replaceChildren(); onDraftChange(false, { type: panel.type, rule: panel.rule });
      // The host may repaint the list after a save or cancellation.
      const mounted = Array.from(document.querySelectorAll('.ann-panel')).find(element =>
        element.dataset.annType === panel.type && element.dataset.annRule === panel.rule);
      const summary = mounted && mounted.querySelector('summary');
      if (summary) summary.focus();
    }
    function appendToRow(row, { type, rule }) {
      if (disposed) return;
      const details = node('details', 'ann-panel');
      row.classList.add('ann-row'); details.dataset.annType = type; details.dataset.annRule = rule;
      const summary = node('summary', 'ann-summary');
      const label = node('span', 'ann-summary-label', text('annDetails'));
      const badge = node('span', 'ann-group');
      const preview = node('span', 'ann-preview');
      const body = node('div', 'ann-body');
      summary.append(label, badge, preview); details.append(summary, body); row.appendChild(details);
      const panel = { details, body, type, rule, busy: false };
      function paint() {
        const value = annotation(type, rule);
        details.classList.toggle('ann-empty', !value.note && !value.group);
        badge.textContent = value.group; badge.hidden = !value.group;
        preview.textContent = value.note; preview.hidden = !value.note;
        summary.title = !cachedValid ? text('annInvalidStored') : value.note || text('annDetails');
      }
      paint();
      summary.addEventListener('click', event => { if (panel.busy) event.preventDefault(); });
      body.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !panel.busy) { event.preventDefault(); close(panel); }
      });
      details.addEventListener('toggle', () => {
        if (disposed) return;
        if (!details.open) { if (active === panel && !panel.busy) close(panel); return; }
        if (active === panel) return;
        if (active || !canEdit()) { details.open = false; return; }
        const config = readConfig();
        if (!(config[type] || []).includes(rule)) { details.open = false; return; }
        const baselineKeys = ['ruleAnnotations', ...annotations.TYPES];
        const expected = Object.fromEntries(baselineKeys.map(key => [key, Object.prototype.hasOwnProperty.call(config, key) ?
          { exists: true, value: JSON.parse(JSON.stringify(config[key])) } : { exists: false }]));
        let initial;
        try { initial = annotations.validate(config.ruleAnnotations); }
        catch (_) { details.open = false; summary.title = text('annInvalidStored'); return; }
        const current = annotations.get(initial, type, rule);
        active = panel; onDraftChange(true);
        const groupLabel = node('label', 'ann-field');
        const group = node('input', 'ann-group-input'); group.type = 'text'; group.maxLength = annotations.LIMITS.group;
        group.value = current.group; group.autocomplete = 'off';
        groupLabel.append(node('span', '', text('annGroup')), group);
        const noteLabel = node('label', 'ann-field');
        const note = node('textarea', 'ann-note-input'); note.rows = 3; note.maxLength = annotations.LIMITS.note;
        note.value = current.note;
        noteLabel.append(node('span', '', text('annNote')), note);
        const help = node('p', 'ann-help', text('annScope'));
        const status = node('p', 'ann-status'); status.hidden = true; status.setAttribute('role', 'status');
        const actions = node('div', 'ann-actions');
        const submit = node('button', 'btn btn-primary btn-sm', text('annSave')); submit.type = 'button';
        const cancel = node('button', 'btn btn-ghost btn-sm', text('annCancel')); cancel.type = 'button';
        actions.append(submit, cancel); body.replaceChildren(groupLabel, noteLabel, help, status, actions);
        cancel.onclick = () => close(panel);
        submit.onclick = async () => {
          if (panel.busy || !canEdit()) return;
          let next;
          try { next = annotations.set(initial, type, rule, { note: note.value, group: group.value }); }
          catch (_) { status.textContent = text('annInvalid'); status.hidden = false; return; }
          panel.busy = true; [submit, cancel, group, note].forEach(control => { control.disabled = true; });
          let saved = false;
          try { const result = await save({ ruleAnnotations: next }, { expected }); saved = result === true || !!(result && result.success); }
          catch (_) { /* The configuration writer presents its safe error category. */ }
          panel.busy = false;
          if (saved) { paint(); close(panel); }
          else {
            [submit, group, note].forEach(control => { control.disabled = !canEdit(); });
            cancel.disabled = false;
            status.textContent = text('annSaveFailed'); status.hidden = false;
          }
        };
        group.focus();
      });
    }
    return { appendToRow, hasDraft: () => !!active,
      dispose() { disposed = true; active = null; } };
  }
  root.ProxySwitchRuleAnnotationsUI = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
