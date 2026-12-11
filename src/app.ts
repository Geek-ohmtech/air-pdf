import type { EngineClient } from './engine/client.ts';
import type { DocInfo, LinkInfo, OutlineItem, Rect, SearchHit } from './engine/types.ts';
import { FormLayer } from './viewer/forms.ts';
import { Shortcuts } from './shortcuts.ts';
import type { Batch, BatchMode, OpenedFile, Platform, RecentItem, SavedTarget, UpdateInfo } from './platform/types.ts';
import { baseName } from './platform/types.ts';
import { parsePageList, rangeSyntaxOk } from './ranges.ts';
import { DocView } from './viewer/docview.ts';
import { Sidebar } from './viewer/sidebar.ts';
import { Organizer } from './viewer/organizer.ts';
import { $, busy, confirmBox, dialog, esc, h, hscroll, icon, menu, promptBox, toast } from './ui/dom.ts';
import type { Editor } from './editor/editor.ts';
import THEMES from './theme-list.json';

export interface DocState {
  id: number; info: DocInfo; name: string; target: SavedTarget | null; dirty: boolean; size: number; formType: number;
  outline?: OutlineItem[]; view?: { zoom: number; fit: 'width' | 'page' | null; top: number; left: number; current: number }; editorState?: any;
}
type Mode = 'view' | 'edit';
declare const __APP_VERSION__: string;
const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';
import { CHANGELOG, between, cmpVer, notesView, parseNotes } from './ui/notes.ts';
import donateConf from './donate.json';
const DONATE = donateConf as { message: string; links: { label: string; url: string }[] };
const HOMEPAGE = 'https://geek-ohmtech.github.io/air-pdf/';
const PREF = 'airpdf.prefs';
export const fmtSize = (n: number) => n < 1048576 ? `${Math.max(1, Math.round(n / 1024))}KB` : `${(n / 1048576).toFixed(2)}MB`;

export class App {
  engine: EngineClient; platform: Platform;
  root: HTMLElement; ribbon: HTMLElement; stage: HTMLElement; status: HTMLElement;
  view: DocView; sidebar: Sidebar;
  doc: DocState | null = null;
  tabs: DocState[] = [];
  forms!: FormLayer;
  organizer!: Organizer;
  shortcuts: Shortcuts;
  private tabbar!: HTMLElement; private tabbarWrap!: HTMLElement; ribbonWrap!: HTMLElement;
  mode: Mode = 'view';
  editor: Editor | null = null;
  private start: HTMLElement;
  private winTitle!: HTMLElement;
  private statusInfo!: HTMLElement; chrome!: HTMLElement;
  private pageInput!: HTMLInputElement; private pageCount!: HTMLElement; private zoomBtn!: HTMLButtonElement;
  private searchInput!: HTMLInputElement; private saveBtn!: HTMLButtonElement; private modeBtns!: HTMLElement;
  private hits: SearchHit[] = []; private hitByPage = new Map<number, SearchHit[]>(); private hitIdx = -1; private lastQuery = ''; private searchSeq = 0;
  private searchOpts = { matchCase: false, wholeWord: false };
  prefs: { theme: string; spread: boolean; night: boolean; sidebar: boolean; author: string; shortcuts?: Record<string, string[]>; autoUpdate?: boolean; accent?: string; scanSuggest?: boolean; scanDefault?: { correct: boolean; ocr: boolean }; recent?: { on: boolean; days: number; max: number }; printerAsked?: boolean; print?: { fit: 'fit' | 'actual'; color: 'color' | 'gray' | 'bw'; quality: 'std' | 'high' }; themeIntroVersion?: string; lastVersion?: string; nameRule?: { pattern: string; pad: boolean; start: number } } = { theme: 'system', spread: false, night: false, sidebar: true, author: '' };

