// Glassmorphic Cmd+K / Ctrl+K Global Command Palette
import { t } from './i18n.js';

export class CommandPalette {
  constructor(getActions) {
    this.getActions = getActions;
    this.isOpen = false;
    this.selected = 0;
    this.el = null;
    this._onKey = (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        if (this.isOpen) this.close();
        else this.open();
      } else if (this.isOpen && ev.key === 'Escape') {
        ev.preventDefault();
        this.close();
      }
    };
    window.addEventListener('keydown', this._onKey);
  }

  open() {
    if (this.isOpen) return;
    this.isOpen = true;
    this.selected = 0;

    const backdrop = document.createElement('div');
    backdrop.className = 'palette-backdrop';
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) this.close();
    });

    const card = document.createElement('div');
    card.className = 'palette-card';

    const input = document.createElement('input');
    input.className = 'palette-input';
    input.type = 'text';
    input.placeholder = t('palette.placeholder');

    const list = document.createElement('div');
    list.className = 'palette-list';

    let filtered = [];
    const renderList = () => {
      const q = input.value.trim().toLowerCase();
      const all = this.getActions();
      filtered = q ? all.filter((a) => `${a.label} ${a.hint || ''}`.toLowerCase().includes(q)) : all;
      if (this.selected >= filtered.length) this.selected = Math.max(0, filtered.length - 1);
      list.replaceChildren();
      filtered.forEach((act, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `palette-item${idx === this.selected ? ' selected' : ''}`;
        const lbl = document.createElement('span');
        lbl.textContent = act.label;
        const hint = document.createElement('span');
        hint.className = 'kbd';
        hint.textContent = act.hint || '';
        btn.append(lbl, hint);
        btn.addEventListener('click', () => {
          this.close();
          act.run();
        });
        list.appendChild(btn);
      });
    };

    input.addEventListener('input', () => {
      this.selected = 0;
      renderList();
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (filtered.length > 0) {
          this.selected = (this.selected + 1) % filtered.length;
          renderList();
        }
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (filtered.length > 0) {
          this.selected = (this.selected - 1 + filtered.length) % filtered.length;
          renderList();
        }
      } else if (ev.key === 'Enter' && filtered[this.selected]) {
        ev.preventDefault();
        const act = filtered[this.selected];
        this.close();
        act.run();
      }
    });

    card.append(input, list);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
    this.el = backdrop;
    renderList();
    input.focus();
  }

  close() {
    this.isOpen = false;
    if (this.el && this.el.parentNode) {
      this.el.parentNode.removeChild(this.el);
    }
    this.el = null;
  }
}
