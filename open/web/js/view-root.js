// Mount slots for the shared #view-body.
//
// Every mount gets its own slot element. When the view is left, the slot is retired: it is detached
// and ignores further writes, so a slow mount can never paint over the view that replaced it.
//
// A slot also keeps what the owner is typing. Views rebuild their DOM whenever a server event
// arrives; the guard carries unsaved field values, focus and opened sections over to the new DOM.
// Elements under [data-own-state] manage their own state and are left alone. Put data-form-scope on
// an ancestor when the same form is shown for different records, so text never moves between them.

const SKIP_TYPES = ['file', 'hidden', 'button', 'submit', 'reset', 'image'];

function isToggle(el) {
  return el.type === 'checkbox' || el.type === 'radio';
}

function readValue(el) {
  return isToggle(el) ? Boolean(el.checked) : String(el.value === undefined || el.value === null ? '' : el.value);
}

function writeValue(el, value) {
  if (isToggle(el)) el.checked = value;
  else el.value = value;
}

function fieldLabel(el) {
  const wrap = el.closest('.field') || el.closest('label');
  const label = wrap && (wrap.tagName === 'LABEL' ? wrap : wrap.querySelector('label'));
  return (label && label.textContent) || el.getAttribute('placeholder') || el.placeholder || el.name || '';
}

function keyed(elements, describe) {
  const counts = new Map();
  return elements.map((el) => {
    const scopeEl = el.closest('[data-form-scope]');
    const base = `${scopeEl ? scopeEl.dataset.formScope : ''}|${describe(el)}`;
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    return { el, key: `${base}|${n}` };
  });
}

function fieldsOf(root, byPosition) {
  const all = Array.from(root.querySelectorAll('input, textarea, select'))
    .filter((el) => !SKIP_TYPES.includes(el.type) && !el.closest('[data-own-state]'));
  return keyed(all, (el) => `${el.tagName}|${el.type || ''}|${byPosition ? '' : fieldLabel(el)}`);
}

function sectionsOf(root, byPosition) {
  const all = Array.from(root.querySelectorAll('details')).filter((el) => !el.closest('[data-own-state]'));
  return keyed(all, (el) => {
    const sum = byPosition ? null : el.querySelector('summary');
    return sum ? sum.textContent : '';
  });
}

// Pickers outside a form apply at once, so they always follow the server.
function keepsValue(el) {
  if (el.tagName === 'SELECT' || isToggle(el)) return Boolean(el.closest('form') || el.closest('.modal-card'));
  return true;
}

export function guardForms(el) {
  const nativeReplace = el.replaceChildren.bind(el);
  const nativeAppend = el.appendChild.bind(el);
  const baseline = new WeakMap();
  const touched = new WeakSet();
  const submitted = new WeakSet();
  let retired = false;
  let composing = false;
  let pending = null;
  let deferred = null;
  let byPosition = false;

  const onEdit = (ev) => {
    if (ev.target) {
      touched.add(ev.target);
      submitted.delete(ev.target);
    }
  };
  el.addEventListener('input', onEdit, true);
  el.addEventListener('change', onEdit, true);
  el.addEventListener('submit', (ev) => {
    if (!ev.target || !ev.target.querySelectorAll) return;
    for (const f of ev.target.querySelectorAll('input, textarea, select')) submitted.add(f);
  }, true);
  el.addEventListener('compositionstart', () => { composing = true; }, true);
  el.addEventListener('compositionend', () => {
    composing = false;
    if (deferred) {
      // Let the final input event land in the old field first.
      setTimeout(() => {
        if (composing || !deferred) return;
        const nodes = deferred;
        deferred = null;
        replace(nodes);
      }, 0);
    }
  }, true);

  const capture = () => {
    const active = document.activeElement;
    const fields = [];
    for (const { el: f, key } of fieldsOf(el, byPosition)) {
      const value = readValue(f);
      const base = baseline.has(f) ? baseline.get(f) : value;
      const dirty = touched.has(f) && value !== base && keepsValue(f);
      const focused = f === active;
      if (!dirty && !focused) continue;
      const rec = { key, dirty, focused, value, base, submitted: submitted.has(f), start: null, end: null };
      if (focused) {
        try {
          rec.start = f.selectionStart;
          rec.end = f.selectionEnd;
        } catch {
          // this input type has no caret
        }
      }
      fields.push(rec);
    }
    const sections = [];
    for (const { el: d, key } of sectionsOf(el, byPosition)) {
      if (baseline.has(d) && Boolean(d.open) !== baseline.get(d)) sections.push({ key, open: Boolean(d.open) });
    }
    const modal = el.querySelector('.modal-card');
    return { fields, sections, modalScroll: modal ? modal.scrollTop : 0 };
  };

  const settle = () => {
    for (const { el: f } of fieldsOf(el, byPosition)) if (!baseline.has(f)) baseline.set(f, readValue(f));
    for (const { el: d } of sectionsOf(el, byPosition)) if (!baseline.has(d)) baseline.set(d, Boolean(d.open));
    if (!pending) return;
    const byKey = new Map(fieldsOf(el, byPosition).map((x) => [x.key, x.el]));
    pending.fields = pending.fields.filter((rec) => {
      const f = byKey.get(rec.key);
      if (!f) return true;
      const fresh = baseline.get(f);
      // A submitted value yields once the server answers with something new for that field.
      if (rec.dirty && !(rec.submitted && fresh !== rec.base)) {
        writeValue(f, rec.value);
        touched.add(f);
        if (rec.submitted) submitted.add(f);
      }
      if (rec.focused && document.activeElement !== f) {
        f.focus();
        if (rec.start !== null && typeof f.setSelectionRange === 'function') {
          try {
            f.setSelectionRange(rec.start, rec.end);
          } catch {
            // this input type has no caret
          }
        }
      }
      return false;
    });
    const sections = new Map(sectionsOf(el, byPosition).map((x) => [x.key, x.el]));
    pending.sections = pending.sections.filter((rec) => {
      const d = sections.get(rec.key);
      if (!d) return true;
      d.open = rec.open;
      return false;
    });
    const modal = el.querySelector('.modal-card');
    if (modal && pending.modalScroll) {
      modal.scrollTop = pending.modalScroll;
      pending.modalScroll = 0;
    }
  };

  const replace = (nodes) => {
    const snapshot = nodes.length > 0 ? capture() : null;
    nativeReplace(...nodes);
    pending = snapshot;
    settle();
    // Modals are appended right after the main content, in the same task.
    Promise.resolve().then(() => {
      if (pending !== snapshot) return;
      pending = null;
      byPosition = false;
    });
  };

  el.replaceChildren = (...nodes) => {
    if (retired) return;
    if (composing && nodes.length > 0) {
      deferred = nodes;
      return;
    }
    deferred = null;
    replace(nodes);
  };
  el.appendChild = (node) => {
    if (retired) return node;
    if (deferred) {
      deferred.push(node);
      return node;
    }
    nativeAppend(node);
    settle();
    return node;
  };
  // The next rebuild only changes the language: labels differ, the fields are the same.
  el.expectRelabel = () => { byPosition = true; };
  el.hasUnsavedFields = () => capture().fields.some((f) => f.dirty && !f.submitted);
  el.retire = () => {
    retired = true;
    deferred = null;
    pending = null;
    if (el.parentNode) el.parentNode.removeChild(el);
  };
  return el;
}

export function createViewSlot() {
  const slot = document.createElement('div');
  slot.className = 'view-slot';
  return guardForms(slot);
}