  constructor(engine: EngineClient, platform: Platform) {
    this.engine = engine; this.platform = platform;
    try { Object.assign(this.prefs, JSON.parse(localStorage.getItem(PREF) || '{}')); } catch { /* 기본값 */ }
    this.applyTheme();
    this.shortcuts = new Shortcuts(this.prefs.shortcuts || {}, c => { this.prefs.shortcuts = c; this.savePrefs(); });
    this.root = h('div', { id: 'app', class: 'mode-view no-doc' });
    const top = this.buildTopbar();
    this.ribbon = h('div', { class: 'ribbon' });
    this.stage = h('div', { class: 'stage' });
    const main = h('div', { class: 'main' }, this.stage);
    this.status = h('footer', { class: 'statusbar' });
    this.statusInfo = h('div', { class: 'st-info' });
    this.tabbar = h('div', { class: 'tabbar', role: 'tablist' });
    this.tabbarWrap = h('div', { class: 'tabbar-wrap', hidden: true }, this.tabbar);
    hscroll(this.tabbarWrap, this.tabbar);
    this.ribbonWrap = h('div', { class: 'ribbon-wrap', hidden: true }, this.ribbon);
    hscroll(this.ribbonWrap, this.ribbon);
    // 위쪽 줄들은 한 덩어리 (전체 화면에서 숨겼다가 마우스를 위에 대면 내려온다)
    this.chrome = h('div', { class: 'chrome' }, top, this.tabbarWrap, this.ribbonWrap);
    this.status.append(this.statusInfo, this.buildStatusControls());
    this.root.append(this.chrome, main, this.status);
    this.bindFullscreen();
    document.body.append(this.root);
    this.view = new DocView(this.stage, engine);
    this.sidebar = new Sidebar(main, this.view);
    this.organizer = new Organizer(this, main);
    this.sidebar.onOrganize = () => this.organizer.toggle();
    this.sidebar.el.hidden = !this.prefs.sidebar || innerWidth < 860;
    this.sidebar.show('thumbs');
    this.sidebar.onToggle = shown => { if (innerWidth >= 860) { this.prefs.sidebar = shown; this.savePrefs(); } };
    this.start = this.buildStart();
    this.stage.append(this.start);
    this.drawStartRecent();
    this.view.spread = this.prefs.spread; this.view.night = this.prefs.night;
    this.view.onPage = i => this.onPage(i);
    this.view.onZoom = () => this.updateZoom();
    this.view.onLink = l => this.followLink(l);
    this.view.onContext = (e, page, x, y) => this.contextMenu(e, page, x, y);
    this.view.onSelect = () => this.updateStatus();
    this.sidebar.onSearchPick = hit => this.gotoHit(this.hits.indexOf(hit));
    this.forms = new FormLayer(this);
    // 페이지 목록 편집은 보기 모드에서도 된다 (되돌리기 기록은 편집기와 함께 쓴다)
    this.sidebar.onMovePage = (key, to) => this.pageEditor().then(ed => ed.movePage(key, to));
    this.sidebar.onThumbMenu = (e, i) => this.pageEditor().then(ed => ed.thumbMenu(e, i));
    this.sidebar.onDeleteKey = () => this.pageEditor().then(ed => ed.deletePages());
    this.sidebar.onDropFiles = async (files, at) => {
      const ed = await this.pageEditor();
      const pdfs = files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
      const imgs = files.filter(f => f.type.startsWith('image/'));
      if (pdfs.length) await ed.mergePdf(await Promise.all(pdfs.map(async f => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))), at);
      if (imgs.length) await ed.imagePages(imgs, at);
      if (!pdfs.length && !imgs.length) toast('PDF 또는 이미지 파일만 추가할 수 있습니다.');
    };
    this.bindKeys();
    this.bindDrop();
    // 엔진이 메모리를 아끼려고 페이지를 닫으면, 그 페이지에 대해 기억해 둔 객체 번호를 버린다
    engine.onEvent(e => {
      if (e.event !== 'evict') return;
      if (this.doc?.id === e.docId) this.editor?.dropPage(e.key);
      else { const t = this.tabs.find(x => x.id === e.docId); const st: any = t?.editorState; if (st) { st.runs?.delete(e.key); st.objs?.delete(e.key); st.annots?.delete(e.key); } }
    });
    platform.onExternalOpen(b => this.handleBatch(b));
    platform.tabs?.onIncoming(id => this.adoptTransfer(id));
    platform.onCloseRequest(async () => {
      if (this.doc) await this.commitEdits();
      const dirty = this.tabs.filter(t => t.dirty);
      if (!dirty.length) return true;
      const r = await this.askUnsaved(dirty);
      if (r === 'cancel') return false;
      if (r === 'save') { for (const t of dirty) if (!(await this.saveTab(t, false))) return false; }
      return true;
    });
    this.updateStatus();
    if (platform.checkUpdate && this.prefs.autoUpdate !== false) setTimeout(() => this.checkUpdate(false), 4000);
    if (platform.printer && (!platform.tabs || platform.tabs.label === 'main')) setTimeout(() => this.offerPrinter(), 2500);
    setTimeout(() => this.maybeThemeIntro(), 900);
  }
  /** 처음 실행이면 테마 고르는 창, 새 버전으로 올라온 뒤 첫 실행이면 ‘변경사항’ 창을 한 번 띄운다 */
  private async maybeThemeIntro() {
    if (!APP_VERSION || this.platform.kind === 'web') return; // 설치판에서만 (웹은 방문마다 떠서 번거로움)
    const prev = this.prefs.lastVersion || this.prefs.themeIntroVersion || null; // 지난번에 켠 버전 (예전 판은 테마 안내 기록으로 안다)
    if (prev === APP_VERSION) return; // 이 버전에서는 이미 안내함
    if (document.querySelector('.modal-back')) { setTimeout(() => this.maybeThemeIntro(), 1500); return; } // 다른 창이 열려 있으면 조금 뒤에
    this.prefs.lastVersion = APP_VERSION; this.prefs.themeIntroVersion = APP_VERSION; this.savePrefs(); // 한 번만 뜨도록 먼저 기록
    if (!prev) { await this.themeDialog('welcome'); return; }
    if (cmpVer(prev, APP_VERSION) < 0) await this.whatsNew(prev);
  }
  /** 업데이트한 뒤: 지난 버전 이후 변경사항 (from 없이 부르면 최근 내역) */
  async whatsNew(from: string | null = null) {
    const cur = APP_VERSION || CHANGELOG[0]?.version || '';
    let list = between(CHANGELOG, from, cur);
    if (!from) list = list.slice(0, 6);
    if (!list.length) list = CHANGELOG.slice(0, 1);
    const r = await dialog({
      title: from ? `Air PDF ${cur} 버전으로 업데이트되었습니다` : '변경사항', wide: true,
      body: h('div', { class: 'form' }, from ? h('p', { class: 'hint' }, `${from} → ${cur} 사이의 변경사항입니다.`) : null, notesView(list)),
      buttons: [...(this.platform.kind !== 'web' ? [{ label: '테마 변경', value: 'theme', left: true }] : []), { label: '확인', value: 'ok', primary: true }],
    });
    if (r?.value === 'theme') await this.themeDialog('update');
  }

  /* ───────────── 탐색기에서 넘어온 일 ───────────── */
  private batchBuf: { mode: BatchMode; files: OpenedFile[] } | null = null; private batchT = 0; private batchDone: (() => void) | null = null;
  /** 여러 파일을 선택해 탐색기 메뉴를 누르면 파일마다 따로 들어오므로, 잠깐 모았다가 한 번에 처리한다 */
  async handleBatch(b: Batch) {
    if (!b.mode) { if (b.files.length) await this.openFiles(b.files); return; }
    if (b.mode === 'printed') { for (const f of b.files) await this.openPrinted(f); return; }
    if (this.batchBuf && this.batchBuf.mode !== b.mode) this.flushBatch();
    if (!this.batchBuf) { this.batchBuf = { mode: b.mode, files: [] }; this.batchDone = this.loading('탐색기에서 선택한 파일을 불러오는 중…'); }
    for (const f of b.files) if (!this.batchBuf.files.some(x => x.path && x.path === f.path)) this.batchBuf.files.push(f);
    clearTimeout(this.batchT); this.batchT = window.setTimeout(() => this.flushBatch(), 1200);
  }
  private flushBatch() {
    const b = this.batchBuf; this.batchBuf = null; clearTimeout(this.batchT); this.batchDone?.(); this.batchDone = null;
    if (!b?.files.length) return;
    const by = (a: OpenedFile, c: OpenedFile) => a.name.localeCompare(c.name, 'ko', { numeric: true });
    const files = [...b.files].sort(by);
    import('./tools.ts').then(m => {
      if (b.mode === 'merge') return files.length > 1 ? m.mergeFiles(this, files) : this.openFiles(files);
      if (b.mode === 'split') return m.splitPdf(this, files);
      if (b.mode === 'to-images') return m.pdfsToImages(this, files);
      if (b.mode === 'batch') return m.batchProcess(this, files.filter(f => /\.pdf$/i.test(f.name)));
      if (b.mode === 'to-pdf') {
        const imgs = files.filter(f => !/\.pdf$/i.test(f.name)).map(f => new File([f.bytes as BlobPart], f.name));
        return imgs.length ? m.imagesToPdf(this, imgs) : this.openFiles(files);
      }
    });
  }
  /** 'Air PDF' 프린터로 인쇄한 문서: 새 문서로 열고, 글자가 없는(그림으로 인쇄된) 페이지는 글자 인식을 한다 */
  async openPrinted(f: OpenedFile) {
    const r = await this.engine.call<{ docId?: number; error?: string }>('open', [f.bytes, '']);
    if (!r.docId) { toast('인쇄한 문서를 열 수 없습니다.'); return; }
    const id = r.docId, d = new Date(), name = `인쇄한 문서 ${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}.pdf`;
    const n = (await this.engine.call<DocInfo>('info', [id])).pages.length;
    const empty: number[] = [];
    for (let i = 0; i < n; i++) if (!await this.engine.call<boolean>('hasText', [id, i])) empty.push(i);
    let msg = '';
    if (empty.length) {
      const b = busy(`텍스트가 이미지로 인쇄되어 텍스트 인식(OCR)을 진행합니다… (${empty.length}페이지)`);
      try {
        const { ocrPages } = await import('./editor/ocr.ts');
        const keys = await this.engine.call<number[]>('keys', [id]);
        const o = await ocrPages(this.engine, id, empty.map(i => ({ index: i, key: keys[i] })), { progress: m => b.set(m) });
        msg = o.words ? ` 이미지로 된 ${empty.length}페이지는 텍스트를 인식하여 검색·복사할 수 있습니다.` : '';
      } catch (e: any) { msg = ' (텍스트 인식에 실패했습니다: ' + (e?.message || e) + ')'; }
      finally { b.done(); }
    }
    await this.addTab(id, name, true);
    toast(`인쇄한 문서를 열었습니다.${msg} Ctrl+S로 저장하세요.`, 5000);
  }
  /** 'Air PDF' 프린터 추가·빼기 (관리자 확인 창이 한 번 뜬다) */
  async setPrinter(on: boolean) {
    const P = this.platform.printer; if (!P) return false;
    const b = busy(on ? '프린터를 추가하는 중… 관리자 확인 창에서 “예”를 클릭하세요.' : '프린터를 제거하는 중…');
    try {
      const now = await P.set(on);
      toast(now ? '“Air PDF” 프린터를 추가했습니다. 모든 프로그램의 인쇄 메뉴에서 Air PDF를 선택하면 PDF로 변환하여 엽니다.' : '“Air PDF” 프린터를 제거했습니다.', 5200);
      return now;
    } catch (e: any) {
      const m = String(e?.message || e);
      toast(m === 'cancelled' ? '취소했습니다.' : '프린터 설정을 변경할 수 없습니다: ' + m, 4200);
      return null;
    } finally { b.done(); }
  }
  /** 0.8.0부터: 처음 한 번만 프린터 추가를 물어본다 */
  private async offerPrinter() {
    const P = this.platform.printer; if (!P || this.prefs.printerAsked) return;
    const st = await P.status().catch(() => null); if (!st?.supported) return;
    this.prefs.printerAsked = true; this.savePrefs();
    if (st.installed) return;
    const r = await dialog({ title: '“Air PDF” 프린터', body: h('div', { class: 'form' },
      h('p', {}, 'Windows 프린터 목록에 ', h('b', {}, 'Air PDF'), '를 추가하시겠습니까?'),
      h('p', {}, '워드·한글·웹 브라우저 등 모든 프로그램의 인쇄 메뉴에서 Air PDF를 선택하면 PDF로 변환하여 바로 엽니다. 텍스트는 텍스트로 유지되며, 이미지로만 인쇄된 페이지는 텍스트 인식(OCR)을 거쳐 검색·복사할 수 있습니다.'),
      h('p', { class: 'hint' }, '추가 시 Windows 관리자 확인 창이 한 번 표시됩니다. 설정에서 언제든지 추가하거나 제거할 수 있습니다.')),
      buttons: [{ label: '나중에', value: false }, { label: '프린터 추가', value: true, primary: true }] });
    if (r?.value) await this.setPrinter(true);
  }
  /* ───────────── 업데이트 / 기본 프로그램 ───────────── */
  async checkUpdate(manual: boolean) {
    const P = this.platform; if (!P.checkUpdate) return;
    let u: UpdateInfo | null = null;
    try { u = await P.checkUpdate(); }
    catch (e: any) { if (manual) toast('업데이트를 확인할 수 없습니다: ' + (e?.message || e)); return; }
    if (!u) { if (manual) toast(`최신 버전입니다 (${await P.version?.() || ''}).`); return; }
    const info = u;
    document.querySelector('.update-bar')?.remove();
    const bar = h('div', { class: 'update-bar', role: 'status' },
      h('span', {}, '새 버전 ', h('b', {}, info.version), '을(를) 사용할 수 있습니다.'),
      h('button', { class: 'btn sm', type: 'button', onclick: () => this.updateNotes(info, bar) }, '변경사항'),
      h('button', { class: 'btn sm', type: 'button', onclick: () => bar.remove() }, '나중에'),
      h('button', { class: 'btn sm primary', type: 'button', onclick: () => this.installUpdate(info, bar) }, '지금 업데이트'));
    document.body.append(bar);
  }
  /** 업데이트하기 전에: 새 버전의 변경사항 (지금 버전 이후 것만) */
  private async updateNotes(info: UpdateInfo, bar: HTMLElement) {
    const cur = (await this.platform.version?.().catch(() => '')) || APP_VERSION;
    let list = between(parseNotes(info.notes, info.version), cur || null, info.version);
    const body = h('div', { class: 'form' }, h('p', { class: 'hint' }, `현재 버전 ${cur || '?'} → 새 버전 ${info.version}`));
    if (list.length) body.append(notesView(list));
    else body.append(h('p', {}, info.notes?.trim() || '상세 내용이 없습니다.'));
    const r = await dialog({ title: `새 버전 ${info.version} 변경사항`, wide: true, body,
      buttons: [{ label: '나중에', value: false }, { label: '지금 업데이트', value: true, primary: true }] });
    if (r?.value) this.installUpdate(info, bar);
  }
  private async installUpdate(u: UpdateInfo, bar: HTMLElement) {
    if (this.tabs.some(t => t.dirty) && !await confirmBox('업데이트', '저장하지 않은 문서가 있습니다. 업데이트하면 프로그램이 다시 시작되어 편집 내용이 삭제됩니다. 계속하시겠습니까?', '업데이트', true)) return;
    bar.remove();
    const b = busy('업데이트를 다운로드하는 중…');
    try { await u.install((done, total) => b.set(total ? `업데이트를 다운로드하는 중… ${Math.round(done / total * 100)}%` : `업데이트를 다운로드하는 중… ${Math.round(done / 1048576)}MB`)); }
    catch (e: any) { b.done(); toast('업데이트에 실패했습니다: ' + (e?.message || e)); }
  }
  async makeDefault() {
    const D = this.platform.defaultApp; if (!D) return;
    try {
      await D.make();
      await dialog({ title: '기본 PDF 프로그램', body: h('div', { class: 'form' },
        h('p', {}, 'Windows 설정의 “기본 앱” 화면을 열었습니다.'),
        h('p', {}, '“.pdf” 항목을 클릭하여 ', h('b', {}, 'Air PDF'), '를 선택하면 완료됩니다. (Windows 보안 정책상 프로그램이 직접 변경할 수 없습니다.)'),
        h('p', { class: 'hint' }, '설정 화면이 열리지 않는 경우: PDF 파일을 마우스 오른쪽 버튼으로 클릭 → 연결 프로그램 → 다른 앱 선택 → Air PDF → “항상”을 클릭하세요.')),
        buttons: [{ label: '확인', value: true, primary: true }] });
    } catch (e: any) { toast(String(e?.message || e)); }
  }
  savePrefs() { try { localStorage.setItem(PREF, JSON.stringify(this.prefs)); } catch { /* */ } }
  applyTheme() {
    const t = this.prefs.theme, el = document.documentElement;
    if (t === 'system') el.removeAttribute('data-theme'); else el.setAttribute('data-theme', t);
    const a = this.prefs.accent || 'air';
    if (a === 'blue') el.removeAttribute('data-accent'); else el.setAttribute('data-accent', a);
  }
  /** 테마: 밝기 + 강조색. 선택하는 즉시 바뀌고, 취소/건너뛰면 되돌린다.
   *  intro가 'welcome'·'update'면 최초/업데이트 안내용으로, 건너뛰기 단추를 보인다. */
  async themeDialog(intro?: 'welcome' | 'update') {
    const before = { theme: this.prefs.theme, accent: this.prefs.accent };
    const body = h('div', { class: 'form' });
    const draw = () => {
      body.innerHTML = '';
      if (intro) body.append(h('p', { class: 'hint' }, intro === 'welcome'
        ? 'Air PDF에 오신 것을 환영합니다. 사용할 테마를 선택하세요. 테마는 설정에서 언제든지 변경할 수 있습니다.'
        : `새 버전으로 업데이트되었습니다. 새 테마가 추가되었습니다. 기존 테마를 유지하려면 “건너뛰기”를 클릭하세요.`));
      const modes: [string, string, string][] = [['system', '시스템 설정 사용', 'linear-gradient(90deg,#f4f5f8 50%,#1d2027 50%)'], ['light', '밝은 테마', '#f4f5f8'], ['dark', '어두운 테마', '#1d2027']];
      body.append(h('label', { class: 'lbl' }, '화면 밝기'), h('div', { class: 'theme-row' }, ...modes.map(([v, l, bg]) =>
        h('button', { class: 'theme-opt', type: 'button', 'aria-pressed': String(this.prefs.theme === v), onclick: () => { this.prefs.theme = v; this.applyTheme(); draw(); } }, h('span', { class: 'theme-mode', style: { background: bg } }), l))));
      const dark = document.documentElement.getAttribute('data-theme') === 'dark' || (this.prefs.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
      body.append(h('label', { class: 'lbl' }, '강조색'), h('div', { class: 'theme-row' }, ...Object.entries(THEMES).map(([k, v]: [string, any]) =>
        h('button', { class: 'theme-opt', type: 'button', 'aria-pressed': String((this.prefs.accent || 'air') === k), onclick: () => { this.prefs.accent = k; this.applyTheme(); draw(); } }, h('span', { class: 'theme-dot', style: { background: dark ? v.dark : v.light } }), v.name))));
      body.append(h('p', { class: 'hint' }, '선택한 강조색은 보기·편집 모드 전체에 동일하게 적용됩니다.'));
    };
    draw();
    const cancelLabel = intro ? '건너뛰기' : '취소';
    const r = await dialog({ title: intro === 'welcome' ? '환영합니다 — 테마 선택' : intro === 'update' ? '테마 선택' : '테마', body, wide: true, buttons: [{ label: cancelLabel, value: false }, { label: '적용', value: true, primary: true }] });
    if (r?.value) this.savePrefs(); else { this.prefs.theme = before.theme; this.prefs.accent = before.accent; this.applyTheme(); if (intro) this.savePrefs(); }
  }
  /** 설정: 자주 바꾸는 것들을 한곳에 */
  async settings() {
    const P = this.prefs;
    const cb = (on: boolean) => h('input', { type: 'checkbox', checked: on ? '' : undefined }) as HTMLInputElement;
    const sug = cb(P.scanSuggest !== false), defC = cb(P.scanDefault?.correct ?? true), defO = cb(P.scanDefault?.ocr ?? true);
    const upd = cb(P.autoUpdate !== false);
    const author = h('input', { class: 'field', value: P.author || '', placeholder: '사용자', 'aria-label': '주석 작성자 이름' }) as HTMLInputElement;
    const R = this.recentPrefs, recOn = cb(R.on);
    const sel = (opts: [number, string][], v: number, label: string) => { const e = h('select', { class: 'field sm', 'aria-label': label }, ...opts.map(([n, t]) => h('option', { value: String(n), selected: n === v ? '' : undefined }, t))) as HTMLSelectElement; if (!opts.some(o => o[0] === v)) e.append(h('option', { value: String(v), selected: '' }, String(v))); return e; };
    const recDays = sel([[7, '7일'], [30, '30일'], [90, '90일'], [365, '1년'], [0, '무제한']], R.days, '최근 문서 기간');
    const recMax = sel([[10, '10개'], [20, '20개'], [50, '50개'], [100, '100개'], [0, '무제한']], R.max, '최근 문서 개수');
    const syncRec = () => { recDays.disabled = recMax.disabled = !recOn.checked; }; recOn.addEventListener('change', syncRec); syncRec();
    const hasRecent = this.platform.kind !== 'web';
    // 프린터: 상태를 읽어 와서 단추를 바꾼다
    let prnRow: HTMLElement | null = null;
    if (this.platform.printer) {
      const sub = h('small', {}, '확인 중…'), btn = h('button', { class: 'btn sm', type: 'button', disabled: '' }, '…') as HTMLButtonElement;
      prnRow = h('div', { class: 'set-row' }, h('span', {}, '“Air PDF” 프린터', sub), btn);
      const draw = (st: { supported: boolean; installed: boolean } | null) => {
        if (!st?.supported) { sub.textContent = '데스크톱 버전에서만 사용할 수 있습니다'; btn.textContent = '추가'; btn.disabled = true; return; }
        sub.textContent = st.installed ? '인쇄 → Air PDF로 PDF를 생성하여 엽니다 (이미지 페이지는 텍스트 인식)' : '모든 프로그램에서 인쇄하여 PDF로 변환';
        btn.textContent = st.installed ? '제거…' : '추가…'; btn.disabled = false;
        btn.onclick = async () => { btn.disabled = true; const now = await this.setPrinter(!st.installed); draw(now === null ? st : { supported: true, installed: now }); };
      };
      this.platform.printer.status().then(draw, () => draw(null));
    }
    const row = (label: string, sub: string, ctl: Node) => h('label', { class: 'set-row' }, h('span', {}, label, sub ? h('small', {}, sub) : null), ctl);
    const btnRow = (label: string, sub: string, text: string, fn: () => void) => h('div', { class: 'set-row' }, h('span', {}, label, sub ? h('small', {}, sub) : null), h('button', { class: 'btn sm', type: 'button', onclick: fn }, text));
    const body = h('div', { class: 'settings' },
      h('section', { class: 'set-sec' }, h('h3', {}, '화면'),
        btnRow('테마', '밝기와 강조색', '테마 변경…', () => this.themeDialog()),
        btnRow('단축키', '확인·변경 (F1)', '단축키…', () => this.showShortcuts())),
      h('section', { class: 'set-sec' }, h('h3', {}, '이미지 → PDF'),
        row('변환 시 문서 보정·텍스트 인식 안내 표시', '“다시 표시 안 함”으로 숨긴 안내를 다시 표시합니다', sug),
        row('문서 보정 (안내를 숨긴 경우 기본값)', '원근·기울기·그림자·대비 보정', defC),
        row('텍스트 인식 OCR (안내를 숨긴 경우 기본값)', '검색·복사가 가능하도록 텍스트 레이어 추가', defO)),
      h('section', { class: 'set-sec' }, h('h3', {}, '편집'),
        row('주석 작성자 이름', '메모·형광펜 등의 주석에 기록됩니다', author)),
      hasRecent ? h('section', { class: 'set-sec' }, h('h3', {}, '최근 문서'),
        row('최근 문서 기록', '사용하지 않으면 기존 목록도 삭제됩니다', recOn),
        row('기간', '이 기간보다 오래전에 연 문서는 목록에서 제거됩니다', recDays),
        row('개수', '목록에 보관할 문서 수', recMax),
        btnRow('목록', '', '최근 문서 보기…', () => this.recentDialog())) : null,
      prnRow ? h('section', { class: 'set-sec' }, h('h3', {}, 'Windows 프린터'), prnRow) : null,
      this.platform.checkUpdate || this.platform.defaultApp ? h('section', { class: 'set-sec' }, h('h3', {}, '프로그램'),
        this.platform.checkUpdate ? row('자동으로 업데이트 확인', '프로그램 실행 시 새 버전을 확인합니다', upd) : null,
        this.platform.defaultApp ? btnRow('기본 PDF 프로그램', 'PDF 파일을 Air PDF로 열도록 설정', '지정…', () => this.makeDefault()) : null) : null);
    const r = await dialog({ title: '설정', body, wide: true, buttons: [{ label: '취소', value: false }, { label: '저장', value: true, primary: true }] });
    if (!r?.value) return;
    P.scanSuggest = sug.checked; P.scanDefault = { correct: defC.checked, ocr: defO.checked };
    P.autoUpdate = upd.checked; P.author = author.value.trim();
    if (hasRecent) { P.recent = { on: recOn.checked, days: +recDays.value, max: +recMax.value }; this.pruneRecent(); this.drawStartRecent(); }
    this.engine.call('setAuthor', [P.author || '사용자']).catch(() => {});
    this.savePrefs(); toast('설정을 저장했습니다.');
  }
  /** Air PDF 정보: 버전, 변경사항·홈페이지·후원, 업데이트 확인 */
  async about() {
    const ver = this.platform.version ? await this.platform.version().catch(() => '') : '';
    const dark = document.documentElement.getAttribute('data-theme') === 'dark' || (this.prefs.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    // 링크 줄: 누르면 정보 창을 닫고 해당 일을 한다 (단추 줄은 업데이트 확인·닫기만 — 좁은 창에서도 글자가 깨지지 않게)
    let pick: string | null = null, links!: HTMLElement;
    const link = (label: string, v: string, cls = '') => h('button', { class: 'linkbtn' + cls, type: 'button', onclick: (e: Event) => { pick = v; ((e.currentTarget as HTMLElement).closest('.modal')?.querySelector('.modal-actions .btn.primary') as HTMLElement | null)?.click(); } }, label);
    const body = h('div', { class: 'about' }, h('img', { src: dark ? 'logo-dark.png' : 'logo.png', alt: 'Air PDF' }),
      h('p', { class: 'start-slogan' }, '문서는 가볍게, 작업은 자유롭게'),
      h('p', { class: 'ver' }, ver ? `버전 ${ver}` : '웹판'),
      links = h('div', { class: 'about-links' }, link('변경사항', 'notes'), link('홈페이지', 'home'), link('GitHub', 'gh')),
      h('p', { class: 'hint' }, 'PDFium 엔진 · MIT 라이선스 · 무료'));
    // 후원 링크는 홈페이지의 설정을 받아 오는 대로 붙인다 (앱을 다시 내지 않고 링크를 바꿀 수 있게)
    let conf = DONATE;
    void this.donateConf().then(c => { conf = c; if (c.links.length && links.isConnected) links.append(link('♥ 후원하기', 'donate', ' donate')); });
    const r = await dialog({ title: 'Air PDF 정보', body, buttons: [
      ...(this.platform.checkUpdate ? [{ label: '업데이트 확인', value: 'up' }] : []),
      { label: '닫기', value: 'close', primary: true }] });
    const v = pick || r?.value;
    if (v === 'gh') this.platform.openUrl('https://github.com/Geek-ohmtech/air-pdf');
    else if (v === 'home') this.platform.openUrl(HOMEPAGE);
    else if (v === 'up') this.checkUpdate(true);
    else if (v === 'notes') this.whatsNew(null);
    else if (v === 'donate') this.donate(conf);
  }
  private donateP: Promise<typeof DONATE> | null = null;
  /** 후원 설정: 홈페이지에 올린 donate.json (없거나 연결이 안 되면 앱에 들어 있는 것) */
  private donateConf() {
    return this.donateP ||= (async () => {
      try {
        const r = await fetch(HOMEPAGE + 'donate.json', { cache: 'no-cache', signal: AbortSignal.timeout(3000) });
        const j = await r.json();
        if (Array.isArray(j?.links) && j.links.every((l: any) => typeof l?.label === 'string' && /^https:\/\//.test(l?.url))) return { message: String(j.message || DONATE.message), links: j.links };
      } catch { /* 오프라인 등 */ }
      this.donateP = null; // 다음에 다시 시도
      return DONATE;
    })();
  }
  /** 후원하기: donate.json의 링크들 */
  async donate(conf?: typeof DONATE) {
    const D = conf || await this.donateConf();
    if (!D.links.length) return;
    const body = h('div', { class: 'form' }, h('p', {}, D.message),
      h('div', { class: 'donate-links' }, ...D.links.map(l => h('button', { class: 'btn', type: 'button', onclick: () => this.platform.openUrl(l.url) }, l.label))),
      h('p', { class: 'hint' }, '클릭하면 브라우저에서 후원 페이지가 열립니다. 감사합니다.'));
    await dialog({ title: '♥ Air PDF 후원하기', body, buttons: [{ label: '닫기', value: true, primary: true }] });
  }

  /* ───────────── 화면 구성 ───────────── */
  private tb(ic: Parameters<typeof icon>[0], title: string, onclick: () => void, extra: Record<string, any> = {}) {
    return h('button', { class: 'tb', type: 'button', title, 'aria-label': title, onclick, ...extra }, icon(ic));
  }
  private buildTopbar() {
    this.pageInput = h('input', { class: 'page-input', type: 'text', inputmode: 'numeric', value: '–', 'aria-label': '페이지 번호', title: '페이지 번호 (Ctrl+G)' });
    this.pageInput.addEventListener('keydown', e => { if (e.key === 'Enter') { this.goto(parseInt(this.pageInput.value) - 1); this.view.el.focus(); } if (e.key === 'Escape') this.view.el.focus(); });
    this.pageInput.addEventListener('focus', () => this.pageInput.select());
    this.pageCount = h('span', { class: 'page-count' }, '/ –');
    this.zoomBtn = h('button', { class: 'tb zoom-btn', type: 'button', title: '배율', onclick: (e: MouseEvent) => this.zoomMenu(e) }, '100%');
    this.searchInput = h('input', { class: 'search-input', type: 'search', placeholder: '문서에서 찾기', 'aria-label': '문서에서 찾기', title: '찾기 (Ctrl+F) · 다음 Enter/F3 · 이전 Shift+Enter' });
    this.searchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); const q = this.searchInput.value.trim(); if (!q) return; if (q !== this.lastQuery) this.search(q); else this.gotoHit(this.hitIdx + (e.shiftKey ? -1 : 1)); }
      if (e.key === 'Escape') { this.clearSearch(); this.view.el.focus(); }
    });
    const optBtn = (label: string, k: 'matchCase' | 'wholeWord', title: string) => {
      const b = h('button', { class: 'opt', type: 'button', title, 'aria-pressed': 'false', onclick: () => { this.searchOpts[k] = !this.searchOpts[k]; b.setAttribute('aria-pressed', String(this.searchOpts[k])); if (this.lastQuery) this.search(this.lastQuery); } }, label);
      return b;
    };
    this.saveBtn = h('button', { class: 'tb save-btn', type: 'button', title: '저장 (Ctrl+S)', onclick: () => this.save(false), hidden: true }, icon('save'), h('span', { class: 'tb-lbl' }, '저장'));
    this.modeBtns = h('div', { class: 'mode-switch', role: 'group', 'aria-label': '모드' },
      h('button', { type: 'button', class: 'mode-b', dataset: { m: 'view' }, 'aria-pressed': 'true', title: '보기 모드 (Ctrl+E로 전환)', onclick: () => this.setMode('view') }, icon('view'), h('span', {}, '보기')),
      h('button', { type: 'button', class: 'mode-b', dataset: { m: 'edit' }, 'aria-pressed': 'false', title: '편집 모드 (Ctrl+E로 전환)', onclick: () => this.setMode('edit') }, icon('edit'), h('span', {}, '편집')));
    const inner = h('div', { class: 'tb-inner' },
      h('div', { class: 'tb-group' },
        h('span', { class: 'brand', 'data-tauri-drag-region': '' }, h('img', { class: 'brand-mark', src: 'icon-64.png', alt: '', 'data-tauri-drag-region': '', draggable: 'false' }), h('span', { class: 'brand-name', 'data-tauri-drag-region': '' }, 'Air PDF')),
        this.tb('open', '열기 (Ctrl+O)', () => this.pickAndOpen()),
        this.saveBtn),
      h('div', { class: 'tb-spacer', 'data-tauri-drag-region': '' }, this.winTitle = h('span', { class: 'win-title', 'data-tauri-drag-region': '' })),
      h('div', { class: 'search-box needs-doc' }, icon('search'), this.searchInput, optBtn('Aa', 'matchCase', '대소문자 구분'), optBtn('단어', 'wholeWord', '단어 단위')),
      h('div', { class: 'tb-group' }, this.modeBtns, h('button', { class: 'tb more-btn', type: 'button', title: '메뉴', 'aria-label': '메뉴', onclick: () => this.mainMenu() }, icon('more'))));
    // 설치판: 운영체제 제목 표시줄 대신 이 줄이 제목 표시줄이다 (빈 곳을 끌어 창 옮기기, 두 번 눌러 최대화)
    const W = this.platform.win;
    const scroll = h('div', { class: 'tb-scroll' }, inner);
    const head = h('header', { class: 'topbar' + (W ? ' titlebar' : '') }, scroll);
    hscroll(scroll, inner);
    if (W) {
      for (const el of [head, scroll, inner]) el.setAttribute('data-tauri-drag-region', '');
      const svg = (d: string) => h('span', { class: 'wc-ico', html: `<svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1">${d}</svg>` });
      const maxIco = '<rect x="0.5" y="0.5" width="9" height="9"/>', restoreIco = '<rect x="0.5" y="2.5" width="7" height="7"/><path d="M2.5 2.5V0.5h7v7h-2"/>';
      const exitFsIco = '<path d="M3.5 0.5v3h-3M6.5 0.5v3h3M3.5 9.5v-3h-3M6.5 9.5v-3h3"/>';
      // 전체 화면일 때는 최대화 단추가 '전체 화면 끝내기'가 된다
      const maxBtn = h('button', { class: 'wc', type: 'button', title: '최대화', 'aria-label': '최대화', onclick: () => this.root.classList.contains('fs') ? this.platform.toggleFullscreen() : W.toggleMaximize() }, svg(maxIco));
      const sync = () => W.isMaximized().then(m => {
        const fs = this.root.classList.contains('fs');
        maxBtn.innerHTML = ''; maxBtn.append(svg(fs ? exitFsIco : m ? restoreIco : maxIco));
        const t = fs ? '전체 화면 종료 (F11)' : m ? '이전 크기로' : '최대화'; maxBtn.title = t; maxBtn.setAttribute('aria-label', t);
        head.classList.toggle('maxed', m || fs);
      }).catch(() => {});
      this.syncWinBtns = sync;
      W.onResized(sync); sync();
      // macOS는 운영체제 신호등 단추(닫기·최소화·확대)가 왼쪽 위에 얹힌다 → 그 자리만 비워 둔다
      if (this.platform.os === 'mac') document.documentElement.classList.add('mac-lights');
      else head.append(h('div', { class: 'win-ctl' },
        h('button', { class: 'wc', type: 'button', title: '최소화', 'aria-label': '최소화', onclick: () => W.minimize() }, svg('<path d="M0 5.5h10"/>')),
        maxBtn,
        h('button', { class: 'wc close', type: 'button', title: '닫기', 'aria-label': '닫기', onclick: () => W.close() }, svg('<path d="M0.5 0.5l9 9M9.5 0.5l-9 9"/>'))));
      document.documentElement.classList.add('custom-titlebar');
    }
    return head;
  }
  /** 전체 화면: 위쪽 줄들을 숨기고, 마우스를 화면 맨 위에 대면 내려온다 */
  private syncWinBtns: () => void = () => {};
  private bindFullscreen() {
    const hot = h('div', { class: 'fs-hot', 'aria-hidden': 'true' });
    document.body.append(hot);
    let t = 0;
    // 내려와 있는 동안은 감지 띠를 꺼서 도구줄이 마우스를 받게 한다 (그래야 벗어날 때를 안다)
    const watch = (e: PointerEvent) => { if (e.clientY > this.chrome.getBoundingClientRect().bottom + 24) hide(); else clearTimeout(t); };
    const show = () => { clearTimeout(t); this.root.style.setProperty('--chrome-h', this.chrome.offsetHeight + 'px'); this.chrome.classList.add('peek'); hot.style.pointerEvents = 'none'; document.addEventListener('pointermove', watch); };
    const hide = () => { clearTimeout(t); t = window.setTimeout(() => { if (!this.chrome.matches(':hover') && !this.chrome.contains(document.activeElement) && !document.querySelector('.menu, .color-pop')) { this.chrome.classList.remove('peek'); hot.style.pointerEvents = ''; document.removeEventListener('pointermove', watch); } }, 450); };
    hot.addEventListener('pointerenter', show);
    this.chrome.addEventListener('pointerenter', show);
    this.chrome.addEventListener('pointerleave', hide);
    this.chrome.addEventListener('focusin', show);
    this.chrome.addEventListener('focusout', hide);
    this.platform.onFullscreen?.(on => { this.root.classList.toggle('fs', on); document.body.classList.toggle('fs', on); this.chrome.classList.remove('peek'); this.syncWinBtns(); if (on) toast('전체 화면 · 마우스를 화면 맨 위로 이동하면 도구 모음이 표시됩니다. F11 또는 Esc로 종료합니다.', 3200); });
  }
  /** 아래 막대 오른쪽: 페이지 이동 · 확대/축소 · 맞춤 */
  private buildStatusControls() {
    const sb = (ic: Parameters<typeof icon>[0], title: string, fn: () => void) => h('button', { class: 'sb', type: 'button', title, 'aria-label': title, onclick: fn }, icon(ic));
    return h('div', { class: 'st-ctl needs-doc' },
      h('div', { class: 'sb-group' },
        sb('prev', '이전 페이지 (PageUp)', () => this.pageStep(-1)),
        h('label', { class: 'page-box' }, this.pageInput, this.pageCount),
        sb('next', '다음 페이지 (PageDown)', () => this.pageStep(1))),
      h('span', { class: 'sb-sep' }),
      h('div', { class: 'sb-group' },
        sb('minus', '축소 (Ctrl+-)', () => this.zoomStep(-1)),
        this.zoomBtn,
        sb('plus', '확대 (Ctrl+=)', () => this.zoomStep(1)),
        sb('fit', '페이지 너비 맞춤 (Ctrl+2)', () => this.setFit('width')),
        sb('fitPage', '페이지 전체 맞춤 (Ctrl+0)', () => this.setFit('page'))));
  }
  private startRecent!: HTMLElement;
  /** 시작 화면의 최근 문서 (8개까지, 더 있으면 '모두 보기') */
  private drawStartRecent() {
    const list = this.recentList(), box = this.startRecent; if (!box) return;
    box.innerHTML = ''; box.hidden = !list.length;
    if (!list.length) return;
    box.append(h('h3', {}, '최근 문서', list.length > 8 ? h('button', { class: 'link-btn', type: 'button', onclick: () => this.recentDialog() }, `모두 보기 (${list.length})`) : null),
      ...list.slice(0, 8).map(it => this.recentRow(it)));
  }
  private recentRow(it: RecentItem, after?: () => void) {
    return h('button', { class: 'recent-item', type: 'button', title: it.path, onclick: () => { after?.(); this.openRecent(it.path); } },
      icon('open'), h('span', { class: 'recent-name' }, baseName(it.path)), h('span', { class: 'recent-path' }, it.path));
  }
  private async openRecent(path: string) {
    try { await this.openFiles([await this.platform.readPath(path)]); }
    catch {
      const r = await dialog({ title: '파일을 찾을 수 없습니다', body: h('div', {}, h('p', { class: 'recent-path' }, path), h('p', {}, '이동되었거나 삭제되었을 수 있습니다. 최근 문서 목록에서 제거하시겠습니까?')), buttons: [{ label: '유지', value: false }, { label: '목록에서 제거', value: true, primary: true }] });
      if (r?.value) { this.platform.setRecent(this.platform.recent().filter(x => x.path !== path)); this.drawStartRecent(); }
    }
  }
  private get recentPrefs() { return { on: true, days: 0, max: 20, ...this.prefs.recent }; }
  /** 설정(기간·개수)에 맞는 최근 문서 */
  recentList(): RecentItem[] {
    const R = this.recentPrefs; if (!R.on) return [];
    const since = R.days ? Date.now() - R.days * 86400000 : 0;
    const l = this.platform.recent().filter(x => x.at >= since);
    return R.max ? l.slice(0, R.max) : l;
  }
  private addRecent(path: string) { if (this.recentPrefs.on) this.platform.addRecent(path); }
  /** 설정에서 벗어난 기록은 지운다 */
  private pruneRecent() {
    const R = this.recentPrefs;
    if (!R.on) { this.platform.setRecent([]); return; }
    this.platform.setRecent(this.recentList());
  }
  /** … 메뉴 → 최근 문서: 찾기, 열기, 목록에서 빼기 */
  async recentDialog() {
    const q = h('input', { class: 'field', type: 'search', placeholder: '이름 또는 위치로 검색', 'aria-label': '최근 문서 검색' }) as HTMLInputElement;
    const list = h('div', { class: 'recent recent-all' });
    const fmt = (t: number) => { const d = new Date(t), now = new Date(); const day = 86400000; const diff = Math.floor((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / day); return diff <= 0 ? d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : diff === 1 ? '어제' : diff < 7 ? `${diff}일 전` : d.toLocaleDateString('ko-KR'); };
    let close = () => {};
    const draw = () => {
      const all = this.recentList(), k = q.value.trim().toLowerCase();
      const shown = k ? all.filter(x => x.path.toLowerCase().includes(k)) : all;
      list.innerHTML = '';
      if (!all.length) { list.append(h('p', { class: 'empty' }, this.recentPrefs.on ? '최근에 연 문서가 없습니다.' : '최근 문서 기록이 사용 중지되어 있습니다. 설정에서 사용하도록 변경할 수 있습니다.')); return; }
      if (!shown.length) { list.append(h('p', { class: 'empty' }, '일치하는 문서가 없습니다.')); return; }
      for (const it of shown) list.append(h('div', { class: 'recent-line' }, this.recentRow(it, () => close()), h('span', { class: 'recent-when' }, fmt(it.at)),
        h('button', { class: 'tb sm', type: 'button', title: '목록에서 제거', 'aria-label': baseName(it.path) + ' 목록에서 제거', onclick: () => { this.platform.setRecent(this.platform.recent().filter(x => x.path !== it.path)); draw(); this.drawStartRecent(); } }, icon('close'))));
    };
    q.addEventListener('input', draw); draw();
    const r = await dialog({ title: '최근 문서', body: h('div', { class: 'recent-dlg' }, q, list), wide: true, cls: 'recent-modal',
      onOpen: root => { close = () => (root.querySelector('.modal-actions .btn.primary') as HTMLElement)?.click(); q.focus(); },
      buttons: [{ label: '목록 모두 삭제', value: 'clear', left: true, danger: true }, { label: '설정…', value: 'set' }, { label: '닫기', value: 'close', primary: true }] });
    if (r?.value === 'clear') { const ok = await dialog({ title: '최근 문서 목록 삭제', body: '목록만 삭제되며 파일은 유지됩니다.', buttons: [{ label: '취소', value: false }, { label: '삭제', value: true, primary: true, danger: true }] }); if (ok?.value) { this.platform.setRecent([]); this.drawStartRecent(); toast('최근 문서 목록을 삭제했습니다.'); } }
    else if (r?.value === 'set') this.settings();
  }
  private buildStart() {
    return h('div', { class: 'start' },
      h('div', { class: 'start-card' },
        h('h1', { class: 'start-logo' }, h('img', { class: 'logo-light', src: 'logo.png', alt: 'Air PDF' }), h('img', { class: 'logo-dark', src: 'logo-dark.png', alt: 'Air PDF' })),
        h('p', { class: 'start-slogan' }, '문서는 가볍게, 작업은 자유롭게'),
        h('p', { class: 'start-sub' }, '빠르게 열람하고, 필요한 경우에만 편집 모드에서 수정합니다.'),
        h('div', { class: 'start-btns' }, h('button', { class: 'btn primary big', type: 'button', onclick: () => this.pickAndOpen() }, icon('open'), 'PDF 열기'),
          h('button', { class: 'btn big', type: 'button', onclick: () => import('./tools.ts').then(m => m.imagesToPdf(this)) }, icon('image'), '이미지를 PDF로 변환')),
        h('p', { class: 'start-hint' }, this.platform.kind === 'web' ? '또는 PDF 파일을 이 창으로 드래그하세요. 파일은 외부로 전송되지 않습니다.' : '또는 PDF 파일을 이 창으로 드래그하세요.'),
        this.platform.kind === 'web' ? h('p', { class: 'start-hint' }, h('a', { href: 'https://geek-ohmtech.github.io/air-pdf/#download', target: '_blank', rel: 'noopener' }, '데스크톱 버전 다운로드'), ' · ', h('a', { href: 'https://geek-ohmtech.github.io/air-pdf/#news', target: '_blank', rel: 'noopener' }, '업데이트 내역')) : null,
        this.startRecent = h('div', { class: 'recent' }),
        h('div', { class: 'start-keys' },
          ...[['Ctrl+O', '열기'], ['Ctrl+F', '찾기'], ['Ctrl+E', '보기/편집 전환'], ['Ctrl+휠', '확대'], ['F1', '단축키']].map(([k, v]) => h('span', {}, h('kbd', {}, k), ' ', v)))));
  }

  /* ───────────── 열기 / 저장 ───────────── */
  async pickAndOpen() { const files = await this.platform.pickPdfs(true); if (files.length) this.openFiles(files); }
  /** 파일마다 새 탭으로 연다. unsaved: 아직 저장 위치가 없는 사본(압축본 등) */
  async openFiles(files: OpenedFile[], unsaved = false) {
    const done = this.loading(files.length > 1 ? `문서 ${files.length}개를 여는 중…` : `“${files[0]?.name}” 여는 중…`);
    try { for (const f of files) await this.openOne(f, unsaved); }
    finally { requestAnimationFrame(done); }
  }
  /** 위쪽 로딩 바 (짧게 끝나면 보이지 않는다). 끝나면 돌려받은 함수를 부른다 */
  loading(label: string) {
    let bar = document.getElementById('load-bar');
    if (!bar) { bar = h('div', { id: 'load-bar', class: 'load-bar', role: 'progressbar', 'aria-label': '불러오는 중' }, h('i', {})); document.body.append(bar); }
    const n = +(bar.dataset.n || 0) + 1; bar.dataset.n = String(n); bar.title = label; bar.classList.add('on');
    const st = this.status.querySelector('.st-hint') as HTMLElement | null, prev = st?.textContent;
    if (st) st.textContent = label;
    let ended = false;
    return () => {
      if (ended) return; ended = true;
      const m = +(bar!.dataset.n || 1) - 1; bar!.dataset.n = String(m);
      if (m <= 0) bar!.classList.remove('on');
      if (st && st.textContent === label) { st.textContent = prev || ''; this.updateStatus(); }
    };
  }
  private async openOne(f: OpenedFile, unsaved: boolean) {
    if (f.path) { const ex = this.tabs.find(t => t.target?.path === f.path); if (ex) { await this.activate(ex); return; } }
    const t0 = performance.now();
    let pw = f.password || '', tried = false, docId = 0;
    for (;;) {
      const r = await this.engine.call<{ docId?: number; error?: string }>('open', [f.bytes, pw]);
      if (r.docId) { docId = r.docId; break; }
      if (r.error === 'password') {
        const v = await promptBox('암호로 보호된 문서', `“${f.name}” 문서를 열려면 암호를 입력하세요.`, '', { type: 'password', ok: '열기', error: tried ? '암호가 올바르지 않습니다. 다시 입력하세요.' : undefined });
        if (v === null) return;
        pw = v; tried = true; continue;
      }
      toast(r.error === 'format' ? `“${f.name}” 파일은 PDF가 아니거나 손상되었습니다.` : `“${f.name}” 파일을 열 수 없습니다.`);
      return;
    }
    const tab = await this.makeTab(docId, f.name, unsaved, unsaved ? null : f.path || f.handle ? { name: f.name, path: f.path, handle: f.handle } : null, f.bytes.length);
    if (f.path) this.addRecent(f.path);
    requestAnimationFrame(() => (window as any).__openMs = performance.now() - t0);
    if (pw && !f.password) toast('암호가 확인되었습니다. 저장 시 동일한 암호가 유지됩니다.');
    else if (tab.formType === 1) toast('입력 양식이 포함된 문서입니다. 입력란을 클릭하여 바로 입력할 수 있습니다.', 3600);
    else if (tab.formType >= 2) toast('XFA 양식은 입력을 지원하지 않습니다. 열람만 가능합니다.', 3600);
  }
  /** 엔진에 이미 있는 문서를 새 탭으로 (이미지로 만든 PDF 등) */
  async addTab(docId: number, name: string, dirty: boolean) { await this.makeTab(docId, name, dirty, null, 0); }
  private async makeTab(docId: number, name: string, dirty: boolean, target: SavedTarget | null, size: number) {
    const [info, formType] = await Promise.all([this.engine.call<DocInfo>('info', [docId]), this.engine.call<number>('formType', [docId])]);
    const tab: DocState = { id: docId, info, name, target, dirty, size, formType };
    const at = this.doc ? this.tabs.indexOf(this.doc) + 1 : this.tabs.length;
    this.tabs.splice(at, 0, tab);
    await this.activate(tab);
    if (!size) this.engine.call<Uint8Array>('save', [docId]).then(b => { tab.size = b.length; this.updateStatus(); }).catch(() => {});
    return tab;
  }
  /** 탭 바꾸기: 화면 위치·배율·편집 기록은 탭마다 따로 기억한다 */
  async activate(tab: DocState) {
    if (this.doc === tab) return;
    if (this.doc) await this.stash(this.doc); // 입력 중이던 글자를 먼저 그 문서에 넣고 바꾼다
    if (this.doc === tab) return;
    this.forms.reset();
    this.doc = tab;
    this.root.classList.remove('no-doc');
    this.start.hidden = true;
    this.view.spread = this.prefs.spread;
    this.view.fit = 'width';
    this.view.setDoc(tab.id, tab.info.pages);
    const v = tab.view;
    if (v) {
      this.view.fit = v.fit;
      if (v.fit) this.view.applyFit(false); else this.view.setZoom(v.zoom, null);
      this.view.el.scrollTop = v.top; this.view.el.scrollLeft = v.left;
      this.view.current = v.current;
    }
    this.sidebar.selected.clear();
    this.sidebar.buildThumbs();
    this.organizer.refresh();
    this.sidebar.setOutline(tab.outline || []);
    if (!tab.outline) this.engine.call<OutlineItem[]>('outline', [tab.id]).then(o => { tab.outline = o; if (this.doc === tab) this.sidebar.setOutline(o); }).catch(() => {});
    this.clearSearch();
    this.editor?.loadState(tab.editorState);
    this.renderTabs();
    this.updateTitle(); this.updateStatus(); this.onPage(this.view.current);
    this.view.el.focus();
  }
  /** 열려 있는 텍스트 편집·입력란 값을 확정한다 (저장·탭 전환·닫기 전에) */
  private async commitEdits() {
    await this.editor?.commitPending();
    await this.forms.flush();
  }
  private async stash(tab: DocState) {
    await this.commitEdits();
    tab.view = { zoom: this.view.zoom, fit: this.view.fit, top: this.view.el.scrollTop, left: this.view.el.scrollLeft, current: this.view.current };
    if (this.editor) tab.editorState = this.editor.saveState();
  }
  async closeTab(tab: DocState | null = this.doc, ask = true) {
    if (!tab) return;
    // 입력 중이던 내용을 먼저 확정해야 ‘저장하지 않은 변경사항’ 확인과 저장에 들어간다
    if (tab === this.doc) await this.commitEdits();
    if (tab.dirty && ask) {
      const r = await this.askUnsaved([tab]);
      if (r === 'cancel') return;
      if (r === 'save' && !(await this.saveTab(tab, false))) return;
    }
    const i = this.tabs.indexOf(tab);
    this.tabs.splice(i, 1);
    // 영역 삭제 되돌리기용으로 들고 있던 페이지 복사본 정리
    if (tab === this.doc && this.editor) tab.editorState = this.editor.saveState();
    this.editor?.disposeState(tab.editorState);
    this.engine.call('close', [tab.id]);
    if (tab === this.doc) {
      this.doc = null;
      const next = this.tabs[i] || this.tabs[i - 1];
      if (next) await this.activate(next);
      else {
        if (this.mode === 'edit') await this.setMode('view');
        this.forms.reset();
        this.view.setDoc(0, []);
        this.sidebar.buildThumbs(); this.sidebar.setOutline([]);
        this.root.classList.add('no-doc'); this.start.hidden = false; this.organizer.hide(); this.drawStartRecent();
        this.editor?.loadState(undefined);
        this.updateTitle(); this.updateStatus();
      }
    }
    this.renderTabs(); this.updateTitle();
  }
  async closeDoc() { await this.closeTab(); }
  cycleTab(dir: number) {
    if (this.tabs.length < 2 || !this.doc) return;
    const i = this.tabs.indexOf(this.doc);
    this.activate(this.tabs[(i + dir + this.tabs.length) % this.tabs.length]);
  }
  renderTabs() {
    const bar = this.tabbar;
    // 설치판은 탭을 끌어 다른 창으로 옮길 수 있어서 한 개여도 보인다
    this.tabbarWrap.hidden = this.tabs.length < (this.platform.tabs ? 1 : 2);
    bar.innerHTML = '';
    for (const t of this.tabs) {
      const b = h('div', { class: 'tab' + (t === this.doc ? ' on' : ''), role: 'tab', 'aria-selected': String(t === this.doc), title: t.target?.path || t.name, tabindex: '0' },
        t.info.encrypted ? icon('lock') : null,
        h('span', { class: 'tab-name' }, t.name),
        t.dirty ? h('span', { class: 'tab-dirty', title: '저장하지 않음' }, '●') : null,
        h('button', { class: 'tab-x', type: 'button', title: '닫기 (Ctrl+W)', 'aria-label': t.name + ' 닫기', onclick: (e: Event) => { e.stopPropagation(); this.closeTab(t); } }, icon('close')));
      b.addEventListener('click', () => { if (!this.tabSkipClick) this.activate(t); });
      b.addEventListener('pointerdown', e => this.tabDrag(e, t, b));
      b.addEventListener('auxclick', e => { if ((e as MouseEvent).button === 1) { e.preventDefault(); this.closeTab(t); } });
      b.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter') this.activate(t); });
      bar.append(b);
    }
    bar.append(h('button', { class: 'tab-add', type: 'button', title: '다른 PDF 열기 (Ctrl+O)', 'aria-label': '열기', onclick: () => this.pickAndOpen() }, icon('plus')));
  }
  private tabSkipClick = false;
  /**
   * 탭 끌기: 탭 막대 안에서는 순서 바꾸기.
   * 설치판에서는 창 밖에 놓으면 새 창으로 떼어 내고, 다른 Air PDF 창 위에 놓으면 그 창의 탭으로 합친다.
   */
  private tabDrag(e: PointerEvent, t: DocState, el: HTMLElement) {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.tab-x')) return;
    const sx = e.clientX, sy = e.clientY;
    let started = false, outside = false, to = -1, ghost: HTMLElement | null = null;
    el.setPointerCapture(e.pointerId);
    const tabEls = () => [...this.tabbar.querySelectorAll('.tab')] as HTMLElement[];
    const clear = () => tabEls().forEach(x => x.classList.remove('drop-before', 'drop-after'));
    const move = (ev: PointerEvent) => {
      if (!started) { if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return; started = true; el.classList.add('dragging'); ghost = h('div', { class: 'tab-ghost' }, h('span', {}, t.name), h('small', {})); document.body.append(ghost); }
      ghost!.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 14}px)`;
      const r = this.tabbarWrap.getBoundingClientRect();
      outside = !!this.platform.tabs && (ev.clientY < r.top - 40 || ev.clientY > r.bottom + 70 || ev.clientX < 0 || ev.clientX > innerWidth || ev.clientY < 0 || ev.clientY > innerHeight);
      ghost!.classList.toggle('out', outside);
      (ghost!.querySelector('small') as HTMLElement).textContent = outside ? (this.tabs.length > 1 ? '놓으면 새 창으로 분리 · 다른 창 위에 놓으면 병합' : '다른 Air PDF 창 위에 놓으면 병합') : '';
      clear(); to = -1;
      if (!outside) {
        const els = tabEls(); to = els.length;
        for (let i = 0; i < els.length; i++) { const rr = els[i].getBoundingClientRect(); if (ev.clientX < rr.left + rr.width / 2) { to = i; break; } }
        if (to < els.length) els[to].classList.add('drop-before'); else els[els.length - 1]?.classList.add('drop-after');
      }
    };
    const end = async (ev: PointerEvent) => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end);
      try { el.releasePointerCapture(ev.pointerId); } catch { /* */ }
      ghost?.remove(); el.classList.remove('dragging'); clear();
      if (!started || ev.type === 'pointercancel') return;
      this.tabSkipClick = true; setTimeout(() => this.tabSkipClick = false, 0);
      if (!outside) {
        const from = this.tabs.indexOf(t);
        if (to >= 0 && to !== from && to !== from + 1) { this.tabs.splice(from, 1); this.tabs.splice(to > from ? to - 1 : to, 0, t); this.renderTabs(); }
        return;
      }
      const T = this.platform.tabs; if (!T) return;
      try {
        const label = await T.windowAt(ev.screenX, ev.screenY);
        if (label) await this.moveTabTo(t, label);
        else if (this.tabs.length > 1) await this.moveTabTo(t, null, ev.screenX, ev.screenY);
        else toast('탭이 하나인 창은 다른 Air PDF 창 위에 놓아 병합할 수 있습니다.');
      } catch (err: any) { toast('탭을 이동할 수 없습니다: ' + (err?.message || err)); }
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  }
  /** 탭을 다른 창(label)으로, 또는 새 창(label 없음)으로 옮긴다. 편집 내용과 저장 안 함 표시도 함께 */
  private async moveTabTo(t: DocState, label: string | null, sx = 0, sy = 0) {
    const T = this.platform.tabs!;
    if (t === this.doc) await this.commitEdits();
    const bytes = await this.engine.call<Uint8Array>('save', [t.id]);
    const meta = { name: t.name, path: t.target?.path || null, dirty: t.dirty, page: t === this.doc ? this.view.current : t.view?.current || 0 };
    const id = await T.put(meta, bytes);
    if (label) await T.sendTo(label, id);
    else await T.newWindow(id, Math.max(0, sx - 160), Math.max(0, sy - 18), Math.round(innerWidth * 0.9), Math.round(innerHeight * 0.9));
    await this.closeTab(t, false);
    if (!this.tabs.length && label) this.platform.win?.close(); // 마지막 탭을 다른 창에 합쳤으면 이 창은 닫는다
  }
  /** 다른 창에서 넘어온 탭 열기 */
  async adoptTransfer(id: number) {
    const T = this.platform.tabs; if (!T) return;
    try {
      const { meta, bytes } = await T.take(id);
      await this.openOne({ name: meta.name || '문서.pdf', bytes, path: meta.path || undefined }, false);
      const d = this.doc;
      if (d) { if (meta.dirty) { d.dirty = true; this.updateTitle(); this.renderTabs(); } if (meta.page) this.goto(meta.page); }
    } catch (e: any) { toast('탭을 가져올 수 없습니다: ' + (e?.message || e)); }
  }
  /** 저장하지 않은 문서를 닫을 때: 저장하고 닫기 / 저장하지 않고 닫기 / 취소 */
  private async askUnsaved(tabs: DocState[]): Promise<'save' | 'discard' | 'cancel'> {
    const many = tabs.length > 1;
    const body = many ? h('div', { class: 'form' }, h('p', {}, '다음 문서에 저장하지 않은 편집 내용이 있습니다.'), h('ul', { class: 'unsaved-list' }, ...tabs.map(t => h('li', {}, t.name))))
      : `“${tabs[0].name}”에 저장하지 않은 편집 내용이 있습니다. 저장하시겠습니까?`;
    const r = await dialog({ title: '저장하지 않은 변경사항', body, buttons: [
      { label: '취소', value: 'cancel' as const, left: true },
      { label: '저장하지 않고 닫기', value: 'discard' as const, danger: true },
      { label: many ? '모두 저장하고 닫기' : '저장하고 닫기', value: 'save' as const, primary: true }] });
    return r?.value || 'cancel';
  }
  async save(as: boolean) { const d = this.doc; if (d) await this.saveTab(d, as); }
  /** 탭 하나 저장 (지금 보고 있지 않은 탭도). 저장했으면 true */
  async saveTab(d: DocState, as: boolean): Promise<boolean> {
    if (d === this.doc) await this.commitEdits();
    if (!as && !d.dirty && d.target) { toast('변경된 내용이 없습니다.'); return true; }
    const b = busy('저장하는 중…');
    try {
      const bytes = await this.engine.call<Uint8Array>('save', [d.id]);
      b.done();
      let ok = false;
      if (!as && d.target) ok = await this.platform.saveInPlace(d.target, bytes);
      if (!ok) {
        const suggest = as || !d.target ? d.name.replace(/\.pdf$/i, '') + (d.target ? '' : '_편집') + '.pdf' : d.name;
        const t = await this.platform.saveAs(suggest, bytes);
        if (!t) return false;
        d.target = t; d.name = t.name;
        if (t.path) this.addRecent(t.path);
      }
      d.dirty = false; d.size = bytes.length;
      this.updateTitle(); this.updateStatus(); this.renderTabs();
      toast(`저장했습니다 · ${d.name} (${fmtSize(bytes.length)})`);
      return true;
    } catch (e: any) { b.done(); toast('저장에 실패했습니다: ' + e.message); return false; }
  }
  markDirty() { if (this.doc && !this.doc.dirty) { this.doc.dirty = true; this.updateTitle(); this.renderTabs(); } this.updateStatus(); }
  updateTitle() {
    const d = this.doc;
    this.platform.setTitle(d ? `${d.dirty ? '● ' : ''}${d.name} - Air PDF` : 'Air PDF');
    if (this.winTitle) { this.winTitle.textContent = d ? d.name : ''; this.winTitle.classList.toggle('dirty', !!d?.dirty); this.winTitle.title = d ? (d.target?.path || d.name) + (d.dirty ? ' (저장하지 않음)' : '') : ''; }
    this.saveBtn.hidden = !d?.dirty;
    (window as any).__dirty = this.tabs.some(t => t.dirty);
  }
  /** 페이지 구성이 바뀐 뒤(삭제·이동·합치기) 다시 읽기 */
  async reloadPages(keepIndex?: number) {
    if (!this.doc) return;
    this.editor?.dropCaches(); // 페이지 구조가 바뀌면 페이지마다 기억한 객체 번호는 쓸 수 없다
    const info = await this.engine.call<DocInfo>('info', [this.doc.id]);
    this.doc.info = info;
    const cur = keepIndex ?? this.view.current;
    this.view.setPages(info.pages);
    this.sidebar.selected.forEach(k => { if (!info.pages.some(p => p.key === k)) this.sidebar.selected.delete(k); });
    this.sidebar.buildThumbs();
    this.organizer.refresh();
    this.view.scrollToPage(Math.min(cur, info.pages.length - 1));
    this.clearSearch();
    this.updateStatus();
  }
  refreshPage(key: number, region?: Rect) {
    this.view.invalidate(key, region);
    // 작은 그림은 화면 다시 그리기가 끝나고 손이 멈춘 뒤에 한 번만 (연달아 고칠 때 엔진을 붙잡지 않게)
    this.thumbKeys.add(key);
    clearTimeout(this.thumbTimer);
    this.thumbTimer = window.setTimeout(() => this.view.whenIdle().then(() => {
      const ks = [...this.thumbKeys]; this.thumbKeys.clear();
      for (const k of ks) this.sidebar.refreshThumb(k);
    }), 500);
  }
  private thumbKeys = new Set<number>(); private thumbTimer = 0;

  /** 편집 기능(페이지 다루기·되돌리기)을 보기 모드에서도 쓰기 위해 편집기를 불러 둔다 */
  async pageEditor(): Promise<Editor> {
    if (!this.editor) { const { Editor } = await import('./editor/editor.ts'); this.editor = new Editor(this); this.editor.loadState(this.doc?.editorState); }
    return this.editor;
  }

  /* ───────────── 모드 ───────────── */
  async setMode(m: Mode) {
    if (m === this.mode) return;
    if (m === 'edit' && !this.doc) { toast('먼저 PDF 파일을 여세요.'); return; }
    if (m === 'edit' && this.doc && (this.doc.info.permissions & 8) === 0 && this.doc.info.encrypted) {
      toast('이 문서는 작성자가 편집을 제한한 문서입니다. 편집 기능은 사용할 수 있으나, 원저작자의 허가 여부를 확인하세요.', 4200);
    }
    this.mode = m;
    this.root.classList.toggle('mode-edit', m === 'edit'); this.root.classList.toggle('mode-view', m === 'view');
    this.modeBtns.querySelectorAll('.mode-b').forEach(b => b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.m === m)));
    if (m === 'edit') {
      if (!this.editor) {
        const b = busy('편집 도구를 불러오는 중…');
        try { await this.pageEditor(); } finally { b.done(); }
      }
      this.view.clearSelection();
      this.ribbonWrap.hidden = false;
      await this.editor!.activate();
    } else {
      this.editor?.deactivate();
      this.ribbonWrap.hidden = true;
      this.view.interaction = null; this.view.decorate = null;
      this.view.el.style.cursor = '';
      this.view.refreshLinks();
    }
    this.sidebar.buildThumbs();
    requestAnimationFrame(() => { if (this.view.fit) this.view.applyFit(true); });
    this.updateStatus();
  }

  /* ───────────── 이동 / 확대 ───────────── */
  goto(i: number) {
    if (!this.doc) return;
    const n = this.doc.info.pageCount;
    if (isNaN(i)) { this.onPage(this.view.current); return; }
    this.view.scrollToPage(Math.max(0, Math.min(n - 1, i)));
  }
  /** 다음/이전 페이지. 두 페이지 보기에서는 한 줄(두 페이지)씩 넘긴다 */
  pageStep(dir: number) {
    const c = this.view.current;
    if (!this.view.spread) { this.goto(c + dir); return; }
    const n = this.doc?.info.pageCount ?? 0, base = c - (c % 2), t = base + 2 * dir;
    if (t < 0 || t >= n) { if (dir < 0 && base > 0) this.goto(0); return; }
    this.goto(t);
  }
  private onPage(i: number) {
    this.pageInput.value = this.doc ? String(i + 1) : '–';
    this.pageCount.textContent = '/ ' + (this.doc?.info.pageCount ?? '–');
    this.sidebar.markCurrent(i);
    this.updateStatus();
  }
  zoomPct() { return Math.round(this.view.zoom * 72 / 96 * 100); }
  private updateZoom() { this.zoomBtn.textContent = this.zoomPct() + '%'; this.updateStatus(); }
  zoomStep(dir: number) {
    const steps = [10, 25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500, 600];
    const p = this.zoomPct();
    const next = dir > 0 ? steps.find(s => s > p + 1) : [...steps].reverse().find(s => s < p - 1);
    if (next) this.view.setZoom(next / 100 * 96 / 72);
  }
  setFit(f: 'width' | 'page') { this.view.fit = f; this.view.applyFit(true); }
  private zoomMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const z = (p: number) => () => this.view.setZoom(p / 100 * 96 / 72);
    menu({ x: r.left, y: r.bottom + 4 }, [
      { label: '페이지 너비 맞춤', hint: 'Ctrl+2', action: () => this.setFit('width'), checked: this.view.fit === 'width' },
      { label: '페이지 전체 맞춤', hint: 'Ctrl+0', action: () => this.setFit('page'), checked: this.view.fit === 'page' },
      { label: '실제 크기', hint: 'Ctrl+1', action: z(100) }, '-',
      ...[50, 75, 100, 125, 150, 200, 300, 400].map(p => ({ label: p + '%', action: z(p), checked: !this.view.fit && this.zoomPct() === p })),
    ]);
  }
  toggleSidebar() { this.sidebar.toggle(); }
  private followLink(l: LinkInfo) {
    if (l.uri) {
      if (/^(https?|mailto):/i.test(l.uri)) this.platform.openUrl(l.uri);
      else toast('열 수 없는 링크입니다: ' + l.uri);
    } else if (l.page !== undefined) this.view.scrollToPage(l.page, l.top);
  }

  /* ───────────── 찾기 ───────────── */
  async search(q: string) {
    if (!this.doc) return;
    // 같은 검색어로 다시 찾을 때(옵션 변경 등) 이전 검색의 결과가 섞이지 않게 회차로 구분한다
    const seq = ++this.searchSeq, live = () => this.searchSeq === seq;
    this.lastQuery = q; this.hits = []; this.hitByPage = new Map(); this.hitIdx = -1;
    this.engine.call('cancelSearch');
    this.sidebar.searchStart(q);
    let jumped = false;
    const docId = this.doc.id;
    const res = await this.engine.call<{ cancelled: boolean; found: number }>('search', [docId, q, this.searchOpts], {
      progress: ({ hits, page, total }: { hits: SearchHit[]; page: number; total: number }) => {
        if (!live()) return;
        if (hits.length) {
          this.sidebar.searchAdd(hits, this.hits.length);
          this.hits.push(...hits); this.hitByPage.set(page, hits);
          if (!jumped) {
            jumped = true;
            const fromCur = this.hits.findIndex(x => x.page >= this.view.current);
            this.gotoHit(fromCur >= 0 ? fromCur : 0);
          } else this.view.setHits(this.hitByPage, this.hits[this.hitIdx] || null);
        }
        this.sidebar.searchProgress(q, this.hits.length, page, total, false);
      },
    });
    if (live() && !res.cancelled) {
      this.sidebar.searchProgress(q, this.hits.length, 0, 0, true);
      if (!this.hits.length) toast(`“${q}”에 대한 검색 결과가 없습니다.`);
    }
  }
  gotoHit(n: number) {
    if (!this.hits.length) return;
    this.hitIdx = (n + this.hits.length) % this.hits.length;
    const hit = this.hits[this.hitIdx];
    this.view.setHits(this.hitByPage, hit);
    if (hit.rects[0]) { this.view.scrollToRect(hit.page, hit.rects[0]); }
    this.sidebar.markHit(this.hitIdx);
    this.status.querySelector('.st-hint')!.textContent = `검색 결과 ${this.hitIdx + 1} / ${this.hits.length}`;
  }
  /** 편집으로 문서가 바뀌면 찾기 결과 위치가 틀려지므로 지운다 */
  staleSearch() {
    if (!this.lastQuery && !this.hits.length) return;
    const q = this.lastQuery, onSearch = this.sidebar.tab === 'search';
    this.clearSearch();
    this.sidebar.setTabVisible('search', true);
    if (onSearch) this.sidebar.show('search'); // 결과를 보고 있었다면 안내가 보이도록 검색 탭에 머문다
    this.sidebar.searchProgress(q, 0, 0, 0, true);
    (this.sidebar.panels.get('search')!.querySelector('.search-head') as HTMLElement).textContent = `문서가 변경되어 “${q}” 검색 결과를 초기화했습니다. 검색란에서 Enter 키를 누르면 다시 검색합니다.`;
    (this.sidebar.panels.get('search')!.querySelector('.search-list') as HTMLElement).innerHTML = '';
  }
  clearSearch() {
    this.engine.call('cancelSearch').catch(() => {});
    this.searchSeq++;
    this.lastQuery = ''; this.hits = []; this.hitByPage = new Map(); this.hitIdx = -1;
    this.view.setHits(this.hitByPage, null);
    this.sidebar.setTabVisible('search', false);
  }

  /* ───────────── 메뉴 / 상태 표시줄 ───────────── */
  private mainMenu() {
    const btn = this.root.querySelector('.topbar .more-btn') as HTMLElement;
    const r = btn.getBoundingClientRect();
    menu({ x: r.right - 240, y: r.bottom + 4 }, [
      { label: '열기…', icon: 'open', hint: 'Ctrl+O', action: () => this.pickAndOpen() },
      ...(this.platform.kind !== 'web' ? [{ label: '최근 문서…', icon: 'recent' as const, hint: this.shortcuts.label('recent'), action: () => this.recentDialog() }] : []),
      { label: '저장', icon: 'save', hint: 'Ctrl+S', action: () => this.save(false), disabled: !this.doc },
      { label: '다른 이름으로 저장…', icon: 'save', hint: 'Ctrl+Shift+S', action: () => this.save(true), disabled: !this.doc },
      { label: '인쇄…', icon: 'print', hint: 'Ctrl+P', action: () => this.print(), disabled: !this.doc }, '-',
      { label: '이미지를 PDF로 변환…', icon: 'image', action: () => import('./tools.ts').then(m => m.imagesToPdf(this)) },
      { label: '페이지를 이미지로 내보내기…', icon: 'extract', action: () => import('./tools.ts').then(m => m.exportImages(this)), disabled: !this.doc },
      { label: 'PDF 압축…', icon: 'compress', action: () => import('./tools.ts').then(m => m.compressPdf(this)), disabled: !this.doc },
      { label: '페이지 추출…', icon: 'extract', hint: this.shortcuts.label('extract'), action: () => import('./tools.ts').then(m => m.extractPages(this)), disabled: !this.doc },
      { label: '빈 페이지 삭제…', icon: 'trash', hint: this.shortcuts.label('blankPages'), action: () => import('./tools.ts').then(m => m.removeBlankPages(this)), disabled: !this.doc },
      { label: this.doc?.info.encrypted ? '암호 변경·해제…' : '암호 설정…', icon: 'lock', action: () => this.pageEditor().then(ed => ed.passwordDialog()), disabled: !this.doc },
      { label: 'PDF 분할…', icon: 'split', hint: this.shortcuts.label('split'), action: () => import('./tools.ts').then(m => m.splitPdf(this)), disabled: !this.doc },
      { label: 'PDF 병합…', icon: 'merge', action: () => import('./tools.ts').then(m => m.mergeFiles(this)) },
      { label: '일괄 처리…', icon: 'layers', hint: this.shortcuts.label('batch'), action: () => import('./tools.ts').then(m => m.batchProcess(this)) }, '-',
      { label: '문서 닫기', icon: 'close', hint: 'Ctrl+W', action: () => this.closeDoc(), disabled: !this.doc }, '-',
      { label: '두 페이지 보기', icon: 'spread', action: () => { this.prefs.spread = !this.prefs.spread; this.savePrefs(); this.view.setSpread(this.prefs.spread); }, checked: this.prefs.spread },
      { label: '야간 모드 (색 반전)', icon: 'moon', action: () => { this.prefs.night = !this.prefs.night; this.savePrefs(); this.view.setNight(this.prefs.night); }, checked: this.prefs.night },
      { label: '전체 화면', icon: 'full', hint: 'F11', action: () => this.platform.toggleFullscreen() },
      { label: '테마…', icon: 'theme', hint: ({ system: '시스템', light: '밝은 테마', dark: '어두운 테마' } as any)[this.prefs.theme], action: () => this.themeDialog() }, '-',
      { label: '문서 정보', icon: 'info', action: () => this.docInfo(), disabled: !this.doc },
      { label: '설정…', icon: 'settings', hint: this.shortcuts.label('settings'), action: () => this.settings() },
      { label: '단축키', icon: 'keyboard', hint: 'F1', action: () => this.showShortcuts() },
      { label: 'Air PDF 정보', icon: 'info', action: () => this.about() },
      ...(this.platform.defaultApp ? ['-' as const, { label: '기본 PDF 프로그램으로 지정…', icon: 'pin' as const, action: () => this.makeDefault() }] : []),
      ...(this.platform.checkUpdate ? [{ label: '업데이트 확인', icon: 'update' as const, action: () => this.checkUpdate(true) },] : []),
    ]);
  }
  updateStatus() {
    const d = this.doc;
    const selText = this.view.sel ? this.view.selectedText() : '';
    this.statusInfo.innerHTML = '';
    const parts: (Node | null)[] = [
      h('span', { class: 'st-mode ' + this.mode }, this.mode === 'edit' ? '편집 모드' : '보기 모드'),
      d ? null : h('span', { class: 'st-pg' }, '문서 없음'),
      d?.info.encrypted ? h('span', { class: 'st-lock', title: '암호로 보호된 문서' }, icon('lock'), '암호') : null,
      h('span', { class: 'st-hint' }, selText ? `${selText.length}자 선택됨 · Ctrl+C 복사` : (this.mode === 'edit' ? this.editor?.hint() : '') || (d ? (d.formType === 1 ? '입력란을 클릭하여 입력 · ' : '') + '텍스트를 드래그하여 선택 · 빈 공간을 드래그하여 스크롤 · Ctrl+휠 확대/축소' : '')),
      h('span', { class: 'st-sp' }),
      d && d.size ? h('span', { class: 'st-size' }, fmtSize(d.size)) : null,
    ];
    this.statusInfo.append(...parts.filter((x): x is Node => !!x));
  }
  private docInfo() {
    const d = this.doc!; const i = d.info;
    const date = (s: string) => { const m = /D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(s); return m ? `${m[1]}-${m[2] || '01'}-${m[3] || '01'} ${m[4] || '00'}:${m[5] || '00'}` : s || '—'; };
    const row = (k: string, v: string) => h('tr', {}, h('th', {}, k), h('td', {}, v || '—'));
    const p0 = i.pages[0];
    dialog({ title: '문서 정보', wide: true, body: h('table', { class: 'info-table' },
      row('파일', d.name), row('제목', i.title), row('작성자', i.author), row('주제', i.subject), row('작성 프로그램', i.creator), row('PDF 생성기', i.producer),
      row('생성일', date(i.created)), row('수정일', date(i.modified)), row('PDF 버전', i.version), row('페이지 수', String(i.pageCount)),
      row('첫 페이지 크기', p0 ? `${(p0.w / 72 * 25.4).toFixed(0)} × ${(p0.h / 72 * 25.4).toFixed(0)} mm` : ''), row('파일 크기', `${(d.size / 1048576).toFixed(2)} MB`),
      row('보안', i.encrypted ? '암호로 보호됨' : '없음')),
      buttons: [{ label: '닫기', value: true, primary: true }] });
  }
  showShortcuts() { this.shortcuts.openDialog(); }
  private contextMenu(e: MouseEvent, page: number, x: number, y: number) {
    if (this.mode === 'edit' && this.editor?.contextMenu(e, page, x, y)) return;
    const sel = this.view.selectedText();
    menu({ x: e.clientX, y: e.clientY }, [
      { label: '복사', icon: 'copy', hint: 'Ctrl+C', action: () => this.copy(), disabled: !sel },
      { label: '이 페이지의 텍스트 모두 선택', hint: 'Ctrl+A', action: () => this.view.selectAllOnPage(page) },
      { label: `“${sel.slice(0, 16)}${sel.length > 16 ? '…' : ''}” 찾기`, icon: 'search', action: () => { this.searchInput.value = sel; this.search(sel); }, disabled: !sel || sel.length > 80 }, '-',
      { label: '편집 모드로 전환', icon: 'edit', hint: 'Ctrl+E', action: () => this.setMode('edit') },
    ]);
  }
  async copy() {
    const t = this.view.selectedText(); if (!t) return;
    try { await navigator.clipboard.writeText(t); toast(`${t.length}자를 복사했습니다.`); }
    catch { const ta = h('textarea', {}, t); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('복사했습니다.'); }
  }

  /* ───────────── 인쇄 ───────────── */
  /** 인쇄: 범위·크기·품질을 고른 뒤 운영체제 인쇄 창을 연다 */
  async print() {
    const d = this.doc; if (!d) return;
    const n = d.info.pageCount;
    const old: any = this.prefs.print || {};
    const P = { fit: (old.fit || 'fit') as 'fit' | 'actual', color: (old.color || (old.mode === 'fax' ? 'bw' : 'color')) as 'color' | 'gray' | 'bw', quality: (old.quality || 'std') as 'std' | 'high' };
    const radio = (name: string, value: string, on: boolean, label: string, sub = '') => h('label', { class: 'chk' }, h('input', { type: 'radio', name, value, checked: on ? '' : undefined }), ' ', label, sub ? h('small', { class: 'hint' }, ' ' + sub) : null);
    const rangeIn = h('input', { class: 'field sm', placeholder: '예: 1-3, 5', 'aria-label': '인쇄할 페이지', style: { width: '140px' } }) as HTMLInputElement;
    const body = h('div', { class: 'form print-opts' },
      h('label', { class: 'lbl' }, '페이지'),
      h('div', { class: 'row' }, radio('pr-range', 'all', true, `전체 (${n}페이지)`), radio('pr-range', 'cur', false, `현재 페이지 (${this.view.current + 1})`),
        h('label', { class: 'chk' }, h('input', { type: 'radio', name: 'pr-range', value: 'some' }), ' 지정 ', rangeIn)),
      h('label', { class: 'lbl' }, '크기'),
      h('div', { class: 'row' }, radio('pr-fit', 'fit', P.fit === 'fit', '용지에 맞추기', '(여백 안에 페이지 전체를 맞춤)'), radio('pr-fit', 'actual', P.fit === 'actual', '실제 크기')),
      h('label', { class: 'lbl' }, '색상'),
      h('div', { class: 'row' }, radio('pr-color', 'color', P.color === 'color', '컬러'), radio('pr-color', 'gray', P.color === 'gray', '회색조'), radio('pr-color', 'bw', P.color === 'bw', '흑백')),
      h('label', { class: 'lbl' }, '품질'),
      h('div', { class: 'row' }, radio('pr-q', 'std', P.quality === 'std', '표준', '(200dpi)'), radio('pr-q', 'high', P.quality === 'high', '고품질', '(300dpi, 준비 시간이 길어짐)')),
      h('p', { class: 'hint' }, '흑백: 텍스트와 선은 선명한 검정으로, 사진과 이미지는 망점(하프톤)으로 변환하여 출력합니다. 팩스 전송이나 흑백 복사·인쇄에 적합합니다.'));
    rangeIn.addEventListener('focus', () => ((body.querySelector('input[value="some"]') as HTMLInputElement).checked = true));
    const pick = () => {
      const v = (q: string) => (body.querySelector(`input[name="${q}"]:checked`) as HTMLInputElement).value;
      return { range: v('pr-range'), fit: v('pr-fit') as 'fit' | 'actual', color: v('pr-color') as 'color' | 'gray' | 'bw', quality: v('pr-q') as 'std' | 'high', text: rangeIn.value };
    };
    const r = await dialog({ title: '인쇄', body, buttons: [{ label: '취소', value: false }, { label: '인쇄…', value: true, primary: true }], collect: pick });
    if (!r?.value) return;
    const o = r.data as ReturnType<typeof pick>;
    let pages: number[] = [];
    if (o.range === 'cur') pages = [this.view.current];
    else if (o.range === 'some') {
      pages = parseRange(o.text, n);
      if (!pages.length) { toast(rangeSyntaxOk(o.text) ? `지정한 페이지가 문서에 없습니다 (전체 ${n}페이지).` : '인쇄할 페이지를 “1-3, 5” 형식으로 입력하세요.'); return; }
    } else pages = Array.from({ length: n }, (_, i) => i);
    this.prefs.print = { fit: o.fit, color: o.color, quality: o.quality }; this.savePrefs();
    if (pages.length > 60 && !(await confirmBox('인쇄', `${pages.length}페이지를 인쇄용으로 준비합니다. 다소 시간이 걸릴 수 있습니다.`, '계속'))) return;
    const root = await this.preparePrint(pages, o);
    if (!root) return;
    const cleanup = () => { root.querySelectorAll('img').forEach(i => URL.revokeObjectURL((i as HTMLImageElement).src)); root.remove(); document.getElementById('print-page-style')?.remove(); window.removeEventListener('afterprint', cleanup); };
    window.addEventListener('afterprint', cleanup);
    window.print();
    setTimeout(cleanup, 60_000);
  }
  /** 인쇄할 그림을 만든다 (표준 200dpi / 고품질 300dpi, 컬러·회색조·흑백) */
  async preparePrint(pages: number[], o: { fit: 'fit' | 'actual'; color: 'color' | 'gray' | 'bw'; quality: 'std' | 'high' }) {
    const d = this.doc; if (!d) return null;
    document.getElementById('print-root')?.remove(); document.getElementById('print-page-style')?.remove();
    const b = busy('인쇄 준비 중…');
    const root = h('div', { id: 'print-root', class: o.fit });
    // 용지 방향은 많은 쪽을 따르고, 맞추기에서는 반대 방향 페이지를 돌려서 크게 찍는다
    const land = pages.filter(i => { const p = d.info.pages[i]; return p.w > p.h; }).length > pages.length / 2;
    try {
      for (const [k, i] of pages.entries()) {
        b.set(`인쇄 준비 중… ${k + 1}/${pages.length}페이지`);
        const p = d.info.pages[i];
        const dpi = o.quality === 'high' ? 300 : 200;
        const scale = Math.min(dpi / 72, Math.sqrt(16e6 / Math.max(1, p.w * p.h)));
        const rr: any = await this.engine.call('render', [d.id, i, scale, undefined, true, false]);
        let c = document.createElement('canvas'); c.width = rr.width; c.height = rr.height;
        const ctx = c.getContext('2d')!;
        if (rr.bitmap) { ctx.drawImage(rr.bitmap, 0, 0); rr.bitmap.close(); } else ctx.putImageData(new ImageData(rr.data, rr.width, rr.height), 0, 0);
        if (o.color === 'bw') toBW(c, scale * 72); else if (o.color === 'gray') toGray(c);
        const turn = o.fit === 'fit' && (p.w > p.h) !== land && Math.abs(p.w - p.h) > 1;
        if (turn) { const t = document.createElement('canvas'); t.width = c.height; t.height = c.width; const g = t.getContext('2d')!; g.translate(t.width, 0); g.rotate(Math.PI / 2); g.drawImage(c, 0, 0); c = t; }
        const blob: Blob = await new Promise(res => o.color === 'bw' ? c.toBlob(bb => res(bb!), 'image/png') : c.toBlob(bb => res(bb!), 'image/jpeg', 0.95));
        const [w, hh] = turn ? [p.h, p.w] : [p.w, p.h];
        const img = h('img', { src: URL.createObjectURL(blob), alt: '' }) as HTMLImageElement;
        if (o.fit === 'actual') { img.style.width = w + 'pt'; img.style.height = hh + 'pt'; }
        root.append(h('div', { class: 'pp' }, img));
      }
    } finally { b.done(); }
    const st = h('style', { id: 'print-page-style' }, `@page { size: ${land ? 'landscape' : 'portrait'}; margin: ${o.fit === 'fit' ? '5mm' : '0'}; }`);
    document.head.append(st);
    document.body.append(root);
    await Promise.all([...root.querySelectorAll('img')].map(i => (i as HTMLImageElement).decode().catch(() => {})));
    return root;
  }

  /* ───────────── 키보드 / 끌어다 놓기 ───────────── */
  private bindKeys() {
    const S = this.shortcuts;
    const doc = () => !!this.doc, edit = () => this.mode === 'edit' && !!this.doc;
    const ed = (fn: (e: Editor) => void) => () => { if (this.doc) this.pageEditor().then(fn); };
    const tools = (m: any) => import('./tools.ts').then(m);
    const noHScroll = () => doc() && this.view.el.scrollWidth <= this.view.el.clientWidth;
    S.add(
      { id: 'open', group: '파일', label: '열기', keys: ['Ctrl+O'], run: () => this.pickAndOpen(), allowTyping: true },
      { id: 'save', group: '파일', label: '저장', keys: ['Ctrl+S'], run: () => this.save(false), allowTyping: true },
      { id: 'saveAs', group: '파일', label: '다른 이름으로 저장', keys: ['Ctrl+Shift+S'], run: () => this.save(true), allowTyping: true },
      { id: 'print', group: '파일', label: '인쇄', keys: ['Ctrl+P'], run: () => this.print(), when: doc, allowTyping: true },
      { id: 'compress', group: '파일', label: 'PDF 압축', keys: ['Ctrl+Shift+M'], run: () => tools((m: any) => m.compressPdf(this)), when: doc },
      { id: 'split', group: '파일', label: 'PDF 분할', keys: ['Ctrl+Shift+D'], run: () => tools((m: any) => m.splitPdf(this)), when: doc },
      { id: 'batch', group: '파일', label: '일괄 처리 (보정·OCR·압축)', keys: ['Ctrl+Alt+B'], run: () => tools((m: any) => m.batchProcess(this)) },
      { id: 'img2pdf', group: '파일', label: '이미지를 PDF로 변환', keys: ['Ctrl+Shift+I'], run: () => tools((m: any) => m.imagesToPdf(this)) },
      { id: 'pdf2img', group: '파일', label: '페이지를 이미지로 내보내기', keys: ['Ctrl+Shift+E'], run: () => tools((m: any) => m.exportImages(this)), when: doc },
      { id: 'info', group: '파일', label: '문서 정보', keys: ['Ctrl+D'], run: () => this.docInfo(), when: doc },
      { id: 'closeTab', group: '탭', label: '탭 닫기', keys: ['Ctrl+W', 'Ctrl+F4'], run: () => this.closeDoc(), allowTyping: true },
      { id: 'nextTab', group: '탭', label: '다음 탭', keys: ['Ctrl+Tab', 'Ctrl+PageDown'], run: () => this.cycleTab(1), allowTyping: true },
      { id: 'prevTab', group: '탭', label: '이전 탭', keys: ['Ctrl+Shift+Tab', 'Ctrl+PageUp'], run: () => this.cycleTab(-1), allowTyping: true },
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({ id: 'tab' + n, group: '탭', label: n === 9 ? '마지막 탭' : `${n}번째 탭`, keys: ['Alt+' + n], run: () => { const t = n === 9 ? this.tabs[this.tabs.length - 1] : this.tabs[n - 1]; if (t) this.activate(t); } })),
      { id: 'mode', group: '보기', label: '보기 ↔ 편집 모드 전환', keys: ['Ctrl+E'], run: () => this.setMode(this.mode === 'edit' ? 'view' : 'edit'), allowTyping: true },
      { id: 'settings', group: '보기', label: '설정', keys: ['Ctrl+,'], run: () => this.settings() },
      { id: 'recent', group: '파일', label: '최근 문서', keys: ['Alt+R'], run: () => { if (this.platform.kind !== 'web') this.recentDialog(); } },
      { id: 'organizer', group: '보기', label: '페이지 구성 보기', keys: ['Ctrl+Shift+G'], run: () => this.organizer.toggle(), when: doc, allowTyping: true },
      { id: 'sidebar', group: '보기', label: '탐색 패널 표시/숨기기', keys: ['F12', 'Ctrl+Shift+B'], run: () => this.toggleSidebar(), allowTyping: true },
      { id: 'fullscreen', group: '보기', label: '전체 화면', keys: ['F11'], run: () => this.platform.toggleFullscreen(), allowTyping: true },
      { id: 'zoomIn', group: '보기', label: '확대', keys: ['Ctrl+=', 'Ctrl+Shift+='], run: () => this.zoomStep(1), when: doc },
      { id: 'zoomOut', group: '보기', label: '축소', keys: ['Ctrl+-'], run: () => this.zoomStep(-1), when: doc },
      { id: 'fitPage', group: '보기', label: '페이지 전체 맞춤', keys: ['Ctrl+0'], run: () => this.setFit('page'), when: doc },
      { id: 'actual', group: '보기', label: '실제 크기', keys: ['Ctrl+1'], run: () => this.view.setZoom(96 / 72), when: doc },
      { id: 'fitWidth', group: '보기', label: '페이지 너비 맞춤', keys: ['Ctrl+2'], run: () => this.setFit('width'), when: doc },
      { id: 'spread', group: '보기', label: '두 페이지 보기', keys: ['Ctrl+3'], run: () => { this.prefs.spread = !this.prefs.spread; this.savePrefs(); this.view.setSpread(this.prefs.spread); }, when: doc },
      { id: 'night', group: '보기', label: '야간 모드', keys: ['Ctrl+Shift+Y'], run: () => { this.prefs.night = !this.prefs.night; this.savePrefs(); this.view.setNight(this.prefs.night); } },
      { id: 'keys', group: '보기', label: '단축키 확인·변경', keys: ['F1', '?'], run: () => this.showShortcuts() },
      { id: 'nextPage', group: '이동', label: '다음 페이지', keys: ['PageDown'], run: () => this.pageStep(1), when: doc },
      { id: 'prevPage', group: '이동', label: '이전 페이지', keys: ['PageUp'], run: () => this.pageStep(-1), when: doc },
      { id: 'nextPageArrow', group: '이동', label: '다음 페이지 (→, 선택 항목이 없을 때)', keys: ['ArrowRight'], run: () => this.pageStep(1), when: noHScroll },
      { id: 'prevPageArrow', group: '이동', label: '이전 페이지 (←, 선택 항목이 없을 때)', keys: ['ArrowLeft'], run: () => this.pageStep(-1), when: noHScroll },
      { id: 'nextPageN', group: '이동', label: '다음 페이지 (보기 모드)', keys: ['N'], run: () => this.pageStep(1), when: () => doc() && this.mode === 'view' },
      { id: 'prevPageP', group: '이동', label: '이전 페이지 (보기 모드)', keys: ['P'], run: () => this.pageStep(-1), when: () => doc() && this.mode === 'view' },
      { id: 'nextPage2', group: '이동', label: '다음 페이지 (편집 모드에서도)', keys: ['Alt+ArrowDown'], run: () => this.pageStep(1), when: doc },
      { id: 'prevPage2', group: '이동', label: '이전 페이지 (편집 모드에서도)', keys: ['Alt+ArrowUp'], run: () => this.pageStep(-1), when: doc },
      { id: 'first', group: '이동', label: '첫 페이지', keys: ['Home', 'Ctrl+Home'], run: () => this.goto(0), when: doc },
      { id: 'last', group: '이동', label: '마지막 페이지', keys: ['End', 'Ctrl+End'], run: () => this.goto(this.doc!.info.pageCount - 1), when: doc },
      { id: 'goto', group: '이동', label: '페이지 번호로 이동', keys: ['Ctrl+G'], run: () => this.pageInput.focus(), when: doc, allowTyping: true },
      { id: 'down', group: '이동', label: '아래로 스크롤', keys: ['J'], run: () => { this.view.el.scrollTop += 60; }, when: () => doc() && this.mode === 'view' },
      { id: 'up', group: '이동', label: '위로 스크롤', keys: ['K'], run: () => { this.view.el.scrollTop -= 60; }, when: () => doc() && this.mode === 'view' },
      { id: 'find', group: '찾기', label: '찾기', keys: ['Ctrl+F'], run: () => { this.searchInput.focus(); this.searchInput.select(); const s = this.view.selectedText(); if (s && s.length < 80) this.searchInput.value = s; }, when: doc, allowTyping: true },
      { id: 'findNext', group: '찾기', label: '다음 찾기', keys: ['F3'], run: () => { this.hits.length ? this.gotoHit(this.hitIdx + 1) : this.searchInput.focus(); }, when: doc, allowTyping: true },
      { id: 'findPrev', group: '찾기', label: '이전 찾기', keys: ['Shift+F3'], run: () => { if (this.hits.length) this.gotoHit(this.hitIdx - 1); }, when: doc, allowTyping: true },
      { id: 'undo', group: '편집', label: '실행 취소', keys: ['Ctrl+Z'], run: ed(e => e.undo()), when: () => !!this.editor && doc() },
      { id: 'redo', group: '편집', label: '다시 실행', keys: ['Ctrl+Y', 'Ctrl+Shift+Z'], run: ed(e => e.redo()), when: () => !!this.editor && doc() },
      { id: 'bold', group: '편집', label: '굵게 (선택한 텍스트)', keys: ['Ctrl+B'], run: ed(e => e.toggleFormat('bold')), when: edit },
      { id: 'italic', group: '편집', label: '기울임 (선택한 텍스트)', keys: ['Ctrl+I'], run: ed(e => e.toggleFormat('italic')), when: edit },
      { id: 'underline', group: '편집', label: '밑줄 (선택한 텍스트)', keys: ['Ctrl+U'], run: ed(e => e.toggleFormat('underline')), when: edit },
      { id: 'copy', group: '편집', label: '선택한 텍스트 복사', keys: ['Ctrl+C'], run: () => this.copy(), when: () => !!this.view.sel },
      { id: 'selectAll', group: '편집', label: '이 페이지의 텍스트 모두 선택', keys: ['Ctrl+A'], run: () => this.view.selectAllOnPage(this.view.current), when: () => doc() && this.mode === 'view' },
      { id: 'arrangeFront', group: '편집', label: '맨 앞으로 가져오기', keys: ['Ctrl+Alt+Home'], run: ed(e => e.arrange('front')), when: edit },
      { id: 'arrangeForward', group: '편집', label: '앞으로 가져오기', keys: ['Ctrl+Alt+]'], run: ed(e => e.arrange('forward')), when: edit },
      { id: 'arrangeBackward', group: '편집', label: '뒤로 보내기', keys: ['Ctrl+Alt+['], run: ed(e => e.arrange('backward')), when: edit },
      { id: 'arrangeBack', group: '편집', label: '맨 뒤로 보내기', keys: ['Ctrl+Alt+End'], run: ed(e => e.arrange('back')), when: edit },
      { id: 'rotL', group: '페이지', label: '왼쪽으로 회전 (현재·선택한 페이지)', keys: ['Ctrl+['], run: ed(e => e.rotate(-1)), when: doc },
      { id: 'rotR', group: '페이지', label: '오른쪽으로 회전 (현재·선택한 페이지)', keys: ['Ctrl+]'], run: ed(e => e.rotate(1)), when: doc },
      { id: 'rotAll', group: '페이지', label: '모든 페이지 오른쪽으로 회전', keys: ['Ctrl+Shift+]'], run: ed(e => e.rotate(1, 'all')), when: doc },
      { id: 'blank', group: '페이지', label: '빈 페이지 삽입', keys: ['Ctrl+Shift+N'], run: ed(e => e.insertBlank()), when: doc },
      { id: 'delPage', group: '페이지', label: '페이지 삭제 (현재·선택한 페이지)', keys: ['Ctrl+Delete'], run: ed(e => e.deletePages()), when: doc },
      { id: 'merge', group: '페이지', label: '다른 PDF 삽입 (병합)', keys: ['Ctrl+Shift+O'], run: ed(e => e.mergePdf()), when: doc },
      { id: 'blankPages', group: '페이지', label: '빈 페이지 삭제', keys: [], run: () => tools((m: any) => m.removeBlankPages(this)), when: doc },
      { id: 'extract', group: '페이지', label: '페이지 추출', keys: ['Ctrl+Shift+X'], run: () => tools((m: any) => m.extractPages(this)), when: doc },
    );
    const tool = (id: string, label: string, key: string, group = '편집 도구') => ({ id: 'tool.' + id, group, label, keys: key ? key.split('|') : [], run: () => this.editor?.setTool(id as any), when: edit });
    S.add(
      tool('select', '선택', 'V|A'), tool('editText', '텍스트 편집', 'E'), tool('addText', '텍스트 추가', 'T'), tool('textbox', '텍스트 상자', 'G'),
      tool('image', '이미지', 'I'), tool('table', '표', 'B'), tool('rect', '사각형', 'R'), tool('ellipse', '원', 'O'), tool('line', '선', 'L'),
      tool('free', '자유 곡선', 'F'), tool('check', '체크 표시', 'C'), tool('mosaic', '모자이크', 'M'), tool('redact', '영역 삭제', 'X'),
      tool('aselect', '주석 선택', 'Shift+A', '주석 도구'), tool('highlight', '형광펜', 'H', '주석 도구'), tool('underline', '밑줄', 'U', '주석 도구'),
      tool('strike', '취소선', 'S', '주석 도구'), tool('note', '메모', 'N', '주석 도구'), tool('pen', '펜', 'D', '주석 도구'),
      tool('arect', '사각형 표시', 'Shift+R', '주석 도구'), tool('aellipse', '타원 표시', 'Shift+O', '주석 도구'),
    );
    document.addEventListener('keydown', e => {
      if (document.querySelector('.modal-back')) return;
      if (document.querySelector('.busy')) { e.preventDefault(); return; } // 오래 걸리는 작업 중에는 단축키를 막는다
      const t = e.target as HTMLElement;
      const typing = t.matches('input, textarea, select, [contenteditable]');
      if (!typing && this.mode === 'edit' && this.editor?.key(e)) return;
      if (S.handle(e, typing)) return;
      if (!typing && e.key === 'Escape') { if (this.root.classList.contains('fs') && !this.view.sel && !this.lastQuery) { this.platform.toggleFullscreen(); return; } this.view.clearSelection(); this.clearSearch(); }
    });
  }
  private bindDrop() {
    let depth = 0;
    const zone = h('div', { class: 'dropzone', hidden: true }, h('div', {}, icon('open'), h('span', {}, 'PDF는 새 탭으로 열고, 이미지는 PDF로 변환합니다')));
    document.body.append(zone);
    const isFiles = (e: DragEvent) => [...(e.dataTransfer?.types || [])].includes('Files');
    window.addEventListener('dragenter', e => { if (!isFiles(e)) return; depth++; zone.hidden = false; });
    window.addEventListener('dragleave', e => { if (!isFiles(e)) return; if (--depth <= 0) { depth = 0; zone.hidden = true; } });
    window.addEventListener('dragover', e => { if (isFiles(e)) e.preventDefault(); });
    window.addEventListener('airpdf-drop-done', () => { depth = 0; zone.hidden = true; document.body.classList.remove('drop-in-thumbs'); });
    // 설치판: 파일 끌어 놓기는 운영체제가 직접 알려 준다 (경로와 위치)
    this.platform.onFileDrag?.(async ev => {
      const canInsert = !!this.doc && this.doc.formType < 2;
      if (ev.type === 'over') {
        const at = canInsert ? (this.organizer.isOpen ? this.organizer.markDropAt(ev.x, ev.y) : this.sidebar.markDropAt(ev.x, ev.y)) : null;
        zone.hidden = at !== null; document.body.classList.toggle('drop-in-thumbs', at !== null);
        return;
      }
      zone.hidden = true; document.body.classList.remove('drop-in-thumbs'); this.sidebar.clearDropMarks(); this.organizer.clearMarks();
      if (ev.type !== 'drop' || !ev.paths.length) return;
      const isPdf = (p: string) => /\.pdf$/i.test(p), isImg = (p: string) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(p);
      const at = canInsert ? (this.organizer.isOpen ? (this.organizer.dropIndexAt(ev.x, ev.y) ?? this.view.pages.length) : this.sidebar.dropIndexAt(ev.x, ev.y)) : null;
      const read = async (ps: string[]) => (await Promise.all(ps.map(p => this.platform.readPath(p).catch(() => null)))).filter(Boolean) as OpenedFile[];
      const asFile = (f: OpenedFile) => new File([f.bytes as BlobPart], f.name, { type: isPdf(f.name) ? 'application/pdf' : 'image/' + (f.name.split('.').pop()!.toLowerCase().replace('jpg', 'jpeg')) });
      const pdfs = ev.paths.filter(isPdf), imgs = ev.paths.filter(isImg);
      if (!pdfs.length && !imgs.length) { toast('PDF 또는 이미지 파일만 열 수 있습니다.'); return; }
      if (at !== null) { this.sidebar.onDropFiles((await read([...pdfs, ...imgs])).map(asFile), at); return; }
      if (pdfs.length) await this.openFiles(await read(pdfs));
      else if (this.mode === 'edit' && this.doc) this.editor?.dropImages((await read(imgs)).map(asFile));
      else import('./tools.ts').then(async m => m.imagesToPdf(this, (await read(imgs)).map(asFile)));
    });
    window.addEventListener('drop', async e => {
      if (!isFiles(e)) return;
      e.preventDefault(); depth = 0; zone.hidden = true; document.body.classList.remove('drop-in-thumbs');
      const files = [...e.dataTransfer!.files];
      const pdfs = files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
      const imgs = files.filter(f => f.type.startsWith('image/'));
      if (pdfs.length) this.openFiles(await Promise.all(pdfs.map(async f => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))));
      else if (imgs.length && this.mode === 'edit' && this.doc) this.editor?.dropImages(imgs);
      else if (imgs.length) import('./tools.ts').then(m => m.imagesToPdf(this, imgs));
      else if (files.length) toast('PDF 또는 이미지 파일만 열 수 있습니다.');
    });
  }
}
export { esc, $ };

/** "1-3, 5, 8-" → 0부터 센 페이지 번호 (중복·범위 밖 빼고, 순서대로) */
export const parseRange = parsePageList;
function toGray(c: HTMLCanvasElement) {
  const g = c.getContext('2d', { willReadFrequently: true })!, im = g.getImageData(0, 0, c.width, c.height), d = im.data;
  for (let j = 0; j < d.length; j += 4) d[j] = d[j + 1] = d[j + 2] = d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114;
  g.putImageData(im, 0, 0);
}
/**
 * 흑백(팩스·흑백 복사용): 글자·선과 사진·그림을 나눠서 따로 바꾼다.
 * - 글자·선: 문턱값으로 또렷한 검정/흰색 (옅은 회색 글자도 남게 문턱을 넉넉히)
 * - 사진·그림: 밝기를 고르게 편 뒤, 45° 망점(약 55선)으로. 점이 몇 픽셀씩 뭉쳐 있어서
 *   팩스 드라이버가 해상도를 낮추거나 다시 흑백으로 바꿔도 형체가 남는다 (한 픽셀짜리 점무늬는 뭉개진다)
 * 사진 칸 판정: 작은 칸마다 중간 밝기 점이 많고 흰 바탕이 적으면 사진. 글자는 검정·흰색 위주라 중간 밝기가 적다
 */
export function toBW(c: HTMLCanvasElement, dpi: number) {
  const W = c.width, H = c.height, g = c.getContext('2d', { willReadFrequently: true })!, im = g.getImageData(0, 0, W, H), d = im.data, n = W * H;
  const v = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) v[i] = d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114;
  // 1) 칸마다 사진인지
  const B = Math.max(8, Math.round(dpi / 12)), bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  let photo = new Uint8Array(bw * bh);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    let mid = 0, light = 0, tot = 0;
    for (let y = by * B; y < Math.min(H, by * B + B); y += 2) for (let x = bx * B; x < Math.min(W, bx * B + B); x += 2) {
      const t = v[y * W + x]; tot++; if (t > 225) light++; else if (t > 45) mid++;
    }
    photo[by * bw + bx] = mid > tot * 0.45 && light < tot * 0.35 ? 1 : 0;
  }
  // 외톨이 칸은 빼고(굵은 글자 등), 사진 가장자리는 한 칸 넓힌다
  const at = (m: Uint8Array, x: number, y: number) => x >= 0 && y >= 0 && x < bw && y < bh ? m[y * bw + x] : 0;
  const clean = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    if (!photo[y * bw + x]) continue;
    let k = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) k += at(photo, x + dx, y + dy);
    if (k >= 2) clean[y * bw + x] = 1;
  }
  photo = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    let on = 0; for (let dy = -1; dy <= 1 && !on; dy++) for (let dx = -1; dx <= 1; dx++) if (at(clean, x + dx, y + dy)) { on = 1; break; }
    photo[y * bw + x] = on;
  }
  // 2) 사진 부분 밝기 범위 (2%~98%)
  const hist = new Uint32Array(256); let pn = 0;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) if (photo[((y / B) | 0) * bw + ((x / B) | 0)]) { hist[v[y * W + x]]++; pn++; }
  let lo = 0, hi = 255;
  if (pn) { let a = 0; while (lo < 254 && (a += hist[lo]) < pn * 0.02) lo++; a = 0; while (hi > lo + 1 && (a += hist[hi]) < pn * 0.02) hi--; }
  const span = Math.max(40, hi - lo);
  // 사진 부분은 가는 선·윤곽이 망점에 묻히지 않게 먼저 선명하게 (언샤프)
  if (pn) {
    const r = Math.max(1, Math.round(dpi / 150)), tmp = new Float32Array(n), bl = new Float32Array(n);
    // 가로·세로로 상자 흐림 (누적합)
    for (let y = 0; y < H; y++) { const o = y * W; let acc = 0; for (let x = 0; x < W; x++) { acc += v[o + x]; if (x > 2 * r) acc -= v[o + x - 2 * r - 1]; const c = x - r; if (c >= 0) tmp[o + c] = acc / Math.min(2 * r + 1, x + 1); } for (let c = Math.max(0, W - r); c < W; c++) tmp[o + c] = v[o + c]; }
    for (let x = 0; x < W; x++) { let acc = 0; for (let y = 0; y < H; y++) { acc += tmp[y * W + x]; if (y > 2 * r) acc -= tmp[(y - 2 * r - 1) * W + x]; const c = y - r; if (c >= 0) bl[c * W + x] = acc / Math.min(2 * r + 1, y + 1); } for (let c = Math.max(0, H - r); c < H; c++) bl[c * W + x] = tmp[c * W + x]; }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { if (!photo[((y / B) | 0) * bw + ((x / B) | 0)]) continue; const i = y * W + x; v[i] = Math.max(0, Math.min(255, v[i] + (v[i] - bl[i]) * 1.2)); }
  }
  // 3) 바꾸기
  const cell = Math.max(3, dpi / 55), k = 1 / (cell * Math.SQRT2), TAU = Math.PI * 2;
  for (let y = 0; y < H; y++) {
    const row = ((y / B) | 0) * bw;
    for (let x = 0; x < W; x++) {
      const i = y * W + x, t = v[i];
      let black: boolean;
      if (!photo[row + ((x / B) | 0)]) black = t < 165;
      else {
        // 밝기를 펴고 중간톤을 조금 밝게 (팩스 망점은 실제보다 어둡게 보인다)
        const u = Math.max(0, Math.min(1, (t - lo) / span)), dark = 1 - Math.pow(u, 0.8);
        if (dark < 0.05) black = false;
        else if (dark > 0.95) black = true;
        else {
          const a = (x + y) * k, b = (x - y) * k;
          const spot = 0.5 + 0.25 * (Math.cos(TAU * a) + Math.cos(TAU * b));
          black = dark > 1 - spot;
        }
      }
      const o = black ? 0 : 255, j = i * 4; d[j] = d[j + 1] = d[j + 2] = o; d[j + 3] = 255;
    }
  }
  g.putImageData(im, 0, 0);
  return { photoBlocks: photo.reduce((a, b) => a + b, 0), blocks: bw * bh };
}
