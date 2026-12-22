/**
 * 입력란(AcroForm) 채우기: 보기 모드에서도 칸을 눌러 바로 입력한다.
 * 칸을 누르면 그 자리에 입력 상자를 띄우고, 확정하면 엔진이 값과 모양(한글 포함)을 PDF에 써 넣는다.
 */
import type { App } from '../app.ts';
import type { FieldInfo } from '../engine/core.ts';
import type { PageEl } from './docview.ts';
import { h, toast } from '../ui/dom.ts';

export class FormLayer {
  app: App;
  private cache = new Map<number, FieldInfo[] | Promise<FieldInfo[]>>();
  private open: { el: HTMLElement; commit: (cancel?: boolean) => Promise<void> } | null = null;
  private toldReadOnly = false;
  private pressed = -1;

  constructor(app: App) {
    this.app = app;
    app.view.onPageEl.push(pe => this.paint(pe));
  }
  reset() { this.closeEditor(true); this.cache.clear(); }
  get active() { const d = this.app.doc; return !!d && d.formType === 1; }
  private async get(pageIndex: number) {
    const key = this.app.view.pages[pageIndex].key;
    let v = this.cache.get(key);
    if (!v) { v = this.app.engine.call<FieldInfo[]>('fields', [this.app.doc!.id, pageIndex]); this.cache.set(key, v); v.then(x => { if (this.cache.get(key) === v) this.cache.set(key, x); }).catch(() => this.cache.delete(key)); }
    return v;
  }
  /** 열려 있는 입력 상자는 남겨 두고 칸 표시만 지운다 (값을 넣은 뒤 다시 그려도 방금 연 다른 칸의 입력 상자가 사라지지 않게) */
  private clearFields(pe: PageEl) { pe.forms.querySelectorAll('.fld').forEach(x => x.remove()); }
  async paint(pe: PageEl) {
    this.clearFields(pe);
    if (!this.active) return;
    const docId = this.app.doc!.id, version = pe.version;
    let fields: FieldInfo[];
    try { fields = await this.get(pe.index); } catch { return; }
    if (this.app.doc?.id !== docId || pe.version !== version || !pe.root.isConnected) return;
    this.clearFields(pe);
    const before = pe.forms.querySelector('.fld-input');
    for (const f of fields) {
      const el = h('div', {
        class: `fld fld-${f.type}${f.readOnly ? ' ro' : ''}${f.required ? ' req' : ''}`, role: 'button', tabindex: '-1',
        title: (f.name || '입력란') + (f.required ? ' (필수)' : '') + (f.readOnly ? ' (읽기 전용)' : ''),
        style: this.app.view.pct(pe.index, f.rect), dataset: { id: String(f.id) },
      });
      // 누르는 사이에 앞 칸 값이 확정되어 칸 표시가 다시 그려져도 클릭이 사라지지 않게, 누른 칸 번호로 짝을 맞춘다
      el.addEventListener('pointerdown', e => { e.stopPropagation(); if (e.button === 0) this.pressed = f.id; });
      el.addEventListener('pointerup', e => { if (e.button !== 0 || this.pressed !== f.id) return; this.pressed = -1; e.stopPropagation(); this.edit(pe, f); });
      el.addEventListener('click', e => e.stopPropagation());
      el.addEventListener('keydown', e => {
        if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); this.edit(pe, f); }
        else if (e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); this.next(pe, f, e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.stopPropagation(); this.app.view.el.focus(); }
      });
      pe.forms.insertBefore(el, before);
    }
  }
  /** 다른 칸으로 옮겨 가기(Tab) */
  private async next(pe: PageEl, f: FieldInfo, dir: number) {
    const list = (await this.get(pe.index)).filter(x => !x.readOnly);
    const i = list.findIndex(x => x.id === f.id);
    const nx = list[i + dir];
    if (!nx) return;
    // 체크 상자·라디오 단추는 바로 바꾸지 않고 초점만 옮긴다 (Space로 선택)
    if (nx.type === 'checkbox' || nx.type === 'radio') {
      const el = pe.forms.querySelector(`.fld[data-id="${nx.id}"]`) as HTMLElement | null;
      if (el) { el.focus(); return; }
    }
    this.edit(pe, nx);
  }
  private async commit(pe: PageEl, f: FieldInfo, value: string | boolean | number | number[]) {
    const d = this.app.doc!, key = this.app.view.pages[pe.index].key;
    try {
      await this.app.engine.call('setField', [d.id, key, f.id, value]);
      this.cache.delete(key);
      this.app.markDirty();
      this.app.refreshPage(key);
    } catch (e: any) { toast('입력란에 값을 입력할 수 없습니다: ' + e.message); }
  }
  closeEditor(cancel = false) { return this.open ? this.open.commit(cancel) : Promise.resolve(); }
  /** 입력 중인 값을 확정하고 끝날 때까지 기다린다 (저장·탭 닫기 전) */
  flush() { return this.closeEditor(false); }

  async edit(pe: PageEl, f: FieldInfo) {
    if (this.app.mode === 'edit' && !this.app.editor?.allowsForms()) return;
    this.closeEditor();
    if (f.readOnly) { if (!this.toldReadOnly) { toast('읽기 전용 입력란입니다.'); this.toldReadOnly = true; } return; }
    if (f.type === 'checkbox' || f.type === 'radio') { await this.commit(pe, f, f.type === 'radio' ? true : !f.checked); return; }
    const z = this.app.view.zoom;
    const fs = (f.fontSize || (f.multiline ? 10 : Math.max(6, Math.min(12, (f.rect.h - 4) * 0.72)))) * z;
    const pos = { ...this.app.view.pct(pe.index, f.rect) };
    let ctl: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if (f.type === 'combo' || f.type === 'list') {
      const s = h('select', { class: 'fld-input', multiple: f.type === 'list' && f.multiSelect ? '' : undefined, 'aria-label': f.name }) as HTMLSelectElement;
      if (f.type === 'combo' && !f.options.some(o => o.selected)) s.append(h('option', { value: '-1', selected: '' }, '— 선택하세요 —'));
      f.options.forEach((o, i) => s.append(h('option', { value: String(i), selected: o.selected ? '' : undefined }, o.label)));
      ctl = s;
    } else if (f.multiline) {
      ctl = h('textarea', { class: 'fld-input', 'aria-label': f.name, spellcheck: 'false' }, f.value) as HTMLTextAreaElement;
    } else {
      ctl = h('input', { class: 'fld-input', type: f.password ? 'password' : 'text', value: f.value, 'aria-label': f.name, autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    }
    Object.assign(ctl.style, pos, { fontSize: fs + 'px' });
    pe.forms.append(ctl);
    let running: Promise<void> | null = null;
    const commit = (cancel = false) => running ??= (async () => {
      if (this.open?.el === ctl) this.open = null;
      const el = ctl;
      if (!cancel) {
        if (el instanceof HTMLSelectElement) {
          if (f.type === 'list') { const sel = [...el.selectedOptions].map(o => +o.value); await this.commit(pe, f, sel); }
          else if (+el.value >= 0 && !f.options[+el.value]?.selected) await this.commit(pe, f, +el.value);
        } else if (el.value !== f.value) await this.commit(pe, f, el.value);
      }
      el.remove();
    })();
    this.open = { el: ctl, commit };
    ctl.addEventListener('keydown', e => {
      const ke = e as KeyboardEvent;
      // 저장(Ctrl+S) 같은 앱 단축키는 값을 확정한 뒤 그대로 넘긴다. 복사·붙여넣기 같은 입력 편집 키는 입력 상자가 처리한다
      if ((ke.ctrlKey || ke.metaKey) && !ke.altKey && ke.key.length === 1 && !'acvxzy'.includes(ke.key.toLowerCase())) { commit(); return; }
      if (/^F\d+$/.test(ke.key)) { commit(); return; }
      e.stopPropagation();
      if (ke.key === 'Escape') { e.preventDefault(); commit(true); }
      else if (ke.key === 'Enter' && !(ctl instanceof HTMLTextAreaElement && !(ke.ctrlKey || ke.metaKey)) && !ke.isComposing) { e.preventDefault(); commit(); }
      else if (ke.key === 'Tab') { e.preventDefault(); commit().then(() => this.next(pe, f, ke.shiftKey ? -1 : 1)); }
    });
    if (ctl instanceof HTMLSelectElement && f.type === 'combo') ctl.addEventListener('change', () => commit());
    ctl.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== ctl) commit(); }, 0));
    ctl.addEventListener('pointerdown', e => e.stopPropagation());
    // 바로 초점을 주어 열자마자 입력한 글자도 빠지지 않게 하고, 다른 요소가 가져갔으면 다음 프레임에 한 번 더
    const take = () => { if (document.activeElement === ctl || !ctl.isConnected) return; ctl.focus(); if (ctl instanceof HTMLInputElement) ctl.select(); };
    take(); requestAnimationFrame(take);
  }
}
