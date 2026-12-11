/**
 * 편집 모드 (보기 모드에서는 이 파일을 아예 불러오지 않는다)
 * 모든 결과는 PDF 안의 진짜 객체로 들어간다: 글자는 글자, 선은 선, 주석은 PDF 주석.
 */
import type { App } from '../app.ts';
import type { AnnotInfo, PageObjInfo, Rect, TextRun } from '../engine/types.ts';
import type { PageEl } from '../viewer/docview.ts';
import { busy, confirmBox, dialog, h, icon, keyText, menu, promptBox, toast, type IconName } from '../ui/dom.ts';
import { colorButton } from '../ui/color.ts';
import { builtinItems, ensureFont, fontCss, fontItem, loadSystemFonts, systemFontsLoaded } from './fontlist.ts';

type Tab = 'edit' | 'annot' | 'page' | 'tools';
type Tool = 'select' | 'editText' | 'addText' | 'textbox' | 'image' | 'sign' | 'table' | 'rect' | 'ellipse' | 'line' | 'free' | 'check' | 'redact' | 'mosaic'
  | 'aselect' | 'highlight' | 'underline' | 'strike' | 'note' | 'pen' | 'arect' | 'aellipse';
interface ObjChange { key: number; gen: number; removed: { h: number; idx: number }[]; added: { h: number; idx: number }[]; substituted: boolean; also?: number[]; bounds?: Rect | null }
/** region: 되돌리기·다시 하기 때 다시 그릴 화면 영역(한 페이지짜리일 때). noPaint: 생김새는 그대로인 변경(묶기 등) */
interface Entry { label: string; keys: number[]; undo: () => Promise<boolean | void>; redo: () => Promise<boolean | void>; structural?: boolean; dispose?: () => void; region?: Rect; noPaint?: boolean; /** 페이지 한 장을 통째로 바꾸는 작업 (모자이크·영역 삭제): 그 페이지만 다시 읽는다 */ replaces?: boolean; /** 기록할 때의 페이지 세대 (페이지가 다시 열리면 옛 객체 번호로 되돌리면 안 된다) */ gens?: Promise<number[]> }
type Sel = { kind: 'run'; page: number; key: number; run: TextRun } | { kind: 'obj'; page: number; key: number; obj: PageObjInfo } | { kind: 'annot'; page: number; key: number; annot: AnnotInfo };

const ANNOT = { TEXT: 1, SQUARE: 5, CIRCLE: 6, HIGHLIGHT: 9, UNDERLINE: 10, STRIKEOUT: 12, INK: 15 };

// 저장해 둔 서명(그림을 PNG로 기억해 다음에 바로 넣는다)
const SIGN_KEY = 'airpdf.signatures';
interface SavedSign { id: string; png: string; ar: number }
function loadSignatures(): SavedSign[] { try { const a = JSON.parse(localStorage.getItem(SIGN_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } }
function saveSignature(s: SavedSign) { try { localStorage.setItem(SIGN_KEY, JSON.stringify([s, ...loadSignatures()].slice(0, 12))); } catch { /* 용량 초과 등 */ } }
function removeSignature(id: string) { try { localStorage.setItem(SIGN_KEY, JSON.stringify(loadSignatures().filter(x => x.id !== id))); } catch { /* */ } }
const TOOLS: Record<Tool, { tab: Tab; label: string; icon: IconName; key?: string; hint: string }> = {
  select: { tab: 'edit', label: '선택', icon: 'select', key: 'v', hint: '텍스트 줄·이미지·도형을 클릭하여 선택하고 드래그하여 이동합니다. 더블클릭하면 텍스트를 편집합니다. Delete 키로 삭제합니다.' },
  editText: { tab: 'edit', label: '텍스트 편집', icon: 'editText', key: 'e', hint: '원본 텍스트 줄을 클릭하면 바로 편집할 수 있습니다. Enter 확정, Shift+Enter 줄바꿈, Esc 취소.' },
  addText: { tab: 'edit', label: '텍스트 추가', icon: 'addText', key: 't', hint: '텍스트를 삽입할 위치를 클릭하세요. 연속으로 여러 위치에 삽입할 수 있으며, Esc 키로 종료합니다(선택 도구로 전환). 삽입한 텍스트의 색·크기·글꼴은 바로 변경할 수 있습니다.' },
  textbox: { tab: 'edit', label: '텍스트 상자', icon: 'textbox', hint: '드래그하여 텍스트 상자 영역을 지정하세요. 너비에 맞춰 자동 줄바꿈되며, 더블클릭하여 편집할 수 있습니다.' },
  image: { tab: 'edit', label: '이미지', icon: 'image', key: 'i', hint: '선택한 이미지를 현재 페이지에 삽입합니다. 붙여넣기(Ctrl+V)와 드래그 앤 드롭도 지원합니다.' },
  sign: { tab: 'edit', label: '서명', icon: 'pen', hint: '서명을 작성하여 이미지로 삽입합니다.' },
  table: { tab: 'edit', label: '표', icon: 'table', key: 'b', hint: '드래그하여 표를 삽입할 영역을 지정하세요.' },
  rect: { tab: 'edit', label: '사각형', icon: 'rect', key: 'r', hint: '드래그하여 사각형을 그립니다 (PDF 도형).' },
  ellipse: { tab: 'edit', label: '원', icon: 'ellipse', hint: '드래그하여 원을 그립니다 (PDF 도형).' },
  line: { tab: 'edit', label: '선', icon: 'line', key: 'l', hint: '드래그하여 선을 그립니다 (PDF 도형).' },
  free: { tab: 'edit', label: '자유 곡선', icon: 'free', hint: '드래그하여 자유 곡선을 그립니다 (PDF 선). 선택 후 색·굵기를 변경할 수 있습니다.' },
  check: { tab: 'edit', label: '체크', icon: 'checkbox', key: 'c', hint: '확인란을 클릭하면 ✓ 표시를 삽입합니다. 확인란이 있으면 크기와 위치를 자동으로 맞춥니다. 여러 확인란에 연속으로 삽입할 수 있으며, 삽입한 표시는 드래그하여 이동하거나 삭제할 수 있습니다. (✓·✗·● 중 선택)' },
  mosaic: { tab: 'edit', label: '모자이크', icon: 'mosaic', key: 'm', hint: '드래그하여 선택한 영역을 모자이크 처리합니다. 해당 영역의 텍스트·이미지는 PDF에서 실제로 삭제됩니다 (저장 전에는 Ctrl+Z로 실행 취소 가능).' },
  redact: { tab: 'edit', label: '영역 삭제', icon: 'redact', key: 'x', hint: '드래그하여 선택한 영역의 텍스트·이미지·선을 실제로 삭제합니다 (저장 전에는 Ctrl+Z로 실행 취소 가능).' },
  aselect: { tab: 'annot', label: '주석 선택', icon: 'select', hint: '주석을 클릭하여 선택합니다. 메모는 더블클릭하여 내용을 편집합니다. Delete 키로 삭제합니다.' },
  highlight: { tab: 'annot', label: '형광펜', icon: 'highlight', key: 'h', hint: '강조할 텍스트를 드래그하여 선택하세요.' },
  underline: { tab: 'annot', label: '밑줄', icon: 'underline', key: 'u', hint: '밑줄을 표시할 텍스트를 드래그하여 선택하세요.' },
  strike: { tab: 'annot', label: '취소선', icon: 'strike', key: 's', hint: '취소선을 표시할 텍스트를 드래그하여 선택하세요.' },
  note: { tab: 'annot', label: '메모', icon: 'note', key: 'n', hint: '메모를 추가할 위치를 클릭하세요.' },
  pen: { tab: 'annot', label: '펜', icon: 'pen', key: 'd', hint: '드래그하여 자유롭게 그립니다 (PDF 잉크 주석).' },
  arect: { tab: 'annot', label: '사각형 표시', icon: 'rect', hint: '드래그하여 사각형 표시를 추가합니다 (주석).' },
  aellipse: { tab: 'annot', label: '타원 표시', icon: 'ellipse', hint: '드래그하여 타원 표시를 추가합니다 (주석).' },
};
const SVGNS = 'http://www.w3.org/2000/svg';
const svgEl = (tag: string, attrs: Record<string, any>) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v)); return e; };
const inRect = (r: Rect, x: number, y: number, pad = 0) => x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;
const SERIF = /myeongjo|myungjo|batang|times|serif|mincho|song|gungsuh|명조|바탕|궁서|garamond|georgia|cambria/i;

/** 칸마다 평균 색으로 칠한다 (모자이크). 칸 경계는 영역 왼쪽 위에 맞춘다 */
export function pixelate(g: CanvasRenderingContext2D, W: number, H: number, blk: number) {
  const img = g.getImageData(0, 0, W, H), d = img.data;
  for (let by = 0; by < H; by += blk) for (let bx = 0; bx < W; bx += blk) {
    const ex = Math.min(W, bx + blk), ey = Math.min(H, by + blk);
    let r = 0, gg = 0, b = 0, n = 0;
    for (let y = by; y < ey; y++) for (let x = bx; x < ex; x++) { const o = (y * W + x) * 4; r += d[o]; gg += d[o + 1]; b += d[o + 2]; n++; }
    r = Math.round(r / n); gg = Math.round(gg / n); b = Math.round(b / n);
    for (let y = by; y < ey; y++) for (let x = bx; x < ex; x++) { const o = (y * W + x) * 4; d[o] = r; d[o + 1] = gg; d[o + 2] = b; d[o + 3] = 255; }
  }
  g.putImageData(img, 0, 0);
}
const SHAPE_TOOLS = new Set(['textbox', 'rect', 'ellipse', 'line', 'free']);
/** 하나 넣으면 선택 도구로 돌아가는 도구 */
const CREATE_TOOLS = new Set(['textbox', 'table', 'rect', 'ellipse', 'line', 'free']);
export class Editor {
  app: App;
  tab: Tab = 'edit'; tool: Tool = 'select';
  props = { textColor: '#1a1a1a', fontSize: 12, bold: false, stroke: '#d0342c', width: 1.5, fill: '', hl: '#ffd400', opacity: 0.45, annotColor: '#d0342c', redactFill: 'white' as 'white' | 'black', mosaicSize: 8, redactWhat: 'all' as 'all' | 'text', checkKind: 'check' as 'check' | 'x' | 'fill', checkColor: '#1a1a1a',
    font: 'noto-sans', align: 'left' as 'left' | 'center' | 'right', border: '#2b59c3', tbFill: '', keepRatio: true };
  private undoS: Entry[] = []; private redoS: Entry[] = [];
  private runs = new Map<number, TextRun[] | Promise<TextRun[]>>();
  private objs = new Map<number, PageObjInfo[] | Promise<PageObjInfo[]>>();
  private annots = new Map<number, AnnotInfo[] | Promise<AnnotInfo[]>>();
  private _sel: Sel | null = null;
  /** 선택한 것. 새로 정하면 함께 선택한 것(more)은 비운다 (여러 개는 sel을 정한 뒤 more를 채운다) */
  private get sel(): Sel | null { return this._sel; }
  private set sel(v: Sel | null) { this._sel = v; this.more = []; }
  /** Shift+클릭·끌어 선택으로 함께 선택한 것 (같은 페이지, sel 제외) */
  private more: Sel[] = [];
  /** 도구 단추를 두 번 누르면 그 도구를 계속 쓴다 (아니면 하나 넣고 선택 도구로 돌아감) */
  private toolLock = false;
  private hover: { page: number; rect: Rect } | null = null;
  private drag: any = null;
  private editing: { ta: HTMLTextAreaElement; commit: (cancel?: boolean) => Promise<void>; kind?: 'run' | 'new' | 'box'; restyle?: () => void; at?: { page: number; x: number; y: number } } | null = null;
  private tableEd: HTMLElement | null = null;
  private toolBar!: HTMLElement; private propBar!: HTMLElement; private undoBtn!: HTMLButtonElement; private redoBtn!: HTMLButtonElement; private countEl!: HTMLElement;
  private annotPanel: HTMLElement | null = null;
  private warnedSub = false;
  private nudge: { key: string; t: number; accel: number } | null = null;
  private nudgeRaster = 0;
  /** 방향키 이동은 하나씩 차례로 (삭제·실행 취소와 엇갈리지 않게) */
  private nudgeQ: Promise<void> = Promise.resolve();

  constructor(app: App) {
    this.app = app;
    this.buildRibbon();
  }
  get E() { return this.app.engine; }
  get V() { return this.app.view; }
  get doc() { return this.app.doc!; }

  /* ───────────── 켜기 / 끄기 ───────────── */
  async activate() {
    // 입력 칸이 처음부터 실제 글꼴(Noto Sans 등)로 보이도록 미리 불러 둔다 (안 그러면 입력 중엔 대체 글꼴로 더 크게 보임)
    try { for (const f of ['AirNotoSans', 'AirNanumGothic', 'AirNanumMyeongjo', 'AirNanumPen']) (document as any).fonts?.load(`16px "${f}"`).catch(() => {}); } catch { /* */ }
    this.V.interaction = {
      pointerdown: (e, p, x, y) => this.down(e, p, x, y),
      pointermove: (e, p, x, y) => this.move(e, p, x, y),
      pointerup: (e, p, x, y) => this.up(e, p, x, y),
      dblclick: (e, p, x, y) => this.dbl(e, p, x, y),
      hover: (e, p, x, y) => this.hoverAt(p, x, y),
    };
    this.V.decorate = pe => this.paint(pe);
    for (const pe of this.V.live.values()) { pe.links.innerHTML = ''; this.paint(pe); }
    const prevZoom = this.prevZoom = this.V.onZoom;
    let lastZ = this.V.zoom;
    // 창 크기만 바뀌고 배율이 그대로면(화면 키보드·사이드바 열기 등) 입력 중인 텍스트를 확정하지 않는다
    this.V.onZoom = z => { prevZoom(z); if (this.editing && Math.abs(z - lastZ) > 1e-6) this.editing.commit(); lastZ = z; this.layoutTableEditor(); };
    this.app.sidebar.onMovePage = (key, to) => this.movePage(key, to);
    this.app.sidebar.onThumbMenu = (e, i) => this.thumbMenu(e, i);
    if (!this.annotPanel) this.annotPanel = this.app.sidebar.addPanel('annots', '주석', 'comments', h('div', { class: 'annot-list' }));
    this.E.call('setAuthor', [this.app.prefs.author || '사용자']);
    this.setTab(this.tab);
    this.refreshAnnotList();
  }
  private prevZoom: ((z: number) => void) | null = null;
  deactivate() {
    this.dropGhost(); this.drag = null;
    this.commitPending();
    if (this.prevZoom) { this.V.onZoom = this.prevZoom; this.prevZoom = null; }
    this.closeTableEditor();
    this.sel = null; this.hover = null;
    for (const pe of this.V.live.values()) pe.edit.innerHTML = '';
    if (this.annotPanel) { this.app.sidebar.removePanel('annots'); this.annotPanel = null; }
  }
  async onDoc() {
    this.undoS = []; this.redoS = []; this.runs.clear(); this.objs.clear(); this.annots.clear(); this.sel = null;
    this.updateUndo(); this.refreshAnnotList();
    for (const pe of this.V.live.values()) this.paint(pe);
  }
  /** 입력 중인 글자를 확정한다 (끝날 때까지 기다릴 수 있다) */
  commitPending(): Promise<void> { return this.editing ? this.editing.commit() : Promise.resolve(); }
  /** 엔진이 그 페이지를 닫았다: 기억해 둔 객체 번호를 버린다 */
  dropPage(key: number) {
    this.runs.delete(key); this.objs.delete(key); this.annots.delete(key);
    if (this.sel?.key === key) { const p = this.sel.page; this.sel = null; this.paintPage(p); this.renderProps(); }
    if (this.hover && this.V.pages[this.hover.page]?.key === key) this.hover = null;
  }
  /** 페이지 구조가 바뀌었다 (삭제·되살리기·옮기기·회전): 페이지마다 기억한 것을 모두 버린다 */
  dropCaches() {
    this.flushNudge();
    this.runs.clear(); this.objs.clear(); this.annots.clear();
    this.sel = null; this.hover = null;
    this.refreshAnnotList(); // 페이지가 지워지거나 옮겨지면 주석 목록의 페이지 번호도 바뀐다
  }
  /** 탭마다 따로 가지는 편집 상태 */
  saveState() { return { undoS: this.undoS, redoS: this.redoS, runs: this.runs, objs: this.objs, annots: this.annots }; }
  loadState(st?: any) {
    this.flushNudge(true); // 다른 탭의 페이지 번호로 다시 그리지 않게
    this.closeTableEditor();
    this.undoS = st?.undoS || []; this.redoS = st?.redoS || [];
    this.runs = st?.runs || new Map(); this.objs = st?.objs || new Map(); this.annots = st?.annots || new Map();
    this.sel = null; this.hover = null;
    this.updateUndo(); this.renderProps();
    if (this.app.mode === 'edit') { this.repaintAll(); this.refreshAnnotList(); }
  }
  /** 입력란 채우기를 허용하는 도구인가 */
  allowsForms() { return this.tool === 'select' || this.tool === 'aselect'; }
  hint() { return this.more.length ? `${this.more.length + 1}개 선택됨 · 드래그하여 함께 이동 · Shift+클릭으로 선택 추가/제외 · Delete 삭제 · Esc 선택 해제` : this.sel ? '선택됨 · 드래그하여 이동 · Shift+클릭으로 다중 선택 · 화살표 키로 1pt씩 이동 · Delete 삭제 · Esc 선택 해제' : TOOLS[this.tool]?.hint || ''; }

  /* ───────────── 리본 ───────────── */
  private buildRibbon() {
    const tabs: [Tab, string][] = [['edit', '편집'], ['annot', '주석'], ['page', '페이지'], ['tools', '도구']];
    this.toolBar = h('div', { class: 'rb-tools', role: 'toolbar' });
    this.propBar = h('div', { class: 'rb-props' });
    this.undoBtn = h('button', { class: 'tb', type: 'button', title: '실행 취소 (Ctrl+Z)', 'aria-label': '실행 취소', onclick: () => this.undo() }, icon('undo'));
    this.redoBtn = h('button', { class: 'tb', type: 'button', title: '다시 실행 (Ctrl+Y)', 'aria-label': '다시 실행', onclick: () => this.redo() }, icon('redo'));
    this.countEl = h('span', { class: 'rb-count' });
    this.app.ribbon.append(
      h('div', { class: 'rb-tabs', role: 'tablist' }, ...tabs.map(([t, l]) => h('button', { class: 'rb-tab', role: 'tab', type: 'button', dataset: { t }, onclick: () => this.setTab(t) }, l))),
      this.toolBar, this.propBar, h('div', { class: 'rb-end' }, this.countEl, this.undoBtn, this.redoBtn));
    this.updateUndo();
  }
  private toolBtn(t: Tool) {
    const d = TOOLS[t];
    const keep = CREATE_TOOLS.has(t) ? ' · 더블클릭하면 연속 사용' : '';
    const b = h('button', { class: 'rt' + (this.tool === t && this.toolLock ? ' locked' : ''), type: 'button', dataset: { tool: t }, 'aria-pressed': String(this.tool === t), title: d.label + (this.app.shortcuts.label('tool.' + t) ? ` (${this.app.shortcuts.label('tool.' + t)})` : '') + keep, onclick: () => this.setTool(t) }, icon(d.icon), h('span', {}, d.label));
    if (keep) b.addEventListener('dblclick', () => { this.setTool(t, true); toast(`“${d.label}” 도구를 연속으로 사용합니다. 종료하려면 Esc 키를 누르거나 다른 도구를 선택하세요.`); });
    return b;
  }
  private actBtn(ic: IconName, label: string, fn: (e: MouseEvent) => void, title?: string) {
    return h('button', { class: 'rt', type: 'button', title: title || label, onclick: fn }, icon(ic), h('span', {}, label));
  }
  setTab(t: Tab) {
    this.tab = t;
    this.app.ribbon.querySelectorAll('.rb-tab').forEach(b => b.setAttribute('aria-selected', String((b as HTMLElement).dataset.t === t)));
    this.toolBar.innerHTML = '';
    const sep = () => h('span', { class: 'rb-sep' });
    if (t === 'edit') {
      this.toolBar.append(this.toolBtn('select'), this.toolBtn('editText'), this.toolBtn('addText'), this.toolBtn('textbox'), sep(), this.toolBtn('image'), this.toolBtn('sign'), this.toolBtn('table'), sep(), this.toolBtn('rect'), this.toolBtn('ellipse'), this.toolBtn('line'), this.toolBtn('free'), sep(), this.toolBtn('check'), this.toolBtn('mosaic'), this.toolBtn('redact'));
      if (TOOLS[this.tool].tab !== 'edit') this.setTool('select');
    } else if (t === 'annot') {
      this.toolBar.append(this.toolBtn('aselect'), sep(), this.toolBtn('highlight'), this.toolBtn('underline'), this.toolBtn('strike'), sep(), this.toolBtn('note'), this.toolBtn('pen'), this.toolBtn('arect'), this.toolBtn('aellipse'));
      if (TOOLS[this.tool].tab !== 'annot') this.setTool('highlight');
      this.app.sidebar.show('annots');
    } else if (t === 'page') {
      this.toolBar.append(
        this.actBtn('rotL', '왼쪽 회전 ▾', (e?: any) => this.rotateMenu(e, -1), '왼쪽으로 회전: 현재·선택한·모든 페이지'), this.actBtn('rotR', '오른쪽 회전 ▾', (e?: any) => this.rotateMenu(e, 1), '오른쪽으로 회전: 현재·선택한·모든 페이지'), sep(),
        this.actBtn('pageAdd', '빈 페이지', () => this.insertBlank()), this.actBtn('image', '이미지 페이지', () => this.imagePages(), '이미지를 새 페이지로 삽입'), this.actBtn('merge', 'PDF 병합', () => this.mergePdf()), this.actBtn('extract', '페이지 추출', () => this.extract()), sep(),
        this.actBtn('up', '앞으로', () => this.shiftPages(-1)), this.actBtn('down', '뒤로', () => this.shiftPages(1)), this.actBtn('trash', '페이지 삭제', () => this.deletePages()), sep(),
        this.actBtn('grid', '페이지 구성', () => this.app.organizer.show(), '페이지를 크게 표시하여 순서 변경·삭제·삽입 (Ctrl+Shift+G)'),
        h('span', { class: 'rb-note' }, 'Ctrl·Shift+클릭으로 여러 페이지 선택 · 드래그하여 순서 변경'));
      this.app.sidebar.show('thumbs');
      this.setTool('select');
    } else {
      this.toolBar.append(
        this.actBtn('scan', '문서 보정', () => this.correctPages(), '사진·스캔 페이지의 원근·기울기·그림자·대비를 보정합니다 (선택한 페이지 또는 현재 페이지)'),
        this.actBtn('ocr', '텍스트 인식', () => this.ocrDialog(), '스캔한 페이지의 텍스트를 인식하여 검색·복사할 수 있도록 합니다 (OCR)'), sep(),
        this.actBtn('lock', '암호', () => this.passwordDialog()), sep(),
        this.actBtn('info', '문서 속성', () => this.editMeta()), this.actBtn('comments', '작성자 이름', () => this.setAuthor()));
      this.setTool('select');
    }
    this.renderProps();
  }
  setTool(t: Tool, lock = false) {
    this.flushNudge();
    if (t === 'image') { this.pickImage(); return; }
    if (t === 'sign') { this.signature(); return; }
    this.commitPending();
    this.toolLock = lock;
    if (TOOLS[t].tab !== this.tab && (this.tab === 'edit' || this.tab === 'annot')) { this.tool = t; this.setTab(TOOLS[t].tab); return; }
    this.tool = t; this.sel = null; this.more = []; this.hover = null;
    this.toolBar.querySelectorAll('.rt[data-tool]').forEach(b => { const on = (b as HTMLElement).dataset.tool === t; b.setAttribute('aria-pressed', String(on)); b.classList.toggle('locked', on && lock); });
    const cur: Record<string, string> = { select: 'default', aselect: 'default', editText: 'text', addText: 'text', textbox: 'crosshair', note: 'copy', pen: 'crosshair', free: 'crosshair', check: 'copy', highlight: 'text', underline: 'text', strike: 'text' };
    this.V.interaction!.cursor = cur[t] || 'crosshair';
    this.V.el.style.cursor = this.V.interaction!.cursor;
    this.app.root.classList.toggle('forms-ok', this.allowsForms());
    this.renderProps(); this.repaintAll(); this.app.updateStatus();
  }
  private renderProps() {
    const P = this.propBar; P.innerHTML = '';
    const t = this.tool, s = this.sel;
    const obj = s?.kind === 'obj' ? s.obj : null;
    const color = (title: string, cur: string, set: (c: string) => void, mark: 'text' | 'line' | 'fill' = 'line', none?: string, label?: string) => colorButton({ title, value: cur, onPick: set, mark, none, label: label ?? (mark === 'fill' ? '채우기' : mark === 'line' ? '선' : undefined) });
    const num = (label: string, v: number, min: number, max: number, step: number, set: (n: number) => void, unit = 'pt') => {
      const i = h('input', { type: 'number', class: 'num', value: String(Math.round(v * 10) / 10), min: String(min), max: String(max), step: String(step), 'aria-label': label });
      i.addEventListener('change', () => { const n = Math.max(min, Math.min(max, parseFloat(i.value) || v)); set(n); });
      return h('label', { class: 'prop' }, h('span', {}, label), i, h('small', {}, unit));
    };
    const boldBtn = (on: boolean, set: (b: boolean) => void) => h('button', { class: 'tg' + (on ? ' on' : ''), type: 'button', 'aria-pressed': String(on), title: '굵게 (Ctrl+B)', onclick: () => set(!on) }, h('b', {}, '가'));
    const italicBtn = (on: boolean, set: (b: boolean) => void) => h('button', { class: 'tg' + (on ? ' on' : ''), type: 'button', 'aria-pressed': String(on), title: '기울임 (Ctrl+I)', onclick: () => set(!on) }, h('i', { style: { fontStyle: 'italic' } }, '가'));
    const ulineBtn = (on: boolean, set: (b: boolean) => void) => h('button', { class: 'tg' + (on ? ' on' : ''), type: 'button', 'aria-pressed': String(on), title: '밑줄 (Ctrl+U)', onclick: () => set(!on) }, h('span', { style: { textDecoration: 'underline' } }, '가'));
    const lbl = (txt: string) => h('span', { class: 'prop-lbl' }, txt);
    if (s && this.more.length) { // 여러 개
      const all = this.allSel();
      P.append(lbl(`${all.length}개 선택됨`));
      const common = <T>(vals: T[]): T | '' => { const u = new Set(vals.map(v => String(v))); return u.size === 1 ? vals[0] : ''; };
      if (all.every(x => x.kind === 'run')) {
        const rs = all.map(x => (x as Extract<Sel, { kind: 'run' }>).run);
        const allBold = rs.every(r => r.bold), allItalic = rs.every(r => r.italic), allUline = rs.every(r => r.underline);
        const oneSize = common(rs.map(r => r.size)), oneColor = common(rs.map(r => r.color)), oneFont = common(rs.map(r => r.font));
        P.append(
          this.fontSelect((oneFont as string) || this.props.font, f => this.fontMany(f), oneFont as string),
          color('텍스트 색', oneColor as string, c => this.styleMany({ color: c }), 'text'),
          num('크기', (oneSize as number) || 12, 4, 200, 0.5, n => this.sizeMany(n)),
          boldBtn(allBold, b => this.styleMany({ bold: b })),
          italicBtn(allItalic, b => this.styleMany({ italic: b })),
          ulineBtn(allUline, b => this.underlineSel(b)));
      }
      else if (all.every(x => x.kind === 'obj' && ['shape', 'free', 'path'].includes(x.obj.type))) {
        const metas = all.map(x => (x as Extract<Sel, { kind: 'obj' }>).obj.meta || {});
        const hasFill = all.some(x => { const o = (x as Extract<Sel, { kind: 'obj' }>).obj; return o.type !== 'free' && o.meta?.kind !== 'line'; });
        const oneStroke = common(metas.map(m => m.stroke || '')), oneWidth = common(metas.map(m => m.width ?? this.props.width)), oneFill = common(metas.map(m => m.fill || ''));
        P.append(
          color('선 색', oneStroke as string, c => this.setShape({ stroke: c }), 'line'),
          num('굵기', (oneWidth as number) || this.props.width, 0.25, 30, 0.25, n => this.setShape({ width: n })));
        if (hasFill) P.append(color('채우기 색', oneFill as string, c => this.setShape({ fill: c }), 'fill', '채우기 없음'));
      }
      P.append(h('button', { class: 'btn sm', type: 'button', title: '정렬: 선택한 객체를 서로 기준으로 정렬', onclick: (e: MouseEvent) => this.alignMenu(e) }, icon('alignLeft'), '정렬 ▾'));
      P.append(h('button', { class: 'btn sm', type: 'button', title: '배치 순서', onclick: (e: MouseEvent) => this.arrangeMenu(e) }, icon('layers'), '순서 ▾'));
      if (all.length >= 2 && all.every(x => x.kind !== 'annot')) {
        const grouped = all.some(x => this.groupOf(x));
        if (grouped) P.append(h('button', { class: 'btn sm', type: 'button', title: '그룹 해제', onclick: () => this.ungroup() }, '그룹 해제'));
        else P.append(h('button', { class: 'btn sm', type: 'button', title: '함께 이동하도록 그룹화 (텍스트·도형)', onclick: () => this.group() }, '그룹화'));
      }
      P.append(h('button', { class: 'btn sm danger-ghost', type: 'button', onclick: () => this.deleteSel() }, icon('trash'), '모두 삭제'));
      return;
    }
    // 글자 (새 글자, 선택한 글자 줄, 표)
    const run = s?.kind === 'run' ? s.run : null;
    if (run || t === 'addText' || t === 'editText') {
      const cur = run ? { color: run.color, size: run.size, bold: run.bold, font: '' } : { color: this.props.textColor, size: this.props.fontSize, bold: this.props.bold, font: this.props.font };
      if (run) P.append(lbl('선택한 텍스트'));
      P.append(this.fontSelect(cur.font || this.props.font, f => this.setText('font', f), run ? run.font : ''),
        color('텍스트 색', cur.color, c => this.setText('color', c), 'text'),
        num('크기', cur.size, 4, 200, 0.5, n => this.setText('size', n)),
        boldBtn(cur.bold, b => this.setText('bold', b)));
      // 선택한 원본 글자에만 기울임·밑줄 (새로 넣는 글자는 굵게만)
      if (run) P.append(italicBtn(run.italic, b => this.setText('italic', b)), ulineBtn(run.underline, b => this.setText('underline', b)));
    } else if (obj?.type === 'textbox' || t === 'textbox') {
      const m = obj?.type === 'textbox' ? obj.meta : { font: this.props.font, color: this.props.textColor, size: this.props.fontSize, bold: this.props.bold, align: this.props.align, border: this.props.border, fill: this.props.tbFill, bw: this.props.width };
      if (obj) P.append(lbl('텍스트 상자'));
      const alignBtn = (a: 'left' | 'center' | 'right', ic: string) => h('button', { class: 'tg' + (m.align === a ? ' on' : ''), type: 'button', title: { left: '왼쪽 정렬', center: '가운데 정렬', right: '오른쪽 정렬' }[a], 'aria-pressed': String(m.align === a), onclick: () => this.setBox({ align: a }) }, ic);
      P.append(this.fontSelect(m.font || 'noto-sans', f => this.setBox({ font: f })), color('텍스트 색', m.color, c => this.setBox({ color: c }), 'text'), num('크기', m.size, 4, 120, 0.5, n => this.setBox({ size: n })), boldBtn(!!m.bold, b => this.setBox({ bold: b })),
        h('div', { class: 'seg' }, alignBtn('left', '≡'), alignBtn('center', '☰'), alignBtn('right', '≡')),
        color('테두리 색', m.border || '', c => this.setBox({ border: c }), 'line', '테두리 없음', '테두리'), color('배경색', m.fill || '', c => this.setBox({ fill: c }), 'fill', '배경 없음', '배경'));
    } else if (obj && (obj.type === 'shape' || obj.type === 'free' || obj.type === 'path')) {
      const st = obj.meta || {};
      P.append(lbl(obj.type === 'free' ? '자유 곡선' : '도형'), color('선 색', st.stroke || '', c => this.setShape({ stroke: c }), 'line', obj.type === 'shape' && st.kind !== 'line' ? '선 없음' : undefined),
        num('굵기', st.width ?? this.props.width, 0.25, 30, 0.25, n => this.setShape({ width: n })));
      if (obj.type !== 'free' && st.kind !== 'line') P.append(color('채우기 색', st.fill || '', c => this.setShape({ fill: c }), 'fill', '채우기 없음'));
    } else if (t === 'rect' || t === 'ellipse' || t === 'line' || t === 'free' || t === 'table') {
      P.append(color('선 색', this.props.stroke, c => { this.props.stroke = c; this.renderProps(); }), num('굵기', this.props.width, 0.25, 20, 0.25, n => this.props.width = n));
      if (t === 'rect' || t === 'ellipse') P.append(color('채우기 색', this.props.fill === 'same' ? this.props.stroke : this.props.fill, c => { this.props.fill = c; this.renderProps(); }, 'fill', '채우기 없음'));
      if (t === 'table') P.append(this.fontSelect(this.props.font, f => { this.props.font = f; this.renderProps(); }), num('텍스트', this.props.fontSize, 5, 48, 0.5, n => this.props.fontSize = n));
    } else if (t === 'highlight' || t === 'underline' || t === 'strike') {
      const cur = t === 'highlight' ? this.props.hl : this.props.annotColor;
      P.append(color(t === 'highlight' ? '형광펜 색' : '선 색', cur, c => { if (t === 'highlight') this.props.hl = c; else this.props.annotColor = c; this.renderProps(); }, t === 'highlight' ? 'fill' : 'line'));
      if (t === 'highlight') P.append(num('불투명도', Math.round(this.props.opacity * 100), 10, 100, 5, n => this.props.opacity = n / 100, '%'));
    } else if (t === 'pen' || t === 'arect' || t === 'aellipse' || t === 'note') {
      P.append(color('색', this.props.annotColor, c => { this.props.annotColor = c; this.renderProps(); }));
      if (t !== 'note') P.append(num('굵기', this.props.width, 0.5, 20, 0.5, n => this.props.width = n));
    } else if (t === 'check') {
      const kinds: ['check' | 'x' | 'fill', string][] = [['check', '✓'], ['x', '✗'], ['fill', '●']];
      const seg = h('div', { class: 'seg' }, ...kinds.map(([k, lab]) => h('button', { class: 'tg' + (this.props.checkKind === k ? ' on' : ''), type: 'button', 'aria-pressed': String(this.props.checkKind === k), title: k === 'check' ? '체크 표시' : k === 'x' ? 'X 표시' : '채운 원', onclick: () => { this.props.checkKind = k; this.renderProps(); } }, lab)));
      P.append(lbl('표시'), seg, color('색', this.props.checkColor, c => { this.props.checkColor = c; this.renderProps(); }, this.props.checkKind === 'fill' ? 'fill' : 'line'));
    } else if (t === 'mosaic') {
      const sizes: [number, string][] = [[5, '작게'], [8, '보통'], [14, '크게']];
      const seg = h('div', { class: 'seg' }, ...sizes.map(([n, lab]) => h('button', { class: 'tg wide' + (this.props.mosaicSize === n ? ' on' : ''), type: 'button', 'aria-pressed': String(this.props.mosaicSize === n), title: `셀 크기 ${n}pt`, onclick: () => { this.props.mosaicSize = n; this.renderProps(); } }, lab)));
      P.append(lbl('셀 크기'), seg);
    } else if (t === 'redact') {
      const what = h('select', { class: 'sel', 'aria-label': '삭제 대상' }, h('option', { value: 'all', selected: this.props.redactWhat === 'all' ? '' : undefined }, '삭제 대상: 전체 (텍스트·이미지·선)'), h('option', { value: 'text', selected: this.props.redactWhat === 'text' ? '' : undefined }, '삭제 대상: 텍스트만'));
      what.addEventListener('change', () => { this.props.redactWhat = what.value as any; this.renderProps(); });
      P.append(what);
      if (this.props.redactWhat !== 'text') {
        const sel = h('select', { class: 'sel', 'aria-label': '삭제 영역 표시' }, h('option', { value: 'white', selected: this.props.redactFill === 'white' ? '' : undefined }, '삭제 영역 표시: 흰색'), h('option', { value: 'black', selected: this.props.redactFill === 'black' ? '' : undefined }, '삭제 영역 표시: 검은 상자'));
        sel.addEventListener('change', () => this.props.redactFill = sel.value as any);
        P.append(sel);
      }
    }
    if (obj?.type === 'image') {
      const cb = h('input', { type: 'checkbox', checked: this.props.keepRatio ? '' : undefined });
      cb.addEventListener('change', () => { this.props.keepRatio = (cb as HTMLInputElement).checked; });
      P.append(lbl('이미지'), h('label', { class: 'chk', title: '모서리 핸들로 크기 조절 시 가로세로 비율 유지 (Shift 키를 누르면 반대로 동작)' }, cb, ' 비율 유지'));
    }
    if (s && s.kind !== 'annot') P.append(h('button', { class: 'btn sm', type: 'button', title: '정렬: 페이지 기준으로 정렬 (여러 개 선택 시 서로 기준)', onclick: (e: MouseEvent) => this.alignMenu(e) }, icon('alignHCenter'), '정렬 ▾'));
    if (s && s.kind !== 'annot') P.append(h('button', { class: 'btn sm', type: 'button', title: '배치 순서: 앞으로 가져오기·뒤로 보내기', onclick: (e: MouseEvent) => this.arrangeMenu(e) }, icon('layers'), '순서 ▾'));
    if (s) P.append(h('button', { class: 'btn sm danger-ghost', type: 'button', onclick: () => this.deleteSel() }, icon('trash'), '삭제'));
  }
  /** 글꼴 선택 (앱 글꼴 + 컴퓨터 글꼴) */
  private fontSelect(cur: string, set: (id: string) => void, origName = '') {
    const sel = h('select', { class: 'sel font-sel', 'aria-label': '글꼴', title: '글꼴' }) as HTMLSelectElement;
    if (origName) sel.append(h('option', { value: '', selected: '' }, `원본 글꼴 (${origName})`));
    const groups = new Map<string, HTMLElement>();
    const add = (it: { id: string; name: string; css: string; group: string }) => {
      let g = groups.get(it.group); if (!g) { g = h('optgroup', { label: it.group }); groups.set(it.group, g); sel.append(g); }
      g.append(h('option', { value: it.id, selected: !origName && it.id === cur ? '' : undefined, style: { fontFamily: it.css } }, it.name));
    };
    builtinItems().forEach(add);
    const sys = systemFontsLoaded();
    if (sys) sys.forEach(add);
    else sel.append(h('option', { value: '__load' }, '컴퓨터 글꼴 불러오기…'));
    sel.addEventListener('change', async () => {
      if (sel.value === '__load') {
        const b = busy('글꼴 목록을 불러오는 중…');
        try { const l = await loadSystemFonts(this.app); if (!l.length) toast(this.app.platform.kind === 'web' ? '이 브라우저에서는 컴퓨터 글꼴을 불러올 수 없습니다. Chrome 또는 Edge에서 권한을 허용하세요.' : '사용 가능한 글꼴이 없습니다.'); }
        finally { b.done(); }
        this.renderProps(); return;
      }
      if (!sel.value) return;
      try { await ensureFont(this.app, sel.value); set(sel.value); }
      catch (e: any) { toast('해당 글꼴을 사용할 수 없습니다: ' + e.message); }
    });
    if (this.app.platform.kind === 'desktop' && !sys) loadSystemFonts(this.app).then(() => this.renderProps()).catch(() => {});
    return sel;
  }

  /* ───────────── 선택한 것에 바로 적용 ───────────── */
  /** 글자 속성: 입력 중이면 입력 칸에, 선택한 글자 줄이 있으면 그 줄에 바로 */
  private async setText(field: 'font' | 'color' | 'size' | 'bold' | 'italic' | 'underline', v: any) {
    const map: any = { font: 'font', color: 'textColor', size: 'fontSize', bold: 'bold' };
    if (map[field]) (this.props as any)[map[field]] = v;
    if (this.editing?.kind === 'new') { this.editing.restyle?.(); this.renderProps(); this.editing.ta.focus(); return; }
    let s = this.sel;
    if (this.editing?.kind === 'run' && this.editing.at) {
      const at = this.editing.at;
      await this.editing.commit();
      const runs = await this.getRuns(at.page);
      const run = runs.find(r => inRect(r.rect, at.x, at.y, 2));
      s = run ? { kind: 'run', page: at.page, key: this.V.pages[at.page].key, run } : null;
    } else if (this.editing) await this.editing.commit();
    if (s?.kind === 'run') await this.styleRun(s.page, s.key, s.run, field, v);
    this.renderProps();
  }
  private async styleRun(page: number, key: number, run: TextRun, field: string, v: any) {
    const id = this.doc.id;
    try {
      if (field === 'color' || field === 'bold' || field === 'italic') {
        const st: any = field === 'color' ? { color: v } : field === 'bold' ? { bold: v } : { italic: v };
        const label = field === 'color' ? '텍스트 색' : field === 'bold' ? '굵게' : '기울임';
        const res = await this.E.call<{ before: any[]; also?: number[] }>('setTextStyle', [id, key, run.objs, st]);
        const region = this.grown([run.rect]);
        this.push({ label, keys: [key, ...(res.also || [])], region, undo: () => this.E.call('restoreTextStyle', [id, key, res.before]), redo: () => this.E.call('setTextStyle', [id, key, run.objs, st]) });
        for (const k of res.also || []) this.changed(k);
        this.changed(key, region);
        await this.reselectRun(page, run.objs[0]);
      } else if (field === 'underline') {
        const ch = await this.E.call<ObjChange>('underlineObjs', [id, key, run.objs, v]);
        this.objEntry(v ? '밑줄' : '밑줄 제거', ch);
        await this.reselectRun(page, run.objs[0]);
      } else if (field === 'size') {
        const f = v / run.size; if (Math.abs(f - 1) < 0.001) return;
        const gen = await this.E.call<number>('pageGen', [id, key]), about = { ...run.origin };
        const tr: any = await this.E.call('transformObjs', [id, key, gen, run.objs, 0, 0, f, about]);
        const region = tr?.also?.length ? undefined : tr?.bounds || undefined;
        this.push({ label: '텍스트 크기', keys: [key], region, undo: () => this.E.call('transformObjs', [id, key, gen, run.objs, 0, 0, 1 / f, about]), redo: () => this.E.call('transformObjs', [id, key, gen, run.objs, 0, 0, f, about]) });
        for (const k of tr?.also || []) this.changed(k);
        this.changed(key, region);
        await this.reselectRun(page, run.objs[0]);
      } else if (field === 'font') {
        const ch = await this.E.call<ObjChange>('editRun', [id, key, run.objs, run.text, { font: v }]);
        this.objEntry('글꼴 변경', ch);
        await this.reselectRun(page, ch.added[0]?.h);
      }
    } catch (e: any) { toast('변경에 실패했습니다: ' + e.message); }
  }
  /** 하나 넣은 뒤: 선택 도구로 돌아가 방금 넣은 것을 선택해 둔다 (도구를 고정했으면 그대로) */
  private async afterCreate(page: number, h0: number | undefined, kind: 'obj' | 'run' = 'obj') {
    if (!this.toolLock && this.tool !== 'select' && this.tool !== 'addText' && TOOLS[this.tool].tab === 'edit') this.setTool('select');
    if (kind === 'run') await this.reselectRun(page, h0); else await this.reselectObj(page, h0);
  }
  private async reselectRun(page: number, h0?: number) {
    if (!h0) return;
    const runs = await this.getRuns(page);
    const r = runs.find(x => x.objs.includes(h0));
    if (r) { this.sel = { kind: 'run', page, key: this.V.pages[page].key, run: r }; this.paintPage(page); this.renderProps(); this.app.updateStatus(); }
  }
  private async reselectObj(page: number, h0?: number) {
    if (!h0) return;
    const objs = await this.getObjs(page);
    const o = objs.find(x => (x.objs || [x.h]).includes(h0));
    if (o) { this.sel = { kind: 'obj', page, key: this.V.pages[page].key, obj: o }; this.paintPage(page); this.renderProps(); this.app.updateStatus(); }
  }
  /** 여러 글자 줄의 색·굵기를 한 번에 */
  private async styleMany(st: { color?: string; bold?: boolean; italic?: boolean }) {
    const s = this.sel; if (!s) return;
    // 같은 페이지의 글자 줄만 한꺼번에 (다른 페이지에 걸친 선택은 기준 쪽만)
    const id = this.doc.id, key = s.key;
    const keep = this.allSel().filter(q => q.kind === 'run' && q.page === s.page);
    const objs = keep.flatMap(q => (q as Extract<Sel, { kind: 'run' }>).run.objs);
    if (!objs.length) return;
    const label = st.color ? '텍스트 색' : st.italic !== undefined ? '기울임' : '굵게';
    try {
      const res = await this.E.call<{ before: any[]; also?: number[] }>('setTextStyle', [id, key, objs, st]);
      const region = this.grown(keep.map(q => (q as Extract<Sel, { kind: 'run' }>).run.rect));
      this.push({ label, keys: [key, ...(res.also || [])], region, undo: () => this.E.call('restoreTextStyle', [id, key, res.before]), redo: () => this.E.call('setTextStyle', [id, key, objs, st]) });
      for (const k of res.also || []) this.changed(k);
      this.changed(key, region);
      await this.reselectRuns(s.page, keep.map(q => (q as Extract<Sel, { kind: 'run' }>).run.objs[0]));
    } catch (e: any) { toast('변경에 실패했습니다: ' + e.message); }
  }
  /** 고른 글자 줄들을 첫 글자 손잡이로 다시 찾아 선택을 되살린다 */
  private async reselectRuns(page: number, firstObjs: number[]) {
    const runs = await this.getRuns(page);
    const key = this.V.pages[page].key;
    const all = firstObjs.map(h0 => runs.find(r => r.objs.includes(h0))).filter(Boolean).map(run => ({ kind: 'run', page, key, run } as Sel));
    this.sel = all[0] || null; this.more = all.slice(1); this.paintPage(page); this.renderProps(); this.app.updateStatus();
  }
  /** 여러 글자 줄의 글꼴을 한꺼번에 바꾼다 */
  private async fontMany(font: string) {
    const s = this.sel; if (!s) return;
    const id = this.doc.id;
    const targets = this.allSel().filter(q => q.kind === 'run' && q.page === s.page) as Extract<Sel, { kind: 'run' }>[];
    const firsts: number[] = [];
    try {
      const entries: { undo: () => any; redo: () => any }[] = []; const keys = new Set<number>(); const spans: (Rect | null | undefined)[] = [];
      for (const q of targets) {
        const ch = await this.E.call<ObjChange>('editRun', [id, q.key, q.run.objs, q.run.text, { font }]);
        keys.add(ch.key); for (const k of ch.also || []) keys.add(k);
        spans.push(ch.also?.length ? null : ch.bounds);
        firsts.push(ch.added[0]?.h ?? q.run.objs[0]);
        entries.push({
          undo: async () => { await this.E.call('detach', [id, ch.key, ch.gen, ch.added]); await this.E.call('attach', [id, ch.key, ch.gen, ch.removed]); },
          redo: async () => { await this.E.call('detach', [id, ch.key, ch.gen, ch.removed]); await this.E.call('attach', [id, ch.key, ch.gen, ch.added]); },
        });
      }
      if (!entries.length) return;
      const region = keys.size === 1 ? this.knownUnion(spans) : undefined;
      this.pushGroup('글꼴 변경', [...keys], entries, region);
      for (const k of keys) this.changed(k, region);
      await this.reselectRuns(s.page, firsts);
    } catch (e: any) { toast('변경에 실패했습니다: ' + e.message); }
  }
  /** 여러 글자 줄의 크기를 한꺼번에 (각 줄을 제 기준점으로 확대·축소) */
  private async sizeMany(v: number) {
    const s = this.sel; if (!s) return;
    const id = this.doc.id;
    const targets = this.allSel().filter(q => q.kind === 'run' && q.page === s.page) as Extract<Sel, { kind: 'run' }>[];
    try {
      const entries: { undo: () => any; redo: () => any }[] = []; const keys = new Set<number>(); const spans: (Rect | null | undefined)[] = []; const firsts: number[] = [];
      for (const q of targets) {
        firsts.push(q.run.objs[0]);
        const f = v / q.run.size; if (Math.abs(f - 1) < 0.001) continue;
        const gen = await this.E.call<number>('pageGen', [id, q.key]), about = { ...q.run.origin }, objs = q.run.objs;
        const tr: any = await this.E.call('transformObjs', [id, q.key, gen, objs, 0, 0, f, about]);
        keys.add(q.key); for (const k of tr?.also || []) keys.add(k);
        spans.push(tr?.also?.length ? null : tr?.bounds);
        entries.push({
          undo: () => this.E.call('transformObjs', [id, q.key, gen, objs, 0, 0, 1 / f, about]),
          redo: () => this.E.call('transformObjs', [id, q.key, gen, objs, 0, 0, f, about]),
        });
      }
      if (!entries.length) return;
      const region = keys.size === 1 ? this.knownUnion(spans) : undefined;
      this.pushGroup('텍스트 크기', [...keys], entries, region);
      for (const k of keys) this.changed(k, region);
      await this.reselectRuns(s.page, firsts);
    } catch (e: any) { toast('변경에 실패했습니다: ' + e.message); }
  }
  /** 여러 되돌리기 동작을 한 건으로 묶는다 */
  private pushGroup(label: string, keys: number[], entries: { undo: () => any; redo: () => any }[], region?: Rect) {
    this.push({
      label, keys: [...new Set(keys)], region,
      undo: async () => { let ok = true; for (let i = entries.length - 1; i >= 0; i--) if (await entries[i].undo() === false) ok = false; return ok; },
      redo: async () => { let ok = true; for (const e of entries) if (await e.redo() === false) ok = false; return ok; },
    });
  }
  /** 고른 글자 줄 모두에 밑줄을 넣거나 지운다 */
  private async underlineSel(on: boolean) {
    const s = this.sel; if (!s) return;
    const id = this.doc.id;
    const targets = this.allSel().filter(q => q.kind === 'run' && q.page === s.page) as Extract<Sel, { kind: 'run' }>[];
    try {
      const entries: { undo: () => any; redo: () => any }[] = []; const keys = new Set<number>(); const spans: (Rect | null | undefined)[] = []; const firsts: number[] = [];
      for (const q of targets) {
        firsts.push(q.run.objs[0]);
        const ch = await this.E.call<ObjChange>('underlineObjs', [id, q.key, q.run.objs, on]);
        if (!ch.added.length && !ch.removed.length) continue;
        keys.add(ch.key); spans.push(ch.bounds);
        entries.push({
          undo: async () => { await this.E.call('detach', [id, ch.key, ch.gen, ch.added]); await this.E.call('attach', [id, ch.key, ch.gen, ch.removed]); },
          redo: async () => { await this.E.call('detach', [id, ch.key, ch.gen, ch.removed]); await this.E.call('attach', [id, ch.key, ch.gen, ch.added]); },
        });
      }
      if (!entries.length) return;
      const region = keys.size === 1 ? this.knownUnion(spans) : undefined;
      this.pushGroup(on ? '밑줄' : '밑줄 제거', [...keys], entries, region);
      for (const k of keys) this.changed(k, region);
      await this.reselectRuns(s.page, firsts);
    } catch (e: any) { toast('변경에 실패했습니다: ' + e.message); }
  }
  /** 단축키(Ctrl+B/I/U)로 굵게·기울임·밑줄을 켜고 끈다 */
  async toggleFormat(kind: 'bold' | 'italic' | 'underline') {
    const runs = this.allSel().filter(q => q.kind === 'run') as Extract<Sel, { kind: 'run' }>[];
    if (!runs.length) {
      if (this.editing?.kind === 'new' && kind === 'bold') { this.setText('bold', !this.props.bold); }
      return;
    }
    const want = !runs.every(q => q.run[kind]);
    if (kind === 'underline') { await this.underlineSel(want); return; }
    if (this.more.length) { await this.styleMany(kind === 'bold' ? { bold: want } : { italic: want }); return; }
    await this.styleRun(this.sel!.page, this.sel!.key, runs[0].run, kind, want);
    this.renderProps();
  }
  /** 도형·자유선 선 색·굵기·채우기 */
  private async setShape(st: { stroke?: string; width?: number; fill?: string }) {
    const s = this.sel; if (s?.kind !== 'obj') return;
    const multi = this.more.length > 0;
    // 다중 선택을 그대로 유지하려고 각 도형의 대표 손잡이를 미리 기억해 둔다
    const firsts = this.allSel().filter(q => q.kind === 'obj' && q.page === s.page).map(q => { const o = (q as Extract<Sel, { kind: 'obj' }>).obj; return (o.objs || [o.h])[0]; });
    const id = this.doc.id, key = s.key, objs = multi ? this.selObjs() : s.obj.objs || [s.obj.h];
    const before = await this.E.call<any[]>('setShapeStyle', [id, key, objs, st]);
    // 선이 굵어지면 바깥으로 번지므로 새 굵기만큼 넉넉히
    const grow = Math.max(4, (st.width ?? this.props.width ?? 1) + 3);
    const region = this.unionRect(this.allSel().filter(q => q.kind === 'obj' && q.page === s.page).map(q => { const r = this.rectOf(q); return { x: r.x - grow, y: r.y - grow, w: r.w + grow * 2, h: r.h + grow * 2 }; }));
    this.push({ label: '도형 모양', keys: [key], region, undo: () => this.E.call('restoreShapeStyle', [id, key, before]), redo: () => this.E.call('setShapeStyle', [id, key, objs, st]) });
    if (st.stroke !== undefined) this.props.stroke = st.stroke || this.props.stroke;
    if (st.width !== undefined) this.props.width = st.width;
    this.changed(key, region);
    if (multi) await this.reselectObjs(s.page, firsts); else await this.reselectObj(s.page, objs[0]);
  }
  /** 묶음(그룹)에 든 객체를 고르면 같은 묶음 전체를 함께 고른다 */
  /** 고른 것(도형·글자)의 묶음 번호 */
  private groupOf(s: Sel): number { return s.kind === 'obj' ? (s.obj.meta?.g || 0) : s.kind === 'run' ? (s.run.g || 0) : 0; }
  /** 고른 것이 묶여 있으면 같은 묶음의 글자·도형을 함께 선택에 더한다 */
  private expandGroup(s: Sel) {
    const g = this.groupOf(s); if (!g) return;
    const key = this.V.pages[s.page].key;
    const objs = this.now(this.objs, s.page) || [];
    const runs = this.now(this.runs, s.page) || [];
    const mates: Sel[] = [
      ...objs.filter(o => o.meta?.g === g && !(s.kind === 'obj' && o === s.obj)).map(o => ({ kind: 'obj', page: s.page, key, obj: o } as Sel)),
      ...runs.filter(r => r.g === g && !(s.kind === 'run' && r.objs[0] === s.run.objs[0])).map(r => ({ kind: 'run', page: s.page, key, run: r } as Sel)),
    ];
    if (mates.length) this.more = mates;
  }
  /** 묶기/풀기 대상: 같은 페이지의 도형·글자 선택 (대표 손잡이로 추림) */
  private groupSel() {
    const page = this.sel!.page;
    const sel = this.allSel().filter(x => x.kind !== 'annot' && x.page === page) as Exclude<Sel, { kind: 'annot' }>[];
    const key = this.V.pages[page].key;
    const objs = sel.flatMap(x => x.kind === 'run' ? x.run.objs : (x.obj.objs || [x.obj.h]));
    const firsts = sel.map(x => x.kind === 'run' ? x.run.objs[0] : (x.obj.objs || [x.obj.h])[0]);
    return { sel, page, key, objs, firsts };
  }
  /** 고른 것(도형·글자)들을 한 묶음으로 */
  async group() {
    const { sel, page, key, objs, firsts } = this.groupSel();
    if (sel.length < 2) return;
    const id = this.doc.id;
    const gid = (Date.now() % 1e8) * 1000 + Math.floor(Math.random() * 1000);
    try {
      const res = await this.E.call<{ before: any[] }>('setGroup', [id, key, objs, gid]);
      this.push({ label: '그룹화', keys: [key], noPaint: true, undo: () => this.E.call('restoreGroup', [id, key, res.before]), redo: () => this.E.call('setGroup', [id, key, objs, gid]) });
      this.refreshInfo(key);
      await this.reselectMixed(page, firsts);
      toast('텍스트·도형을 그룹화했습니다.');
    } catch (e: any) { toast('그룹화에 실패했습니다: ' + e.message); }
  }
  /** 고른 묶음을 푼다 */
  async ungroup() {
    const { sel, page, key, objs, firsts } = this.groupSel();
    if (!sel.length) return;
    const id = this.doc.id;
    try {
      const res = await this.E.call<{ before: any[] }>('setGroup', [id, key, objs, 0]);
      this.push({ label: '그룹 해제', keys: [key], noPaint: true, undo: () => this.E.call('restoreGroup', [id, key, res.before]), redo: () => this.E.call('setGroup', [id, key, objs, 0]) });
      this.refreshInfo(key);
      await this.reselectMixed(page, firsts);
      toast('그룹을 해제했습니다.');
    } catch (e: any) { toast('그룹 해제에 실패했습니다: ' + e.message); }
  }
  /** 고른 도형들을 대표 손잡이로 다시 찾아 다중 선택을 되살린다 */
  private async reselectObjs(page: number, firsts: number[]) {
    const objs = await this.getObjs(page);
    const key = this.V.pages[page].key;
    const all = firsts.map(h0 => objs.find(o => (o.objs || [o.h]).includes(h0))).filter(Boolean).map(o => ({ kind: 'obj', page, key, obj: o } as Sel));
    this.sel = all[0] || null; this.more = all.slice(1); this.paintPage(page); this.renderProps(); this.app.updateStatus();
  }
  /** 도형·글자가 섞인 선택을 대표 손잡이로 다시 찾는다 */
  private async reselectMixed(page: number, firsts: number[]) {
    const [objs, runs] = await Promise.all([this.getObjs(page), this.getRuns(page)]);
    const key = this.V.pages[page].key;
    const all = firsts.map(h0 => {
      const o = objs.find(x => (x.objs || [x.h]).includes(h0)); if (o) return { kind: 'obj', page, key, obj: o } as Sel;
      const r = runs.find(x => x.objs.includes(h0)); if (r) return { kind: 'run', page, key, run: r } as Sel;
      return null;
    }).filter(Boolean) as Sel[];
    this.sel = all[0] || null; this.more = all.slice(1); this.paintPage(page); this.renderProps(); this.app.updateStatus();
  }
  /** 글상자 속성: 선택한 글상자를 새 속성으로 다시 만든다 */
  private async setBox(patch: any) {
    const s = this.sel;
    const map: any = { font: 'font', color: 'textColor', size: 'fontSize', bold: 'bold', align: 'align', border: 'border', fill: 'tbFill' };
    for (const [k, v] of Object.entries(patch)) (this.props as any)[map[k]] = v;
    if (this.editing?.kind === 'box') { this.editing.restyle?.(); this.renderProps(); this.editing.ta.focus(); return; }
    if (s?.kind !== 'obj' || s.obj.type !== 'textbox') { this.renderProps(); return; }
    try {
      if (patch.font) await ensureFont(this.app, patch.font);
      const ch = await this.E.call<ObjChange>('replaceTextBox', [this.doc.id, s.key, s.obj.objs, { ...s.obj.meta, ...patch }]);
      this.objEntry('텍스트 상자 편집', ch);
      await this.reselectObj(s.page, ch.added[0]?.h);
    } catch (e: any) { toast('텍스트 상자를 편집할 수 없습니다: ' + e.message); }
  }
  /** 손잡이로 크기 바꾸기: 그림·선은 늘이고, 도형은 다시 그리고, 글상자는 폭에 맞춰 다시 짠다 */
  private async resizeSel(r0: Rect, r1: Rect, handle: string) {
    const s = this.sel; if (s?.kind !== 'obj') return;
    const id = this.doc.id, key = s.key, o = s.obj, objs = o.objs || [o.h];
    this.hover = null;
    if (o.type === 'textbox') { // 글상자는 페이지 밖으로 나가지 않게
      const pg = this.V.pages[s.page];
      const x = Math.max(0, r1.x), R = Math.min(pg.w, r1.x + r1.w);
      r1 = { ...r1, x, w: Math.max(40, R - x) };
    }
    const region = this.unionRect([r0, r1]);
    try {
      if (o.type === 'shape') {
        const ch = await this.E.call<ObjChange>('reshape', [id, key, objs, { x: r1.x + 1, y: r1.y + 1, w: r1.w - 2, h: r1.h - 2 }]);
        this.objEntry('도형 크기', ch, region); await this.reselectObj(s.page, ch.added[0]?.h);
      } else if (o.type === 'textbox') {
        const spec = { ...o.meta, x: r1.x, y: r1.y, w: r1.w, minH: handle.includes('s') ? r1.h : o.meta.minH };
        const ch = await this.E.call<ObjChange>('replaceTextBox', [id, key, objs, spec]);
        this.objEntry('텍스트 상자 크기', ch, region); await this.reselectObj(s.page, ch.added[0]?.h);
      } else {
        const gen = await this.E.call<number>('pageGen', [id, key]);
        const sc: [number, number] = [r1.w / r0.w, r1.h / r0.h];
        const fwd = [id, key, gen, objs, r1.x - r0.x, r1.y - r0.y, sc, { x: r0.x, y: r0.y }];
        const back = [id, key, gen, objs, r0.x - r1.x, r0.y - r1.y, [1 / sc[0], 1 / sc[1]], { x: r1.x, y: r1.y }];
        const tr: any = await this.E.call('transformObjs', fwd);
        for (const k of tr?.also || []) this.changed(k);
        this.push({ label: '크기 변경', keys: [key], region: tr?.also?.length ? undefined : this.unionRect([region, tr?.bounds]), undo: () => this.E.call('transformObjs', back), redo: () => this.E.call('transformObjs', fwd) });
        this.changed(key, region); await this.reselectObj(s.page, objs[0]);
      }
    } catch (e: any) { toast('크기를 변경할 수 없습니다: ' + e.message); }
  }

  /* ───────────── 캐시 ───────────── */
  private async getRuns(page: number): Promise<TextRun[]> {
    const key = this.V.pages[page].key;
    let r = this.runs.get(key);
    if (!r) { r = this.E.call<TextRun[]>('textRuns', [this.doc.id, key]); this.runs.set(key, r); r.then(v => { if (this.runs.get(key) === r) this.runs.set(key, v); }); }
    return r;
  }
  private async getObjs(page: number): Promise<PageObjInfo[]> {
    const key = this.V.pages[page].key;
    let r = this.objs.get(key);
    if (!r) { r = this.E.call<PageObjInfo[]>('pageObjects', [this.doc.id, key]); this.objs.set(key, r); r.then(v => { if (this.objs.get(key) === r) this.objs.set(key, v); }); }
    return r;
  }
  private async getAnnots(page: number): Promise<AnnotInfo[]> {
    const key = this.V.pages[page].key;
    let r = this.annots.get(key);
    if (!r) { r = this.E.call<AnnotInfo[]>('annots', [this.doc.id, page]); this.annots.set(key, r); r.then(v => { if (this.annots.get(key) === r) this.annots.set(key, v); }); }
    return r;
  }
  private now<T>(m: Map<number, T[] | Promise<T[]>>, page: number): T[] | null { const v = m.get(this.V.pages[page]?.key); return v && !(v instanceof Promise) ? v : null; }
  /** 생김새는 그대로이고 속성(묶음 등)만 바뀐 페이지: 기억한 글자 줄·객체 정보만 버리고 다시 그리지는 않는다 */
  private refreshInfo(key: number) {
    this.runs.delete(key); this.objs.delete(key); this.annots.delete(key);
    this.app.markDirty();
    const i = this.V.pages.findIndex(p => p.key === key);
    if (i >= 0) { this.getRuns(i); this.getObjs(i); }
  }
  private changed(key: number, region?: Rect) {
    this.runs.delete(key); this.objs.delete(key); this.annots.delete(key);
    this.app.refreshPage(key, region); this.app.markDirty(); this.app.staleSearch();
    const i = this.V.pages.findIndex(p => p.key === key);
    const pe = this.V.pageEl(i); if (pe) this.paint(pe);
    // 다음 수정·선택이 바로 되도록 글자 줄·객체 정보를 미리 다시 만들어 둔다 (첫 클릭 지연 없애기).
    // 다만 바뀐 화면이 먼저 그려지도록, 그리기가 끝난 뒤에 읽는다 (그 사이 누르면 그때 바로 읽는다)
    if (i >= 0) this.V.whenIdle(1500).then(() => { if (this.V.pages[i]?.key === key) { this.getRuns(i); this.getObjs(i); } });
  }

  /* ───────────── 겹쳐 그리기 ───────────── */
  private repaintAll() { for (const pe of this.V.live.values()) this.paint(pe); }
  private paint(pe: PageEl) {
    const p = this.V.pages[pe.index]; if (!p || this.app.mode !== 'edit') return;
    // 표 입력 창: 스크롤로 페이지가 화면에서 빠졌다 다시 만들어지면 새 페이지 요소에 다시 붙인다 (입력한 내용 유지)
    if (this.tableEd && this.tableState && this.tableState.key === p.key && this.tableEd.parentElement !== pe.edit) { pe.edit.append(this.tableEd); this.tableState.page = pe.index; }
    let svg = pe.edit.querySelector('svg.ed') as SVGSVGElement | null;
    if (!svg) { svg = svgEl('svg', { class: 'ed', viewBox: `0 0 ${p.w} ${p.h}`, preserveAspectRatio: 'none' }) as SVGSVGElement; pe.edit.prepend(svg); }
    svg.setAttribute('viewBox', `0 0 ${p.w} ${p.h}`);
    svg.innerHTML = '';
    const tool = this.tool;
    // 원본 글자 줄 테두리 (편집 도구일 때 은은하게 모두 표시)
    if (tool === 'editText' || tool === 'select') {
      const runs = this.now(this.runs, pe.index);
      if (!runs) this.getRuns(pe.index).then(() => this.V.pageEl(pe.index) && this.paint(this.V.pageEl(pe.index)!));
      else if (tool === 'editText') for (const r of runs) svg.append(svgEl('rect', { class: 'run-hint' + (r.invisible ? ' ocr' : ''), x: r.rect.x - 1, y: r.rect.y - 1, width: r.rect.w + 2, height: r.rect.h + 2 }));
      if (tool === 'select' && !this.now(this.objs, pe.index)) this.getObjs(pe.index);
    }
    if (tool === 'aselect' && !this.now(this.annots, pe.index)) this.getAnnots(pe.index).then(() => this.V.pageEl(pe.index) && this.paint(this.V.pageEl(pe.index)!));
    if (this.editing) { if (this.drag?.page === pe.index && this.drag.preview) svg.append(this.drag.preview); return; }
    if (this.hover && this.hover.page === pe.index && !this.allSel().some(x => x.page === pe.index && this.sameRect(this.rectOf(x), this.hover!.rect))) {
      const r = this.hover.rect; svg.append(svgEl('rect', { class: 'hover-box', x: r.x - 1.5, y: r.y - 1.5, width: r.w + 3, height: r.h + 3 }));
    }
    for (const x of this.allSel()) {
      if (x.page !== pe.index) continue;
      let r = this.rectOf(x);
      if (this.drag?.kind === 'move' && this.drag.moved) r = { ...r, x: r.x + this.drag.dx, y: r.y + this.drag.dy };
      if (this.drag?.kind === 'resize' && x === this.sel) r = this.drag.r;
      svg.append(svgEl('rect', { class: 'sel-box', x: r.x - 2, y: r.y - 2, width: r.w + 4, height: r.h + 4 }));
      if (x !== this.sel || this.more.length) continue;
      const hs = 7 / this.V.zoom;
      for (const [name, hx, hy] of this.handles(r)) svg.append(svgEl('rect', { class: 'handle h-' + name, x: hx - hs / 2, y: hy - hs / 2, width: hs, height: hs }));
      // 모서리 둥글기 손잡이 (사각형 도형 하나일 때) + 끌 때 둥근 미리보기
      if (this.rectShape()) {
        const dragging = this.drag?.kind === 'corner' && this.drag.page === pe.index;
        const radii: number[] = dragging ? this.drag.radii : this.curRadii();
        if (dragging) svg.append(svgEl('path', { class: 'rc-preview', d: this.roundRectPathD(r, radii) }));
        const lim = Math.min(r.w, r.h) / 2, minV = 9 / this.V.zoom;
        const pos = radii.map(v => Math.max(minV, Math.min(v, lim)));
        const hp: [number, number][] = [[r.x + pos[0], r.y + pos[0]], [r.x + r.w - pos[1], r.y + pos[1]], [r.x + r.w - pos[2], r.y + r.h - pos[2]], [r.x + pos[3], r.y + r.h - pos[3]]];
        const rs = 5 / this.V.zoom;
        for (const [hx, hy] of hp) svg.append(svgEl('circle', { class: 'rc-handle', cx: hx, cy: hy, r: rs }));
      }
    }
    // 스냅 안내선
    if (this.drag?.kind === 'move' && this.drag.page === pe.index && this.drag.snap) {
      for (const gx of this.drag.snap.xs) svg.append(svgEl('line', { class: 'snap-guide', x1: gx, y1: 0, x2: gx, y2: p.h }));
      for (const gy of this.drag.snap.ys) svg.append(svgEl('line', { class: 'snap-guide', x1: 0, y1: gy, x2: p.w, y2: gy }));
    }
    if (this.drag?.page === pe.index && this.drag.preview) svg.append(this.drag.preview);
  }
  /** 선택한 것의 크기 조절 손잡이: 이름과 위치 */
  private handles(r: Rect): [string, number, number][] {
    const s = this.sel; if (!s || s.kind !== 'obj') return [];
    const L = r.x - 2, T = r.y - 2, R = r.x + r.w + 2, B = r.y + r.h + 2, cx = (L + R) / 2, cy = (T + B) / 2;
    if (s.obj.type === 'textbox') return [['w', L, cy], ['e', R, cy], ['s', cx, B]];
    return [['nw', L, T], ['n', cx, T], ['ne', R, T], ['e', R, cy], ['se', R, B], ['s', cx, B], ['sw', L, B], ['w', L, cy]];
  }
  private handleAt(x: number, y: number): string | null {
    const r = this.selRect(); if (!r || this.more.length) return null;
    const hs = 8 / this.V.zoom;
    for (const [n, hx, hy] of this.handles(r)) if (Math.abs(x - hx) <= hs && Math.abs(y - hy) <= hs) return n;
    return null;
  }
  /* ── 모서리 둥글기(곡률) 손잡이: 사각형 도형 하나를 골랐을 때만 ── */
  /** 지금 고른 것이 사각형 도형 하나면 그 선택을 돌려준다 */
  private rectShape(): Extract<Sel, { kind: 'obj' }> | null {
    const s = this.sel;
    return s?.kind === 'obj' && s.obj.type === 'shape' && s.obj.meta?.kind === 'rect' && !this.more.length ? s : null;
  }
  /** 사각형의 네 모서리 둥글기 [좌상, 우상, 우하, 좌하] */
  private curRadii(): number[] { const s = this.rectShape(); const r = s?.obj.meta?.r; return Array.isArray(r) && r.length === 4 ? r.map(Number) : [0, 0, 0, 0]; }
  /** 둥글기 손잡이 위치: [모서리번호(0좌상·1우상·2우하·3좌하), 화면x, 화면y] */
  private cornerHandles(r: Rect): [number, number, number][] {
    if (!this.rectShape()) return [];
    const lim = Math.min(r.w, r.h) / 2, minV = 9 / this.V.zoom;
    const rad = this.curRadii().map(v => Math.max(minV, Math.min(v, lim)));
    return [
      [0, r.x + rad[0], r.y + rad[0]],
      [1, r.x + r.w - rad[1], r.y + rad[1]],
      [2, r.x + r.w - rad[2], r.y + r.h - rad[2]],
      [3, r.x + rad[3], r.y + r.h - rad[3]],
    ];
  }
  private cornerAt(x: number, y: number): number | null {
    const r = this.selRect(); if (!r || !this.rectShape()) return null;
    const hs = 8 / this.V.zoom;
    for (const [i, hx, hy] of this.cornerHandles(r)) if (Math.abs(x - hx) <= hs && Math.abs(y - hy) <= hs) return i;
    return null;
  }
  /** 손잡이에서 끌기 시작: 둥글기 손잡이를 먼저 보고, 없으면 크기 손잡이 */
  private startHandleDrag(s: Extract<Sel, { kind: 'obj' }>, page: number, x: number, y: number): boolean {
    const cn = this.cornerAt(x, y);
    if (cn !== null) { const r0 = this.curRadii(); this.drag = { kind: 'corner', page, x0: x, y0: y, corner: cn, r0, radii: r0.slice(), rect: { ...s.obj.rect } }; return true; }
    const hn = this.handleAt(x, y);
    if (hn) { const r0 = { ...s.obj.rect }; this.drag = { kind: 'resize', page, x0: x, y0: y, handle: hn, r0, r: r0 }; return true; }
    return false;
  }
  /** 둥근 사각형 외곽선 SVG 경로 (미리보기용, 화면 좌표) */
  private roundRectPathD(r: Rect, radii: number[]): string {
    const lim = Math.min(r.w, r.h) / 2, [tl, tr, br, bl] = radii.map(v => Math.max(0, Math.min(v, lim)));
    const x = r.x, y = r.y, w = r.w, h = r.h;
    return `M ${x + tl} ${y} L ${x + w - tr} ${y} A ${tr} ${tr} 0 0 1 ${x + w} ${y + tr}`
      + ` L ${x + w} ${y + h - br} A ${br} ${br} 0 0 1 ${x + w - br} ${y + h}`
      + ` L ${x + bl} ${y + h} A ${bl} ${bl} 0 0 1 ${x} ${y + h - bl}`
      + ` L ${x} ${y + tl} A ${tl} ${tl} 0 0 1 ${x + tl} ${y} Z`;
  }
  /** 사각형 모서리 둥글기 적용 */
  private async applyCorners(rect: Rect, radii: number[]) {
    const s = this.sel; if (s?.kind !== 'obj') return;
    const id = this.doc.id, key = s.key, objs = s.obj.objs || [s.obj.h];
    try {
      const ch = await this.E.call<ObjChange>('setCorners', [id, key, objs, rect, radii]);
      this.objEntry('모서리 둥글게', ch, { x: rect.x - 2, y: rect.y - 2, w: rect.w + 4, h: rect.h + 4 });
      await this.reselectObj(s.page, ch.added[0]?.h);
    } catch (e: any) { toast('모서리를 둥글게 처리할 수 없습니다: ' + e.message); }
  }
  /** 스냅 기준선: 고른 것을 뺀 다른 객체들의 모서리·가운데와 페이지 가장자리·복판 */
  private snapCandidates(page: number): { xs: number[]; ys: number[] } {
    const p = this.V.pages[page]; const xs = [0, p.w / 2, p.w], ys = [0, p.h / 2, p.h];
    const selH = new Set(this.allSel().filter(x => x.kind === 'obj').flatMap(x => (x as Extract<Sel, { kind: 'obj' }>).obj.objs || [(x as Extract<Sel, { kind: 'obj' }>).obj.h]));
    for (const o of this.now(this.objs, page) || []) {
      if ((o.objs || [o.h]).some(h => selH.has(h))) continue;
      const r = o.rect; xs.push(r.x, r.x + r.w / 2, r.x + r.w); ys.push(r.y, r.y + r.h / 2, r.y + r.h);
    }
    return { xs, ys };
  }
  /** 고른 것들을 모두 감싸는 사각형 (한 페이지) */
  private selUnion(page: number): Rect {
    let L = Infinity, T = Infinity, R = -Infinity, B = -Infinity;
    for (const x of this.allSel()) { if (x.page !== page) continue; const r = this.rectOf(x); L = Math.min(L, r.x); T = Math.min(T, r.y); R = Math.max(R, r.x + r.w); B = Math.max(B, r.y + r.h); }
    return { x: L, y: T, w: R - L, h: B - T };
  }
  private sameRect(a: Rect, b: Rect) { return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.w - b.w) < 0.5; }

  /* ── 끌어 옮길 때 실제 모습이 마우스를 따라오게: 이미 그려진 화면에서 고른 부분을 오려 띄운다 ── */
  private ghost: { el: HTMLCanvasElement; k: number } | null = null;
  private makeGhost(page: number) {
    this.dropGhost();
    const pe = this.V.pageEl(page), p = this.V.pages[page]; if (!pe || !p || pe.base.width < 2) return;
    const u = this.selUnion(page); if (!isFinite(u.x) || u.w <= 0 || u.h <= 0) return;
    const pad = 3, r = { x: u.x - pad, y: u.y - pad, w: u.w + pad * 2, h: u.h + pad * 2 };
    const k = pe.root.clientWidth / p.w; // 화면 px / 포인트
    const res = k * Math.min(window.devicePixelRatio || 1, 3);
    const W = Math.ceil(r.w * res), H = Math.ceil(r.h * res);
    if (W < 1 || H < 1 || W * H > 4096 * 4096) return;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d')!;
    // 바탕(전체·저해상도)에서 오리고, 세밀 타일이 떠 있으면 그 위에 선명한 부분을 겹친다
    const bs = pe.base.width / p.w;
    g.drawImage(pe.base, r.x * bs, r.y * bs, r.w * bs, r.h * bs, 0, 0, W, H);
    const dp = pe.detailKey ? pe.detailKey.split(':') : [];
    if (dp.length === 7 && !pe.detail.hidden) {
      const need = +dp[2], ox = +dp[3], oy = +dp[4];
      g.drawImage(pe.detail, ox / need * res - r.x * res, oy / need * res - r.y * res, pe.detail.width / need * res, pe.detail.height / need * res);
    }
    Object.assign(c.style, { left: r.x * k + 'px', top: r.y * k + 'px', width: r.w * k + 'px', height: r.h * k + 'px', opacity: '0.8', mixBlendMode: 'multiply', pointerEvents: 'none', willChange: 'transform' });
    c.className = 'drag-ghost';
    pe.detail.after(c);
    this.ghost = { el: c, k };
  }
  private moveGhost(dx: number, dy: number) { if (this.ghost) this.ghost.el.style.transform = `translate(${dx * this.ghost.k}px, ${dy * this.ghost.k}px)`; }
  private dropGhost() { this.ghost?.el.remove(); this.ghost = null; }
  private selRect(): Rect | null {
    const s = this.sel; if (!s) return null;
    return s.kind === 'run' ? s.run.rect : s.kind === 'obj' ? s.obj.rect : s.annot.rect;
  }
  private paintPage(i: number) { const pe = this.V.pageEl(i); if (pe) this.paint(pe); }
  /** 입력 칸을 열 때: 선택한 표시·마우스 올림 표시를 삭제해 겹쳐 보이지 않게 */
  private clearSelFor(page: number) {
    const old = this.sel?.page; this.sel = null; this.more = []; this.hover = null;
    if (old !== undefined && old !== page) this.paintPage(old);
    this.paintPage(page);
  }
  private allSel(): Sel[] { return this.sel ? [this.sel, ...this.more] : []; }
  private rectOf(x: Sel): Rect { return x.kind === 'run' ? x.run.rect : x.kind === 'obj' ? x.obj.rect : x.annot.rect; }
  /** 여러 영역을 하나로 합친다 (부분 다시그리기 범위) */
  /** 모두 알 때만 합친 영역 (하나라도 모르면 undefined → 페이지 전체를 다시 그린다) */
  private knownUnion(rs: (Rect | null | undefined)[]): Rect | undefined { return rs.length && rs.every(r => !!r) ? this.unionRect(rs) : undefined; }
  /** 글자 모양(굵게·기울임·색)처럼 자리는 그대로인 변경: 원래 영역을 넉넉히 */
  private grown(rs: Rect[], k = 0.35): Rect | undefined { return this.unionRect(rs.map(r => { const g = Math.max(3, r.h * k); return { x: r.x - g, y: r.y - g, w: r.w + g * 2, h: r.h + g * 2 }; })); }
  private unionRect(rs: (Rect | null | undefined)[]): Rect | undefined {
    const v = rs.filter((r): r is Rect => !!r && r.w >= 0 && r.h >= 0);
    if (!v.length) return undefined;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of v) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  private sameSel(a: Sel, b: Sel) {
    if (a.kind !== b.kind || a.page !== b.page) return false;
    if (a.kind === 'run') return (b as any).run.objs[0] === a.run.objs[0];
    if (a.kind === 'obj') return ((b as any).obj.objs || [(b as any).obj.h])[0] === (a.obj.objs || [a.obj.h])[0];
    return (b as any).annot.id === a.annot.id;
  }
  /** Shift+클릭: 넣거나 빼기 */
  private toggleSel(x: Sel) {
    const all = this.allSel().filter(s => s.kind !== 'annot' && s.page === x.page);
    const i = all.findIndex(s => this.sameSel(s, x));
    if (i >= 0) all.splice(i, 1); else all.push(x);
    this.sel = all[0] || null; this.more = all.slice(1);
  }

  /* ───────────── 마우스 ───────────── */
  /** 글자 줄 찾기. 스캔 글자(OCR, 보이지 않는 글자)는 글자 수정 도구나 두 번 누를 때만 */
  private hitRun(page: number, x: number, y: number, ocr = this.tool === 'editText') { const runs = this.now(this.runs, page); return runs?.filter(r => ocr || !r.invisible).reverse().find(r => inRect(r.rect, x, y, 1.5)) || null; }
  /** 눌러서 고를 객체: 흰색으로만 칠한 상자(표 칸 바탕 등)는 건너뛰고, 선만 있는 원본 도형은 선 가까이를 눌러야 잡힌다 */
  private altKey = false;
  private hitObj(page: number, x: number, y: number) {
    const objs = this.now(this.objs, page); if (!objs) return null;
    const tol = Math.max(2, 5 / this.V.zoom);
    return objs.slice().reverse().find(o => {
      if (!inRect(o.rect, x, y, 2)) return false;
      if (o.bg && !this.altKey) return false; // 스캔 페이지의 바탕 그림
      if (!o.vis) return true;
      if (o.vis.ghost) return false;
      if (o.vis.fill) return true;
      const r = o.rect; // 선만 있는 것: 가장자리 근처만
      return o.rect.w < tol * 2 || o.rect.h < tol * 2 || x < r.x + tol || x > r.x + r.w - tol || y < r.y + tol || y > r.y + r.h - tol;
    }) || null;
  }
  private hitAnnot(page: number, x: number, y: number) { const a = this.now(this.annots, page); return a?.slice().reverse().find(o => inRect(o.rect, x, y, 3)) || null; }

  private hoverAt(page: number, x: number, y: number) {
    if ((this.tool === 'select' || SHAPE_TOOLS.has(this.tool)) && this.sel?.page === page) {
      if (this.cornerAt(x, y) !== null && this.V.interaction) { this.V.interaction.cursor = 'crosshair'; return; }
      const hn = this.handleAt(x, y);
      if (hn && this.V.interaction) { this.V.interaction.cursor = ({ nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' } as any)[hn]; return; }
    }
    let r: Rect | null = null;
    if (this.tool === 'select' || this.tool === 'editText') {
      const run = this.hitRun(page, x, y);
      r = run ? run.rect : this.tool === 'select' ? this.hitObj(page, x, y)?.rect || null : null;
      if (!this.now(this.runs, page)) this.getRuns(page);
    } else if (this.tool === 'aselect') r = this.hitAnnot(page, x, y)?.rect || null;
    const prev = this.hover;
    this.hover = r ? { page, rect: r } : null;
    if (prev?.page !== this.hover?.page || (prev && this.hover && !this.sameRect(prev.rect, this.hover.rect)) || (!prev !== !this.hover)) {
      if (prev && prev.page !== page) this.paintPage(prev.page);
      this.paintPage(page);
    }
    if (this.V.interaction) {
      const base = ({ select: 'default', aselect: 'default', editText: 'text', addText: 'text' } as any)[this.tool];
      this.V.interaction.cursor = (this.tool === 'select' || this.tool === 'aselect') && r ? 'move' : this.tool === 'editText' && r ? 'text' : base || this.V.interaction.cursor;
      if (this.tool === 'aselect' && r) this.V.interaction.cursor = 'pointer';
    }
  }

  private down(e: PointerEvent, page: number, x: number, y: number): boolean {
    this.altKey = e.altKey;
    if (this.editing) { this.editing.commit(); if (this.tool === 'addText' || this.tool === 'editText') return true; }
    const key = this.V.pages[page].key;
    const t = this.tool;
    if (t === 'select') {
      const s = this.sel;
      if (s && s.page === page && s.kind === 'obj') {
        if (this.startHandleDrag(s, page, x, y)) return true;
      }
      const addMod = e.shiftKey || e.ctrlKey || e.metaKey; // Shift·Ctrl(⌘)로 여러 개 선택
      const copyMod = e.ctrlKey || e.metaKey || e.altKey; // Ctrl(⌘)·Alt 끌기 = 복사 (Shift까지 누르면 축 고정 복사)
      const inSel = this.allSel().some(q => q.page === page && inRect(this.rectOf(q), x, y, 2));
      // 고른 것 위에서 누르면 늘 끌기 시작: 그냥 옮기기, Ctrl·Alt면 복사, Shift면 축 고정(move에서).
      // Shift·Ctrl로 누르기만(안 끌기) 하면 up에서 토글한다.
      if (inSel) {
        const onItem = this.allSel().find(q => q.page === page && inRect(this.rectOf(q), x, y, 2)) || null;
        const toggle = addMod ? onItem : null;
        this.drag = { kind: 'move', page, x0: x, y0: y, dx: 0, dy: 0, moved: false, copy: copyMod, toggle };
        return true;
      }
      const run = this.hitRun(page, x, y);
      const obj = run ? null : this.hitObj(page, x, y);
      if (!this.now(this.runs, page)) { this.getRuns(page); this.getObjs(page); }
      const old = this.sel?.page;
      const hit: Sel | null = run ? { kind: 'run', page, key, run } : obj ? { kind: 'obj', page, key, obj } : null;
      if (addMod && hit && (!this.sel || this.sel.page === page)) this.toggleSel(hit);
      else if (!addMod || !hit) { if (hit || !addMod) { this.sel = hit; this.more = []; if (hit) this.expandGroup(hit); } }
      if (old !== undefined && old !== page) this.paintPage(old);
      this.paintPage(page); this.renderProps(); this.app.updateStatus();
      if (hit && !addMod) { this.drag = { kind: 'move', page, x0: x, y0: y, dx: 0, dy: 0, moved: false }; return true; }
      if (!hit) { // 빈 곳에서 끌면 범위 안의 것을 모두 선택한다
        const preview = svgEl('rect', { class: 'marquee', x, y, width: 0, height: 0 });
        this.drag = { kind: 'marquee', page, x0: x, y0: y, x, y, preview, add: addMod };
        return true;
      }
      return true;
    }
    // 도형·글상자 도구에서도 방금 넣은(고른) 것은 바로 크기 조절·옮기기
    if (SHAPE_TOOLS.has(t)) {
      const s = this.sel;
      if (s?.kind === 'obj' && s.page === page) {
        if (this.startHandleDrag(s, page, x, y)) return true;
        if (t === 'textbox' && inRect(s.obj.rect, x, y, 2)) { this.drag = { kind: 'move', page, x0: x, y0: y, dx: 0, dy: 0, moved: false }; return true; }
      }
      const o = t === 'textbox' ? this.hitObj(page, x, y) : null;
      if (o?.type === 'textbox') {
        const old = this.sel?.page;
        this.sel = { kind: 'obj', page, key, obj: o };
        if (old !== undefined && old !== page) this.paintPage(old);
        this.paintPage(page); this.renderProps(); this.app.updateStatus();
        this.drag = { kind: 'move', page, x0: x, y0: y, dx: 0, dy: 0, moved: false }; return true;
      }
      if (this.sel) { const old = this.sel.page; this.sel = null; this.paintPage(old); this.renderProps(); }
    }
    if (t === 'editText') { this.openEditAt(page, x, y, true); return true; }
    if (t === 'addText') {
      if (this.sel?.kind === 'run' && this.sel.page === page && inRect(this.sel.run.rect, x, y, 2)) { this.drag = { kind: 'move', page, x0: x, y0: y, dx: 0, dy: 0, moved: false }; return true; }
      this.sel = null; this.openNewTextEditor(page, x, y - this.props.fontSize * 0.7); return true;
    }
    if (t === 'aselect') {
      const a = this.hitAnnot(page, x, y);
      const old = this.sel?.page;
      this.sel = a ? { kind: 'annot', page, key, annot: a } : null;
      if (old !== undefined && old !== page) this.paintPage(old);
      this.paintPage(page); this.renderProps(); this.app.updateStatus();
      if (a) { this.highlightAnnotInList(a.id); return true; }
      return false;
    }
    if (t === 'note') { this.placeNote(page, x, y); return true; }
    if (t === 'check') { this.placeCheck(page, x, y); return true; }
    if (t === 'highlight' || t === 'underline' || t === 'strike') {
      this.drag = { kind: 'textsel', page, x0: x, y0: y, x, y };
      this.V.getText(page).then(td => {
        const idx = (this.V as any).charAt(td, x, y, false);
        this.V.sel = { a: { page, idx }, b: { page, idx } };
      });
      return true;
    }
    if (t === 'pen' || t === 'free') {
      const pts: [number, number][] = [[x, y]];
      const path = svgEl('polyline', { class: 'ink-prev', points: `${x},${y}`, stroke: t === 'free' ? this.props.stroke : this.props.annotColor, 'stroke-width': this.props.width });
      this.drag = { kind: 'ink', page, pts, preview: path, free: t === 'free' };
      this.paintPage(page); return true;
    }
    // 끌어서 영역 정하기: 표, 도형, 영역 삭제, 주석 도형
    const preview = t === 'line' ? svgEl('line', { class: 'shape-prev', x1: x, y1: y, x2: x, y2: y }) : t === 'ellipse' || t === 'aellipse' ? svgEl('ellipse', { class: 'shape-prev', cx: x, cy: y, rx: 0, ry: 0 }) : svgEl('rect', { class: 'shape-prev' + (t === 'redact' || t === 'mosaic' ? ' redact' : ''), x, y, width: 0, height: 0 });
    this.drag = { kind: 'area', page, x0: x, y0: y, x, y, preview };
    this.paintPage(page);
    return true;
  }
  private move(e: PointerEvent, page: number, x: number, y: number) {
    const d = this.drag; if (!d) return;
    if (d.kind === 'move') {
      if (page !== d.page) return;
      d.dx = x - d.x0; d.dy = y - d.y0;
      // Shift: 수평·수직으로만. 한 번 정한 축을 웬만하면 유지(히스테리시스)해서 대각선 근처에서 덜 흔들리게 한다
      if (e.shiftKey) {
        const ax = Math.abs(d.dx), ay = Math.abs(d.dy), dead = 5 / this.V.zoom;
        if (!d.axis) { if (Math.max(ax, ay) >= dead) d.axis = ax >= ay ? 'x' : 'y'; } // 처음엔 데드존을 넘어선 뒤에 정한다
        else if (d.axis === 'x' && ay > ax * 1.7) d.axis = 'y'; // 다른 쪽이 1.7배 넘게 커야 바꾼다
        else if (d.axis === 'y' && ax > ay * 1.7) d.axis = 'x';
        if (d.axis === 'x') d.dy = 0; else if (d.axis === 'y') d.dx = 0;
        d.snap = null;
      } else {
        d.axis = undefined;
        // 스냅 안내선: 다른 객체·페이지의 모서리/가운데에 가까우면 딱 맞춘다
        if (!d.cand) d.cand = this.snapCandidates(d.page);
        if (!d.base) d.base = this.selUnion(d.page);
        const b = d.base, TH = 6 / this.V.zoom;
        const snapAxis = (edges: number[], cands: number[]) => { let best: number | null = null, line: number | null = null; for (const ed of edges) for (const c of cands) { const dd = c - ed; if (Math.abs(dd) <= TH && (best === null || Math.abs(dd) < Math.abs(best))) { best = dd; line = c; } } return { best, line }; };
        const sx = snapAxis([b.x + d.dx, b.x + b.w / 2 + d.dx, b.x + b.w + d.dx], d.cand.xs);
        const sy = snapAxis([b.y + d.dy, b.y + b.h / 2 + d.dy, b.y + b.h + d.dy], d.cand.ys);
        if (sx.best !== null) d.dx += sx.best;
        if (sy.best !== null) d.dy += sy.best;
        d.snap = { xs: sx.line !== null ? [sx.line] : [], ys: sy.line !== null ? [sy.line] : [] };
      }
      if (!d.moved && Math.hypot(d.dx, d.dy) * this.V.zoom > 3) { d.moved = true; this.makeGhost(d.page); }
      if (d.moved) { this.moveGhost(d.dx, d.dy); this.paintPage(d.page); }
    } else if (d.kind === 'resize') {
      const r0: Rect = d.r0, hn: string = d.handle, dx = x - d.x0, dy = y - d.y0;
      let nx = r0.x, ny = r0.y, nw = r0.w, nh = r0.h;
      if (hn.includes('e')) nw = r0.w + dx;
      if (hn.includes('w')) { nw = r0.w - dx; nx = r0.x + dx; }
      if (hn.includes('s')) nh = r0.h + dy;
      if (hn.includes('n')) { nh = r0.h - dy; ny = r0.y + dy; }
      const obj = this.sel?.kind === 'obj' ? this.sel.obj : null;
      const corner = hn.length === 2;
      const keep = corner && (obj?.type === 'image' ? this.props.keepRatio !== e.shiftKey : e.shiftKey);
      if (keep && r0.w > 0 && r0.h > 0) {
        const k = Math.max(nw / r0.w, nh / r0.h);
        nw = r0.w * k; nh = r0.h * k;
        if (hn.includes('w')) nx = r0.x + r0.w - nw;
        if (hn.includes('n')) ny = r0.y + r0.h - nh;
      }
      const min = 4;
      if (nw < min) { if (hn.includes('w')) nx -= min - nw; nw = min; }
      if (nh < min) { if (hn.includes('n')) ny -= min - nh; nh = min; }
      d.r = { x: nx, y: ny, w: nw, h: nh };
      this.paintPage(d.page);
    } else if (d.kind === 'corner') {
      // 모서리 둥글기: 안쪽으로 끌면 둥글어진다. Shift면 네 모서리 동시, 아니면 해당 모서리만.
      const dx = x - d.x0, dy = y - d.y0;
      const sign: [number, number][] = [[1, 1], [-1, 1], [-1, -1], [1, -1]]; // 좌상·우상·우하·좌하의 안쪽 방향
      const [sx, sy] = sign[d.corner];
      const lim = Math.min(d.rect.w, d.rect.h) / 2;
      const nr = Math.max(0, Math.min(d.r0[d.corner] + (sx * dx + sy * dy) / 2, lim));
      d.radii = e.shiftKey ? [nr, nr, nr, nr] : d.r0.map((v: number, i: number) => i === d.corner ? nr : Math.min(v, lim));
      this.paintPage(d.page);
    } else if (d.kind === 'textsel') {
      d.x = x; d.y = y;
      if (this.V.sel) this.V.getText(page).then(td => { if (!this.V.sel) return; this.V.sel.b = { page, idx: (this.V as any).charAt(td, x, y, false) }; this.V.redrawSel(); });
    } else if (d.kind === 'ink' && page === d.page) {
      const last = d.pts[d.pts.length - 1];
      if (Math.hypot(x - last[0], y - last[1]) * this.V.zoom < 1.5) return;
      d.pts.push([x, y]); d.preview.setAttribute('points', d.pts.map((p: number[]) => p.join(',')).join(' '));
    } else if (d.kind === 'marquee' && page === d.page) {
      d.x = x; d.y = y;
      d.preview.setAttribute('x', Math.min(d.x0, x)); d.preview.setAttribute('y', Math.min(d.y0, y));
      d.preview.setAttribute('width', Math.abs(x - d.x0)); d.preview.setAttribute('height', Math.abs(y - d.y0));
      this.paintPage(d.page);
    } else if (d.kind === 'area' && page === d.page) {
      d.x = x; d.y = y;
      const p = d.preview, x0 = Math.min(d.x0, x), y0 = Math.min(d.y0, y), w = Math.abs(x - d.x0), hh = Math.abs(y - d.y0);
      if (p.tagName === 'line') { p.setAttribute('x2', x); p.setAttribute('y2', y); }
      else if (p.tagName === 'ellipse') { p.setAttribute('cx', x0 + w / 2); p.setAttribute('cy', y0 + hh / 2); p.setAttribute('rx', w / 2); p.setAttribute('ry', hh / 2); }
      else { p.setAttribute('x', x0); p.setAttribute('y', y0); p.setAttribute('width', w); p.setAttribute('height', hh); }
    }
  }
  private async up(_e: PointerEvent, _page: number, _x: number, _y: number) {
    const d = this.drag; this.drag = null; if (!d) return;
    const key = this.V.pages[d.page]?.key;
    try {
      if (d.kind === 'move' && d.copy && d.moved && this.sel) await this.copySel(d.dx, d.dy);
      else if (d.kind === 'move' && !d.moved && d.toggle) { this.toggleSel(d.toggle); this.paintPage(d.page); this.renderProps(); this.app.updateStatus(); }
      else if (d.kind === 'move' && d.moved && this.sel) await this.moveSel(d.dx, d.dy);
      else if (d.kind === 'resize' && this.sel?.kind === 'obj' && !this.sameRect(d.r, d.r0)) await this.resizeSel(d.r0, d.r, d.handle);
      else if (d.kind === 'corner' && this.sel?.kind === 'obj' && d.radii.some((v: number, i: number) => Math.abs(v - d.r0[i]) > 0.1)) await this.applyCorners(d.rect, d.radii);
      else if (d.kind === 'textsel') {
        const made = await this.markupFromSelection();
        // 고를 수 있는 글자가 없던 곳(스캔 문서·이미지 등)에서 형광펜을 끌면 네모로 칠한다
        if (!made && this.tool === 'highlight') {
          const r = { x: Math.min(d.x0, d.x), y: Math.min(d.y0, d.y), w: Math.abs(d.x - d.x0), h: Math.abs(d.y - d.y0) };
          if (r.w * this.V.zoom > 4 && r.h * this.V.zoom > 4) {
            const aid = await this.E.call<number>('addAnnot', [this.doc.id, key, { subtype: ANNOT.HIGHLIGHT, quads: [r], color: this.props.hl, opacity: this.props.opacity }]);
            this.annotEntry('형광펜', key, aid);
          }
        }
      }
      else if (d.kind === 'marquee') await this.marqueeDone(d);
      else if (d.kind === 'ink' && d.free) {
        const ch = await this.E.call<ObjChange>('addFree', [this.doc.id, key, { points: d.pts, stroke: this.props.stroke, width: this.props.width }]);
        this.objEntry('자유 곡선', ch); await this.afterCreate(d.page, ch.added[0]?.h);
      } else if (d.kind === 'ink' && d.pts.length > 1) {
        const id = await this.E.call<number>('addAnnot', [this.doc.id, key, { subtype: ANNOT.INK, ink: [d.pts], color: this.props.annotColor, width: this.props.width }]);
        this.annotEntry('펜', key, id);
      } else if (d.kind === 'area') {
        const r = { x: Math.min(d.x0, d.x), y: Math.min(d.y0, d.y), w: Math.abs(d.x - d.x0), h: Math.abs(d.y - d.y0) };
        const big = r.w > 3 || r.h > 3;
        if (this.tool === 'textbox') this.openTextBoxEditor(d.page, { x: r.x, y: r.y, w: Math.max(r.w, 120), h: Math.max(r.h, 30) });
        else if (big || this.tool === 'table') await this.areaDone(d.page, key, r, d);
      }
    } catch (err: any) { toast('작업에 실패했습니다: ' + err.message); }
    this.paintPage(d.page);
    // 끌기 미리보기는 바뀐 자리가 실제로 다시 그려진 뒤에 걷어낸다 (원래 자리로 튀었다 오는 깜빡임 방지)
    if (this.ghost) {
      const g = this.ghost;
      if (key !== undefined) await Promise.race([this.V.whenPainted(key), new Promise(r => setTimeout(r, 500))]);
      if (this.ghost === g) this.dropGhost();
    }
  }
  private async marqueeDone(d: any) {
    const r = { x: Math.min(d.x0, d.x), y: Math.min(d.y0, d.y), w: Math.abs(d.x - d.x0), h: Math.abs(d.y - d.y0) };
    if (r.w * this.V.zoom < 4 && r.h * this.V.zoom < 4) return;
    const page = d.page, key = this.V.pages[page].key;
    const [runs, objs] = await Promise.all([this.getRuns(page), this.getObjs(page)]);
    const inside = (q: Rect) => q.x >= r.x && q.y >= r.y && q.x + q.w <= r.x + r.w && q.y + q.h <= r.y + r.h;
    const got: Sel[] = [
      ...runs.filter(x => !x.invisible && inside(x.rect)).map(run => ({ kind: 'run', page, key, run }) as Sel),
      ...objs.filter(o => inside(o.rect) && !o.vis?.ghost && !o.bg).map(obj => ({ kind: 'obj', page, key, obj }) as Sel)];
    const all = d.add && this.sel?.page === page ? [...this.allSel()] : [];
    for (const g of got) if (!all.some(a => this.sameSel(a, g))) all.push(g);
    this.sel = all[0] || null; this.more = all.slice(1);
    this.renderProps(); this.app.updateStatus();
  }
  private dbl(_e: MouseEvent, page: number, x: number, y: number) {
    if (this.tool === 'select' || this.tool === 'editText' || this.tool === 'textbox') {
      this.openEditAt(page, x, y, false); return true;
    }
    if (this.tool === 'aselect') {
      const a = this.hitAnnot(page, x, y);
      if (a) { this.editAnnotContents(a); return true; }
    }
    return false;
  }

  /* ───────────── 되돌리기 ───────────── */
  private push(e: Entry) {
    if (!e.structural && !e.replaces && e.keys.length) { const id = this.doc.id; e.gens = Promise.all(e.keys.map(k => this.E.call<number>('pageGen', [id, k]))); e.gens.catch(() => {}); }
    this.undoS.push(e); if (this.undoS.length > 200) this.undoS.shift()?.dispose?.();
    this.clearStack(this.redoS); this.updateUndo(); this.app.markDirty();
  }
  /** 되돌리기 목록을 비우며, 들고 있던 페이지 복사본 등을 닫는다 */
  private clearStack(s: Entry[]) { for (const e of s.splice(0)) e.dispose?.(); }
  /** 탭을 닫을 때: 그 탭의 되돌리기 기록이 들고 있던 페이지 복사본을 닫는다 */
  disposeState(st?: { undoS?: Entry[]; redoS?: Entry[] }) { if (st?.undoS) this.clearStack(st.undoS); if (st?.redoS) this.clearStack(st.redoS); }
  private updateUndo() {
    this.undoBtn.disabled = !this.undoS.length; this.redoBtn.disabled = !this.redoS.length;
    this.undoBtn.title = keyText(this.undoS.length ? `실행 취소: ${this.undoS[this.undoS.length - 1].label} (Ctrl+Z)` : '실행 취소 (Ctrl+Z)');
    this.redoBtn.title = keyText(this.redoS.length ? `다시 실행: ${this.redoS[this.redoS.length - 1].label} (Ctrl+Y)` : '다시 실행 (Ctrl+Y)');
    this.countEl.textContent = this.undoS.length ? `변경 ${this.undoS.length}건` : '';
  }
  async undo() { await this.step(this.undoS, this.redoS, 'undo'); }
  async redo() { await this.step(this.redoS, this.undoS, 'redo'); }
  private async step(from: Entry[], to: Entry[], dir: 'undo' | 'redo') {
    await this.settleNudge();
    await this.commitPending();
    const e = from.pop(); if (!e) return;
    let ok: boolean | void = undefined;
    try {
      // 그 사이 페이지가 다시 열렸으면(페이지 삭제 후 복원, 모자이크·영역 삭제 실행 취소 등) 옛 객체 번호를 건드리지 않는다
      if (e.gens) { const was = await e.gens, now = await Promise.all(e.keys.map(k => this.E.call<number>('pageGen', [this.doc.id, k]))); if (now.some((g, i) => g !== was[i])) ok = false; }
      if (ok !== false) ok = await e[dir]();
    }
    catch (err: any) { from.push(e); toast(`“${e.label}” ${dir === 'undo' ? '실행 취소' : '다시 실행'}에 실패했습니다: ${err.message}`); return; }
    if (ok === false) { // 되돌릴 수 없는 기록은 버린다 (다시 눌러도 같은 오류가 나지 않게)
      e.dispose?.(); this.updateUndo();
      toast(`“${e.label}” 작업은 ${dir === 'undo' ? '실행 취소' : '다시 실행'}할 수 없습니다 (해당 페이지가 다시 생성되었습니다).`, 3600);
      this.sel = null; for (const k of e.keys) this.changed(k); this.renderProps();
      return;
    }
    to.push(e);
    this.sel = null;
    if (e.structural) { this.dropCaches(); await this.app.reloadPages(); }
    if (e.replaces) for (const k of e.keys) { this.runs.delete(k); this.objs.delete(k); this.annots.delete(k); } // 스크롤 위치·검색 결과는 그대로 둔다
    if (e.noPaint) for (const k of e.keys) { this.refreshInfo(k); const i = this.V.pages.findIndex(p => p.key === k); if (i >= 0) this.paintPage(i); } // 선택 상자 지우기
    else for (const k of e.keys) this.changed(k, e.keys.length === 1 && !e.structural && !e.replaces ? e.region : undefined);
    this.updateUndo(); this.renderProps(); this.refreshAnnotList();
    toast(`${dir === 'undo' ? '실행 취소' : '다시 실행'}: ${e.label}`, 1400);
  }
  /** ObjChange 하나를 되돌리기 묶음에 넣을 수 있는 엔트리로 (push는 하지 않음) */
  private objChange(ch: ObjChange) {
    const id = this.doc.id;
    return {
      undo: async () => { const a = await this.E.call('detach', [id, ch.key, ch.gen, ch.added]); const b = await this.E.call('attach', [id, ch.key, ch.gen, ch.removed]); return a !== false && b !== false; },
      redo: async () => { const a = await this.E.call('detach', [id, ch.key, ch.gen, ch.removed]); const b = await this.E.call('attach', [id, ch.key, ch.gen, ch.added]); return a !== false && b !== false; },
    };
  }
  private objEntry(label: string, ch: ObjChange, region?: Rect) {
    const id = this.doc.id;
    // 엔진이 알려 준 바뀐 영역(옮기기 전·후 객체)과 합친다. 엔진이 모르면(null) 부른 쪽 영역만
    if (ch.bounds) region = this.unionRect([region, ch.bounds]);
    this.push({
      label, keys: [ch.key], region,
      undo: async () => { const a = await this.E.call('detach', [id, ch.key, ch.gen, ch.added]); const b = await this.E.call('attach', [id, ch.key, ch.gen, ch.removed]); return a !== false && b !== false; },
      redo: async () => { const a = await this.E.call('detach', [id, ch.key, ch.gen, ch.removed]); const b = await this.E.call('attach', [id, ch.key, ch.gen, ch.added]); return a !== false && b !== false; },
    });
    this.changed(ch.key, region);
    for (const k of ch.also || []) this.changed(k);
    if (ch.also?.length) toast(`같은 양식을 함께 쓰는 다른 페이지 ${ch.also.length}곳도 함께 정리했습니다 (해당 페이지의 내용은 유지됩니다).`, 3600);
  }
  private annotEntry(label: string, key: number, aid: number) {
    const id = this.doc.id;
    this.push({ label, keys: [key], undo: () => this.E.call('setAnnotRemoved', [id, key, aid, true]), redo: () => this.E.call('setAnnotRemoved', [id, key, aid, false]) });
    this.changed(key); this.refreshAnnotList();
  }

  /* ───────────── 원본 글자 수정 ───────────── */
  private fontFor(run: TextRun) { return SERIF.test(run.font) ? '"Noto Serif KR", "Batang", "AppleMyungjo", serif' : '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif'; }
  private placeEditor(page: number, r: Rect, size: number, opts: { font: string; color: string; bold: boolean; text: string; minW?: number; caretEnd?: boolean; matchW?: number }) {
    const pe = this.V.pageEl(page); if (!pe) return null;
    const z = this.V.zoom, p = this.V.pages[page];
    const ta = h('textarea', { class: 'ed-text', spellcheck: 'false', 'aria-label': '텍스트 입력', wrap: 'off', cols: '1', rows: '1' }) as HTMLTextAreaElement;
    ta.value = opts.text;
    this.clearSelFor(page);
    Object.assign(ta.style, { left: r.x / p.w * 100 + '%', top: r.y / p.h * 100 + '%', fontSize: size * z + 'px', fontFamily: opts.font, color: opts.color, fontWeight: opts.bold ? '700' : '400', minWidth: (opts.minW || 40) * z + 'px', minHeight: size * 1.35 * z + 'px' });
    const fit = () => { ta.style.height = 'auto'; ta.style.width = 'auto'; ta.style.height = ta.scrollHeight + 'px'; ta.style.width = Math.max(ta.scrollWidth + size * z, (opts.minW || 0) * z) + 'px'; };
    ta.addEventListener('input', fit);
    pe.edit.append(ta); fit();
    // 보이는 대로 맞추기: 편집 칸의 HTML 글자 간격은 PDF 글자 간격과 달라, 특히 빈칸이 넓은 줄에서
    // 글자들이 실제 찍힌 자리와 어긋나 보인다. 편집 칸을 가로로 눌러 실제 글줄 폭에 맞춘다.
    if (opts.matchW && opts.text && !opts.text.includes('\n')) {
      const measure = h('span', { style: { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre', left: '-9999px', top: '0', fontFamily: opts.font, fontSize: size * z + 'px', fontWeight: opts.bold ? '700' : '400' } }) as HTMLSpanElement;
      measure.textContent = opts.text;
      pe.edit.append(measure);
      const natural = measure.getBoundingClientRect().width; measure.remove();
      if (natural > 1) {
        const k = Math.max(0.55, Math.min(1.8, (opts.matchW * z) / natural));
        if (Math.abs(k - 1) > 0.015) { ta.style.transformOrigin = '0 50%'; ta.style.transform = `scaleX(${k.toFixed(4)})`; }
      }
    }
    try { (document as any).fonts?.ready.then(() => { if (ta.isConnected) fit(); }); } catch { /* */ }
    const caret = () => { if (opts.caretEnd) { const n = ta.value.length; ta.setSelectionRange(n, n); } else ta.select(); };
    ta.focus(); caret();
    requestAnimationFrame(() => { if (document.activeElement !== ta) { ta.focus(); caret(); } });
    return ta;
  }
  /** 그 자리의 글자 줄(또는 글상자)을 바로 수정 상태로 연다. 런 정보가 아직 준비 안 됐으면 준비한 뒤 연다
   * (수정 직후 캐시가 비워져도 클릭 한 번에 열리게 — 전에는 첫 클릭이 무시됐다). */
  private async openEditAt(page: number, x: number, y: number, toastIfNone: boolean) {
    let runs = this.now(this.runs, page);
    if (!runs) { runs = await this.getRuns(page); if (!this.now(this.objs, page)) await this.getObjs(page); this.paintPage(page); if (this.editing || this.tool === 'addText') return; }
    const run = [...runs].reverse().find(r => inRect(r.rect, x, y, 1.5));
    if (run) { this.openRunEditor(page, run); return; }
    const obj = this.hitObj(page, x, y);
    if (obj?.type === 'textbox') { this.openTextBoxEditor(page, obj.rect, obj); return; }
    if (toastIfNone) toast('이 위치에는 편집할 수 있는 텍스트가 없습니다. 새 텍스트는 “텍스트 추가” 도구를 사용하세요.');
  }
  private openRunEditor(page: number, run: TextRun) {
    this.commitPending();
    const key = this.V.pages[page].key;
    if (run.angle) toast('기울어진 텍스트도 편집할 수 있으며, 입력란은 수평으로 표시됩니다.', 2200);
    const ta = this.placeEditor(page, { x: run.rect.x - 2, y: run.rect.y - run.size * 0.12, w: run.rect.w, h: run.rect.h }, run.size, { font: this.fontFor(run), color: run.color, bold: run.bold, text: run.text, minW: run.rect.w + 4, caretEnd: true, matchW: run.rect.w });
    if (!ta) return;
    ta.classList.add('cover');
    if (run.invisible) { ta.classList.add('ocr'); ta.title = '스캔 텍스트(OCR)를 편집합니다: 이미지 속 텍스트를 배경색으로 덮고 새 텍스트를 입력합니다'; }
    // 편집 중에도 Ctrl+B/I/U가 먹히게 (textarea가 단축키를 삼키지 않도록 가로챈다)
    ta.addEventListener('keydown', e => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'b' || k === 'i' || k === 'u')) {
        e.preventDefault(); e.stopPropagation();
        const kind = k === 'b' ? 'bold' : k === 'i' ? 'italic' : 'underline';
        const cur = kind === 'bold' ? run.bold : kind === 'italic' ? run.italic : run.underline;
        void this.setText(kind as 'bold' | 'italic' | 'underline', !cur);
      }
    });
    let done = false;
    const commit = async (cancel = false) => {
      if (done) return; done = true; this.editing = null;
      const text = ta.value.replace(/\s+$/, '');
      ta.remove();
      if (cancel || text === run.text) return;
      try {
        if (run.invisible) {
          // 스캔 글자: 그 자리 그림에서 종이색·글자색을 읽어 덮고 새로 쓴다
          // 그 자리 그림에서 글자 높이·굵기·명조/고딕을 읽어 최대한 비슷하게
          const st = await this.sampleColors(page, run.rect, run.text);
          const ch = await this.E.call<ObjChange>('editOcrRun', [this.doc.id, key, run.objs, text, { bg: st.bg, color: st.fg, font: st.serif ? 'nanum-myeongjo' : 'noto-sans', ink: st.ink, bold: st.bold, oldText: run.text }]);
          this.objEntry(text ? '스캔 텍스트 편집' : '스캔 텍스트 삭제', ch);
          return;
        }
        if (!text) { const ch = await this.E.call<ObjChange>('removeObjs', [this.doc.id, key, run.objs]); this.objEntry('텍스트 삭제', ch); return; }
        const hadU = run.uobjs?.length ? [...run.uobjs] : null;
        const ch = await this.E.call<ObjChange>('editRun', [this.doc.id, key, run.objs, text]);
        if (hadU) {
          // 밑줄이 있던 글줄을 고쳤으면: 옛 밑줄을 지우고 새 글줄 폭에 맞춰 다시 긋는다 (한 번의 되돌리기로)
          const entries = [this.objChange(ch)]; const keys = new Set<number>([ch.key]); const spans = [ch.bounds];
          const rm = await this.E.call<ObjChange>('removeObjs', [this.doc.id, key, hadU]);
          entries.push(this.objChange(rm)); keys.add(rm.key); spans.push(rm.bounds);
          this.runs.delete(key); // 새 글줄을 찾으려고 글자 줄 정보만 새로
          const nr = (await this.getRuns(page)).find(r => r.objs.includes(ch.added[0]?.h));
          if (nr) { const ad = await this.E.call<ObjChange>('underlineObjs', [this.doc.id, key, nr.objs, true]); entries.push(this.objChange(ad)); keys.add(ad.key); spans.push(ad.bounds); }
          const region = keys.size === 1 && !ch.also?.length ? this.knownUnion(spans) : undefined;
          this.pushGroup('텍스트 편집', [...keys], entries, region);
          for (const k of keys) this.changed(k, region);
        } else this.objEntry('텍스트 편집', ch);
        if (ch.substituted && !this.warnedSub) { this.warnedSub = true; toast('원본 글꼴에 없는 문자가 있어 해당 줄은 Noto Sans KR 글꼴로 삽입했습니다. 텍스트로 저장되어 검색·복사할 수 있습니다.', 5200); }
      } catch (e: any) { toast('텍스트를 편집할 수 없습니다: ' + e.message); }
    };
    this.bindEditorKeys(ta, commit);
    this.editing = { ta, commit, kind: 'run', at: { page, x: run.rect.x + Math.min(4, run.rect.w / 2), y: run.rect.y + run.rect.h / 2 } };
  }
  /**
   * 페이지 그림에서 그 자리 글자의 모양을 읽는다: 종이색·글자색, 글자가 실제로 찍힌 범위(ink, pt),
   * 굵기(획이 빽빽한가), 명조인가(세로 획이 가로 획보다 훨씬 굵은가)
   */
  private async sampleColors(page: number, r: Rect, text = ''): Promise<{ bg: string; fg: string; ink?: Rect; bold: boolean; serif: boolean }> {
    const k = 4, pad = 2;
    const ox = Math.max(0, r.x - pad), oy = Math.max(0, r.y - pad);
    const region = { x: ox * k, y: oy * k, w: (r.w + pad * 2) * k, h: (r.h + pad * 2) * k };
    try {
      const res: any = await this.E.call('render', [this.doc.id, page, k, region, false, false]);
      const c = document.createElement('canvas'); c.width = res.width; c.height = res.height;
      const g = c.getContext('2d', { willReadFrequently: true })!;
      if (res.bitmap) { g.drawImage(res.bitmap, 0, 0); res.bitmap.close(); } else g.putImageData(new ImageData(res.data, res.width, res.height), 0, 0);
      const W = c.width, H = c.height, d = g.getImageData(0, 0, W, H).data, n = W * H;
      const lum = new Float32Array(n); for (let i = 0; i < n; i++) lum[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
      const order = Array.from(lum.keys()).sort((a, b) => lum[a] - lum[b]);
      const avg = (idx: number[]) => '#' + [0, 1, 2].map(ch => Math.round(idx.reduce((sum, i) => sum + d[i * 4 + ch], 0) / Math.max(1, idx.length)).toString(16).padStart(2, '0')).join('');
      const bgIdx = order.slice(Math.floor(n * 0.6)), fgIdx = order.slice(0, Math.max(1, Math.floor(n * 0.06)));
      const bgL = bgIdx.reduce((a, i) => a + lum[i], 0) / bgIdx.length, fgL = fgIdx.reduce((a, i) => a + lum[i], 0) / fgIdx.length;
      const th = (bgL + fgL) / 2;
      // 글자가 찍힌 범위
      let x0 = W, y0 = H, x1 = -1, y1 = -1, dark = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (lum[y * W + x] < th) { dark++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < 0 || bgL - fgL < 40) return { bg: avg(bgIdx), fg: avg(fgIdx), bold: false, serif: false };
      // 획 굵기: 가로로 잰 검은 길이(=세로 획 굵기)와 세로로 잰 길이(=가로 획 굵기)
      const runs = (horiz: boolean) => { const out: number[] = []; const A = horiz ? H : W, B = horiz ? W : H; for (let a = 0; a < A; a++) { let len = 0; for (let b = 0; b <= B; b++) { const on = b < B && lum[horiz ? a * W + b : b * W + a] < th; if (on) len++; else if (len) { out.push(len); len = 0; } } } out.sort((p, q) => p - q); return out.length ? out[out.length >> 1] : 0; };
      const hRun = runs(true), vRun = runs(false);
      const inkArea = (x1 - x0 + 1) * (y1 - y0 + 1);
      // 굵기: 세로 획 굵기를 글자 높이에 견준 값 (보통 0.09~0.10, 굵게 0.12 넘음). 숫자·영문은 모양이 달라 문턱을 높인다
      const stroke = hRun / (y1 - y0 + 1), hangul = [...text].filter(ch => /[가-힣]/.test(ch)).length >= [...text.replace(/\s/g, '')].length * 0.5;
      void inkArea;
      return {
        bg: avg(bgIdx), fg: avg(fgIdx),
        ink: { x: ox + x0 / k, y: oy + y0 / k, w: (x1 - x0 + 1) / k, h: (y1 - y0 + 1) / k },
        bold: hangul ? stroke >= 0.115 : stroke >= 0.16,
        serif: vRun > 0 && hRun / vRun > 1.55,
      };
    } catch { return { bg: '#ffffff', fg: '#1a1a1a', bold: false, serif: false }; }
  }
  private openNewTextEditor(page: number, x: number, y: number) {
    this.commitPending();
    const key = this.V.pages[page].key;
    const ta = this.placeEditor(page, { x, y, w: 0, h: 0 }, this.props.fontSize, { font: fontCss(this.props.font), color: this.props.textColor, bold: this.props.bold, text: '', minW: 60 });
    if (!ta) return;
    ta.classList.add('new');
    const restyle = () => Object.assign(ta.style, { fontSize: this.props.fontSize * this.V.zoom + 'px', fontFamily: fontCss(this.props.font), color: this.props.textColor, fontWeight: this.props.bold ? '700' : '400' });
    let done = false;
    const commit = async (cancel = false) => {
      if (done) return; done = true; this.editing = null;
      const text = ta.value.replace(/\s+$/, ''); ta.remove();
      if (cancel || !text) return;
      try {
        await ensureFont(this.app, this.props.font);
        const ch = await this.E.call<ObjChange>('addText', [this.doc.id, key, { x: x + 1.5, y: y - 1, text, size: this.props.fontSize, color: this.props.textColor, bold: this.props.bold, font: this.props.font }]);
        this.objEntry('텍스트 추가', ch);
        await this.afterCreate(page, ch.added[0]?.h, 'run'); // 넣은 글자를 선택해 둔다 → 바로 색·크기·글꼴을 바꿀 수 있다
        this.app.status.querySelector('.st-hint')!.textContent = '삽입한 텍스트가 선택되었습니다 · 상단에서 색·크기·글꼴을 변경할 수 있습니다';
      } catch (e: any) { toast('텍스트를 삽입할 수 없습니다: ' + e.message); }
    };
    this.bindEditorKeys(ta, commit);
    this.editing = { ta, commit, kind: 'new', restyle };
  }
  /** 글상자 입력: 폭이 정해진 상자 안에서 줄이 바뀐다 */
  private openTextBoxEditor(page: number, r: Rect, existing?: PageObjInfo) {
    this.commitPending();
    const pe = this.V.pageEl(page); if (!pe) return;
    const key = this.V.pages[page].key, p = this.V.pages[page], z = this.V.zoom;
    const m = existing?.meta;
    if (m) Object.assign(this.props, { font: m.font || 'noto-sans', textColor: m.color, fontSize: m.size, bold: !!m.bold, align: m.align || 'left', border: m.border || '', tbFill: m.fill || '' });
    const ta = h('textarea', { class: 'ed-text box', spellcheck: 'false', 'aria-label': '텍스트 상자 내용' }) as HTMLTextAreaElement;
    this.clearSelFor(page);
    ta.value = m?.text || '';
    const restyle = () => Object.assign(ta.style, {
      left: r.x / p.w * 100 + '%', top: r.y / p.h * 100 + '%', width: r.w * z + 'px', minHeight: r.h * z + 'px',
      fontSize: this.props.fontSize * z + 'px', fontFamily: fontCss(this.props.font), color: this.props.textColor, fontWeight: this.props.bold ? '700' : '400',
      textAlign: this.props.align, padding: 6 * z + 'px', background: this.props.tbFill || 'rgba(255,255,255,.92)', borderColor: this.props.border || 'var(--edit)', lineHeight: '1.3', whiteSpace: 'pre-wrap',
    });
    const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.max(ta.scrollHeight, r.h * z) + 'px'; };
    restyle(); ta.addEventListener('input', fit);
    pe.edit.append(ta); fit();
    const place = () => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); };
    place(); requestAnimationFrame(() => { if (document.activeElement !== ta) place(); });
    this.renderProps();
    let done = false;
    const commit = async (cancel = false) => {
      if (done) return; done = true; this.editing = null;
      const text = ta.value.replace(/\s+$/, ''); ta.remove();
      if (cancel) return;
      try {
        await ensureFont(this.app, this.props.font);
        const spec = { ...(m || {}), x: r.x, y: r.y, w: r.w, minH: m?.minH ?? r.h, text, font: this.props.font, size: this.props.fontSize, color: this.props.textColor, bold: this.props.bold, align: this.props.align, border: this.props.border, bw: m?.bw ?? 1, fill: this.props.tbFill, pad: 6 };
        if (existing && !text) { const ch = await this.E.call<ObjChange>('removeObjs', [this.doc.id, key, existing.objs]); this.objEntry('텍스트 상자 삭제', ch); this.sel = null; return; }
        if (!text) return;
        // 열었다가 아무것도 바꾸지 않고 나가면 기록을 남기지 않는다
        if (existing && m && text === (m.text || '').replace(/\s+$/, '') && spec.font === (m.font || 'noto-sans') && spec.size === m.size && spec.color === m.color && !!spec.bold === !!m.bold && spec.align === (m.align || 'left') && (spec.border || '') === (m.border || '') && (spec.fill || '') === (m.fill || '')) { this.paintPage(page); return; }
        const ch = await this.E.call<ObjChange>(existing ? 'replaceTextBox' : 'addTextBox', existing ? [this.doc.id, key, existing.objs, spec] : [this.doc.id, key, spec]);
        this.objEntry(existing ? '텍스트 상자 편집' : '텍스트 상자', ch);
        if (existing) await this.reselectObj(page, ch.added[0]?.h); else await this.afterCreate(page, ch.added[0]?.h);
      } catch (e: any) { toast('텍스트 상자를 삽입할 수 없습니다: ' + e.message); }
    };
    ta.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); commit(true); } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); } });
    ta.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== ta && !document.activeElement?.closest('.ribbon-wrap')) commit(); }, 0));
    ta.addEventListener('pointerdown', e => e.stopPropagation());
    this.editing = { ta, commit, kind: 'box', restyle };
  }
  private bindEditorKeys(ta: HTMLTextAreaElement, commit: (c?: boolean) => Promise<void>) {
    ta.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); commit(true); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); commit(); }
    });
    ta.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== ta && !document.activeElement?.closest('.ribbon-wrap')) commit(); }, 0));
    ta.addEventListener('pointerdown', e => e.stopPropagation());
  }

  /* ───────────── 선택한 것 옮기기 / 크기 / 삭제 ───────────── */
  private selObjs(): number[] { return this.allSel().flatMap(s => s.kind === 'run' ? [...s.run.objs, ...(s.run.uobjs || [])] : s.kind === 'obj' ? (s.obj.objs || [s.obj.h]) : []); }
  private nudgeRegion: Rect | undefined; private nudgeRegionKey = 0;
  private async moveSel(dx: number, dy: number, merge = false, defer = false) {
    const s = this.sel; if (!s || s.kind === 'annot') return;
    const id = this.doc.id, key = s.key, objs = this.selObjs();
    const gen = await this.E.call<number>('pageGen', [id, key]);
    const tr: any = await this.E.call('transformObjs', [id, key, gen, objs, dx, dy]);
    for (const k of tr?.also || []) this.changed(k);
    // 다시 그릴 범위: 옮기기 전 자리 + 옮긴 뒤 자리 (둘 다 덮어야 잔상이 안 남는다)
    const spans: Rect[] = [];
    for (const x of this.allSel()) { const r = this.rectOf(x); spans.push({ ...r }, { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }); }
    const region = this.unionRect(spans);
    const shift = (r: Rect) => { r.x += dx; r.y += dy; };
    for (const x of this.allSel()) shift(this.rectOf(x));
    if (merge && this.undoS.length && (this.undoS[this.undoS.length - 1] as any).nudgeKey === objs.join()) {
      const last: any = this.undoS[this.undoS.length - 1]; last.dx += dx; last.dy += dy; last.region = last.region && this.unionRect([last.region, region]);
    } else {
      const entry: any = {
        label: '이동', keys: [key], nudgeKey: objs.join(), dx, dy, region: tr?.also?.length ? undefined : region,
        undo: () => this.E.call('transformObjs', [id, key, gen, objs, -entry.dx, -entry.dy]),
        redo: () => this.E.call('transformObjs', [id, key, gen, objs, entry.dx, entry.dy]),
      };
      this.push(entry);
    }
    const keep = this.sel, keepMore = this.more;
    if (defer) {
      // 방향키로 빠르게 옮길 때: 선택 상자는 바로 따라오게 하고(가벼움), 페이지 다시 그리기는 잠깐 멈춘 뒤 한 번만 한다
      this.paintPage(s.page);
      clearTimeout(this.nudgeRaster);
      // 빠르게 여러 번 누르면 그동안 지나온 자리를 모두 합쳐 한 번에 다시 그린다 (마지막 한 칸만 그리면 앞 자리에 잔상이 남는다)
      const all = this.nudgeRegion = this.nudgeRegion && this.nudgeRegionKey === key ? this.unionRect([this.nudgeRegion, region]) : region;
      this.nudgeRegionKey = key;
      this.nudgeRaster = window.setTimeout(() => {
        this.nudgeRaster = 0; this.nudgeRegion = undefined;
        const same = this.sel === keep; // 그 사이 삭제·Esc·다른 선택을 했으면 선택을 되살리지 않는다
        this.changed(key, all);
        if (same) { this.sel = keep; this.more = keepMore; }
        this.paintPage(s.page);
      }, 120);
    } else {
      this.changed(key, region);
      this.sel = keep; this.more = keepMore; this.paintPage(s.page);
    }
  }
  /** 고른 것을 (dx,dy)만큼 떨어진 자리에 복사해 붙인다. 복사본이 새로 선택된다. */
  private async copySel(dx: number, dy: number) {
    const s = this.sel; if (!s || s.kind === 'annot') return;
    const id = this.doc.id, key = s.key, objs = this.selObjs();
    if (!objs.length) return;
    const gen = await this.E.call<number>('pageGen', [id, key]);
    const ch = await this.E.call<ObjChange | false>('cloneObjs', [id, key, gen, objs]);
    if (!ch || !ch.added?.length) { toast('이 항목은 복사할 수 없습니다.'); this.paintPage(s.page); return; }
    const handles = ch.added.map(a => a.h);
    if (dx || dy) await this.E.call('transformObjs', [id, key, ch.gen, handles, dx, dy]);
    // 다시 그릴 범위: 복사본이 놓일 자리 (원본 자리 + 옮긴 거리)
    const region = this.unionRect(this.allSel().map(x => { const r = this.rectOf(x); return { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }; }));
    this.objEntry('복사', ch, region);
    // 새로 만든 복사본을 고른 상태로
    const fresh = await this.getObjs(s.page);
    const sels = handles.map(hd => fresh.find(o => o.h === hd || o.objs?.includes(hd))).filter((o): o is PageObjInfo => !!o)
      .map(o => ({ kind: 'obj', page: s.page, key, obj: o }) as Sel);
    if (sels.length) { this.sel = sels[0]; this.more = sels.slice(1); }
    this.paintPage(s.page); this.renderProps(); this.app.updateStatus();
  }
  /** 정렬 메뉴 열기. 여러 개면 서로 기준(선택 영역), 하나면 페이지 기준으로 맞춘다 */
  alignMenu(ev: MouseEvent) {
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    const n = this.allSel().filter(x => x.kind !== 'annot').length;
    const items: Parameters<typeof menu>[1] = [
      { label: '왼쪽 맞춤', icon: 'alignLeft', action: () => this.alignSel('left') },
      { label: '가로 가운데 맞춤', icon: 'alignHCenter', action: () => this.alignSel('hcenter') },
      { label: '오른쪽 맞춤', icon: 'alignRight', action: () => this.alignSel('right') },
      '-',
      { label: '위 맞춤', icon: 'alignTop', action: () => this.alignSel('top') },
      { label: '세로 가운데 맞춤', icon: 'alignVCenter', action: () => this.alignSel('vcenter') },
      { label: '아래 맞춤', icon: 'alignBottom', action: () => this.alignSel('bottom') },
    ];
    if (n >= 3) items.push('-',
      { label: '가로 균등 분배', icon: 'distH', action: () => this.alignSel('hdist') },
      { label: '세로 균등 분배', icon: 'distV', action: () => this.alignSel('vdist') });
    menu({ x: r.left, y: r.bottom + 4 }, items);
  }
  /** 고른 객체들을 맞춘다 (주석 제외: 이동과 같은 대상) */
  private async alignSel(mode: 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom' | 'hdist' | 'vdist') {
    const items = this.allSel().filter(x => x.kind !== 'annot');
    if (!items.length) { toast('정렬할 객체를 선택하세요.'); return; }
    const dist = mode === 'hdist' || mode === 'vdist';
    if (dist && items.length < 3) { toast('균등 분배하려면 3개 이상 선택해야 합니다.'); return; }
    const page = items[0].page, key = items[0].key, id = this.doc.id;
    const rects = items.map(x => this.rectOf(x));
    const L = Math.min(...rects.map(r => r.x)), R = Math.max(...rects.map(r => r.x + r.w));
    const T = Math.min(...rects.map(r => r.y)), B = Math.max(...rects.map(r => r.y + r.h));
    let bL = L, bR = R, bT = T, bB = B;
    if (items.length === 1) { const p = this.V.pages[page]; bL = 0; bT = 0; bR = p.w; bB = p.h; } // 하나면 페이지 기준
    const cx = (bL + bR) / 2, cy = (bT + bB) / 2;
    const deltas = rects.map(() => ({ dx: 0, dy: 0 }));
    if (!dist) {
      rects.forEach((r, i) => {
        if (mode === 'left') deltas[i].dx = bL - r.x;
        else if (mode === 'right') deltas[i].dx = bR - (r.x + r.w);
        else if (mode === 'hcenter') deltas[i].dx = cx - (r.x + r.w / 2);
        else if (mode === 'top') deltas[i].dy = bT - r.y;
        else if (mode === 'bottom') deltas[i].dy = bB - (r.y + r.h);
        else if (mode === 'vcenter') deltas[i].dy = cy - (r.y + r.h / 2);
      });
    } else {
      // 고르게 벌리기: 양 끝은 그대로 두고 사이 간격을 같게 (물체 크기를 뺀 빈 공간을 고르게 나눔)
      const horiz = mode === 'hdist';
      const sz = (r: Rect) => horiz ? r.w : r.h;
      const order = rects.map((_, i) => i).sort((a, b) => horiz ? (rects[a].x + rects[a].w / 2) - (rects[b].x + rects[b].w / 2) : (rects[a].y + rects[a].h / 2) - (rects[b].y + rects[b].h / 2));
      const span = horiz ? (R - L) : (B - T);
      const gap = (span - order.reduce((s, i) => s + sz(rects[i]), 0)) / (order.length - 1);
      let cur = horiz ? L : T;
      for (const i of order) { const r = rects[i]; if (horiz) deltas[i].dx = cur - r.x; else deltas[i].dy = cur - r.y; cur += sz(r) + gap; }
    }
    const handlesOf = (x: Sel) => x.kind === 'run' ? x.run.objs : x.kind === 'obj' ? (x.obj.objs || [x.obj.h]) : [];
    const moves = items.map((x, i) => ({ objs: handlesOf(x), dx: deltas[i].dx, dy: deltas[i].dy }))
      .filter(m => m.objs.length && (Math.abs(m.dx) > 0.01 || Math.abs(m.dy) > 0.01));
    if (!moves.length) return;
    const gen = await this.E.call<number>('pageGen', [id, key]);
    const spans: (Rect | null)[] = []; const also = new Set<number>();
    const apply = async (sign: number) => {
      for (const m of moves) await this.E.call('transformObjs', [id, key, gen, m.objs, sign * m.dx, sign * m.dy]);
    };
    for (const m of moves) { const tr: any = await this.E.call('transformObjs', [id, key, gen, m.objs, m.dx, m.dy]); spans.push(tr?.bounds ?? null); for (const k of tr?.also || []) also.add(k); }
    // 다시 그릴 범위: 옮긴 객체들의 전·후 자리 (양식에서 꺼낸 경우 등 모르면 전체)
    const region = also.size ? undefined : this.knownUnion(spans);
    items.forEach((x, i) => { const r = this.rectOf(x); r.x += deltas[i].dx; r.y += deltas[i].dy; });
    const keep = this.sel, keepMore = this.more;
    this.push({ label: '정렬', keys: [key], region, undo: () => apply(-1), redo: () => apply(1) });
    for (const k of also) this.changed(k);
    this.changed(key, region); this.sel = keep; this.more = keepMore; this.paintPage(page); this.renderProps();
  }
  /** 겹친 순서 바꾸기 (선택한 것 모두) */
  async arrange(how: 'front' | 'back' | 'forward' | 'backward') {
    const s = this.sel; if (!s || s.kind === 'annot') return;
    const id = this.doc.id, key = s.key, objs = this.selObjs(), keepSel = this.sel, keepMore = this.more;
    try {
      const r = await this.E.call<{ before: { h: number; idx: number }[]; also: number[]; changed: boolean }>('reorder', [id, key, objs, how]);
      for (const k of r.also) this.changed(k);
      if (!r.changed) { toast(how === 'forward' ? '이미 맨 앞에 배치되어 있습니다.' : how === 'backward' ? '이미 맨 뒤에 배치되어 있습니다.' : '배치 순서가 변경되지 않았습니다.'); return; }
      const label = { front: '맨 앞으로 가져오기', back: '맨 뒤로 보내기', forward: '앞으로 가져오기', backward: '뒤로 보내기' }[how];
      this.push({ label, keys: [key], undo: () => this.E.call('restoreOrder', [id, key, r.before]), redo: () => this.E.call('reorder', [id, key, objs, how]) });
      this.changed(key);
      this.sel = keepSel; this.more = keepMore; this.paintPage(s.page); this.renderProps();
    } catch (e: any) { toast('배치 순서를 변경할 수 없습니다: ' + e.message); }
  }
  private arrangeMenu(ev: MouseEvent) {
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    const k = (id: string) => this.app.shortcuts.label(id);
    menu({ x: r.left, y: r.bottom + 4 }, [
      { label: '맨 앞으로 가져오기', icon: 'front', hint: k('arrangeFront'), action: () => this.arrange('front') },
      { label: '앞으로 가져오기', icon: 'up', hint: k('arrangeForward'), action: () => this.arrange('forward') },
      { label: '뒤로 보내기', icon: 'down', hint: k('arrangeBackward'), action: () => this.arrange('backward') },
      { label: '맨 뒤로 보내기', icon: 'back', hint: k('arrangeBack'), action: () => this.arrange('back') },
    ]);
  }
  /** 남아 있는 방향키 이동을 마치고, 미뤄 둔 다시 그리기를 바로 한다 */
  private async settleNudge() { await this.nudgeQ; this.flushNudge(); }
  private flushNudge(discard = false) {
    if (!this.nudgeRaster) return;
    clearTimeout(this.nudgeRaster); this.nudgeRaster = 0;
    const r = this.nudgeRegion, k = this.nudgeRegionKey; this.nudgeRegion = undefined;
    if (r && !discard) this.changed(k, r);
  }
  async deleteSel() {
    await this.settleNudge();
    const s = this.sel; if (!s) return;
    const objs = this.selObjs(), many = this.more.length;
    // 다시 그릴 범위: 지우기 전에 고른 것들의 자리 (지우고 나면 자리를 알 수 없다)
    const region = this.unionRect(this.allSel().map(x => this.rectOf(x)));
    this.sel = null; this.more = [];
    try {
    if (s.kind === 'annot') {
      if (await this.E.call('setAnnotRemoved', [this.doc.id, s.key, s.annot.id, true]) === false) { toast('주석을 삭제할 수 없습니다. 목록을 새로 고쳤습니다.'); this.refreshAnnotList(); return; }
      const id = this.doc.id;
      this.push({ label: '주석 삭제', keys: [s.key], undo: () => this.E.call('setAnnotRemoved', [id, s.key, s.annot.id, false]), redo: () => this.E.call('setAnnotRemoved', [id, s.key, s.annot.id, true]) });
      this.changed(s.key, region); this.refreshAnnotList();
    } else {
      const ch = await this.E.call<ObjChange>('removeObjs', [this.doc.id, s.key, objs]);
      this.objEntry(many ? `${many + 1}개 삭제` : s.kind === 'run' ? '텍스트 삭제' : '객체 삭제', ch, region);
    }
    } catch (e: any) { toast('삭제에 실패했습니다: ' + (e?.message || e)); this.changed(s.key); }
    this.renderProps(); this.app.updateStatus();
  }

  /* ───────────── 영역 도구 ───────────── */
  private async areaDone(page: number, key: number, r: Rect, d: { x0: number; y0: number; x: number; y: number }) {
    const t = this.tool, P = this.props, id = this.doc.id;
    if (t === 'rect' || t === 'ellipse' || t === 'line') {
      const spec: any = t === 'line'
        ? { kind: 'line', x: d.x0, y: d.y0, w: d.x - d.x0, h: d.y - d.y0, stroke: P.stroke, width: P.width }
        : { kind: t, ...r, stroke: P.stroke, width: P.width, fill: P.fill === 'same' ? P.stroke : P.fill || undefined };
      const ch = await this.E.call<ObjChange>('addShape', [id, key, spec]);
      // 다시 그릴 범위: 새 도형 자리 (선 굵기만큼 여유를 둔다)
      const pad = (P.width || 1) + 1;
      const bx = t === 'line' ? Math.min(d.x0, d.x) : r.x, by = t === 'line' ? Math.min(d.y0, d.y) : r.y;
      const bw = t === 'line' ? Math.abs(d.x - d.x0) : r.w, bh = t === 'line' ? Math.abs(d.y - d.y0) : r.h;
      const region: Rect = { x: bx - pad, y: by - pad, w: bw + pad * 2, h: bh + pad * 2 };
      this.objEntry(t === 'line' ? '선' : t === 'rect' ? '사각형' : '원', ch, region);
      await this.afterCreate(page, ch.added[0]?.h); // 방금 그린 도형을 선택해 둔다 → 색·굵기·크기를 바로 수정할 수 있다
    } else if (t === 'redact') {
      const textOnly = P.redactWhat === 'text';
      if (!(await confirmBox(textOnly ? '영역의 텍스트만 삭제' : '영역 삭제', (textOnly ? '선택한 영역의 텍스트만 PDF에서 실제로 삭제합니다. 이미지·선·표 테두리는 유지됩니다.' : '선택한 영역의 텍스트·이미지·선을 PDF에서 실제로 삭제합니다. 내용을 덮어 가리는 방식이 아니므로 개인정보 삭제에 적합합니다.') + ' 저장하면 삭제한 내용은 파일에 남지 않습니다 (저장 전에는 Ctrl+Z로 실행 취소할 수 있습니다).', '삭제', true))) return;
      // 되돌리기용으로 지우기 전·후 페이지를 따로 복사해 둔다 (이 복사본은 저장되지 않는다)
      const before = await this.E.call<number>('snapshotPage', [id, key]);
      if (textOnly) await this.E.call('redactText', [id, key, r]);
      else await this.E.call('redact', [id, key, r, P.redactFill === 'black' ? '#000000' : null]);
      const after = await this.E.call<number>('snapshotPage', [id, key]);
      this.push({
        label: textOnly ? '영역의 텍스트 삭제' : '영역 삭제', keys: [key], replaces: true,
        undo: () => this.E.call('replacePage', [id, key, before]),
        redo: () => this.E.call('replacePage', [id, key, after]),
        dispose: () => { this.E.call('closeSnapshot', [before]); this.E.call('closeSnapshot', [after]); },
      });
      this.changed(key); this.app.markDirty();
      toast(textOnly ? '영역의 텍스트를 삭제했습니다. (Ctrl+Z로 실행 취소)' : '영역의 내용을 삭제했습니다. (Ctrl+Z로 실행 취소)');
    } else if (t === 'mosaic') {
      await this.mosaic(page, key, r);
    } else if (t === 'arect' || t === 'aellipse') {
      const aid = await this.E.call<number>('addAnnot', [id, key, { subtype: t === 'arect' ? ANNOT.SQUARE : ANNOT.CIRCLE, rect: r, color: P.annotColor, width: P.width }]);
      this.annotEntry(t === 'arect' ? '사각형 표시' : '타원 표시', key, aid);
    } else if (t === 'table') {
      await this.tableDialog(page, key, r);
    }
  }

  /** 영역을 모자이크 그림으로 바꾼다: 화면대로 그려 칸마다 평균 색으로 칠하고, 원래 내용은 실제로 지운 뒤 그 자리에 그림을 넣는다 */
  private async mosaic(page: number, key: number, r: Rect) {
    const id = this.doc.id, k = 3;
    const res: any = await this.E.call('render', [id, page, k, { x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k }, false, false]);
    const W = res.width, H = res.height;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true })!;
    if (res.bitmap) { g.drawImage(res.bitmap, 0, 0); res.bitmap.close(); } else g.putImageData(new ImageData(res.data, W, H), 0, 0);
    pixelate(g, W, H, Math.max(4, Math.round(this.props.mosaicSize * k)));
    const blob = await new Promise<Blob | null>(ok => c.toBlob(ok, 'image/png'));
    if (!blob) throw new Error('모자이크 이미지를 생성할 수 없습니다');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const before = await this.E.call<number>('snapshotPage', [id, key]);
    try {
      await this.E.call('redact', [id, key, r, null]);
      await this.E.call('addImage', [id, key, { bytes, kind: 'png', x: res.x / k, y: res.y / k, w: W / k, h: H / k }]);
    } catch (e) { await this.E.call('replacePage', [id, key, before]); this.E.call('closeSnapshot', [before]); throw e; }
    const after = await this.E.call<number>('snapshotPage', [id, key]);
    this.push({
      label: '모자이크', keys: [key], replaces: true,
      undo: () => this.E.call('replacePage', [id, key, before]),
      redo: () => this.E.call('replacePage', [id, key, after]),
      dispose: () => { this.E.call('closeSnapshot', [before]); this.E.call('closeSnapshot', [after]); },
    });
    this.changed(key); this.app.markDirty();
    toast('모자이크 처리했습니다. 원본 내용은 삭제되었습니다. (Ctrl+Z로 실행 취소)');
  }

  /* ───────────── 표 ───────────── */
  private async tableDialog(page: number, key: number, r: Rect) {
    const p = this.V.pages[page];
    if (r.w < 40 || r.h < 20) { const w = Math.min(360, p.w - r.x - 20); r = { x: r.x, y: r.y, w: Math.max(120, w), h: 66 }; }
    const rows = h('input', { class: 'field num', type: 'number', value: '3', min: '1', max: '60' });
    const cols = h('input', { class: 'field num', type: 'number', value: '3', min: '1', max: '20' });
    const head = h('input', { type: 'checkbox', checked: '' });
    const res = await dialog({
      title: '표 삽입', body: h('div', { class: 'form grid2' }, h('label', { class: 'lbl' }, '행 수'), rows, h('label', { class: 'lbl' }, '열 수'), cols, h('label', { class: 'chk' }, head, ' 첫 행을 머리글 행으로 (배경색·굵게)')),
      buttons: [{ label: '취소', value: false }, { label: '다음: 내용 입력', value: true, primary: true }],
      collect: () => ({ rows: +rows.value, cols: +cols.value, head: (head as HTMLInputElement).checked }),
    });
    if (!res?.value) return;
    const R = Math.max(1, Math.min(60, res.data.rows | 0)), C = Math.max(1, Math.min(20, res.data.cols | 0));
    const rowH = Math.max(this.props.fontSize * 1.9, r.h / R);
    this.openTableEditor(page, key, { x: r.x, y: r.y, w: r.w, h: rowH * R }, R, C, res.data.head);
  }
  private tableState: any = null;
  private openTableEditor(page: number, key: number, r: Rect, R: number, C: number, head: boolean) {
    this.closeTableEditor();
    const grid = h('div', { class: 'tbl-grid', style: { gridTemplateColumns: `repeat(${C}, 1fr)` } });
    for (let i = 0; i < R * C; i++) grid.append(h('textarea', { class: 'tbl-cell' + (head && i < C ? ' head' : ''), rows: '1', 'aria-label': `${Math.floor(i / C) + 1}행 ${i % C + 1}열`, spellcheck: 'false' }));
    const bar = h('div', { class: 'tbl-bar' },
      h('button', { class: 'btn sm', type: 'button', onclick: () => this.closeTableEditor() }, '취소'),
      h('button', { class: 'btn sm primary', type: 'button', onclick: () => this.commitTable() }, icon('check'), '표 삽입'));
    this.tableEd = h('div', { class: 'tbl-ed no-view-pointer' }, grid, bar);
    this.tableState = { page, key, r, R, C, head };
    this.V.pageEl(page)?.edit.append(this.tableEd);
    this.layoutTableEditor();
    (grid.firstElementChild as HTMLElement).focus();
    this.tableEd.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') this.closeTableEditor(); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) this.commitTable(); });
  }
  private layoutTableEditor() {
    const s = this.tableState; if (!s || !this.tableEd) return;
    const p = this.V.pages[s.page];
    Object.assign(this.tableEd.style, { left: s.r.x / p.w * 100 + '%', top: s.r.y / p.h * 100 + '%', width: s.r.w / p.w * 100 + '%' });
    this.tableEd.querySelectorAll('.tbl-cell').forEach(c => Object.assign((c as HTMLElement).style, { fontSize: this.props.fontSize * this.V.zoom + 'px', height: s.r.h / s.R * this.V.zoom + 'px' }));
  }
  private closeTableEditor() { this.tableEd?.remove(); this.tableEd = null; this.tableState = null; }
  private async commitTable() {
    const s = this.tableState; if (!s || !this.tableEd) return;
    const vals = [...this.tableEd.querySelectorAll('.tbl-cell')].map(c => (c as HTMLTextAreaElement).value);
    const cells: string[][] = []; for (let i = 0; i < s.R; i++) cells.push(vals.slice(i * s.C, i * s.C + s.C));
    this.closeTableEditor();
    const P = this.props;
    try {
      const ch = await this.E.call<ObjChange>('addTable', [this.doc.id, s.key, {
        x: s.r.x, y: s.r.y, cols: Array(s.C).fill(s.r.w / s.C), rows: Array(s.R).fill(s.r.h / s.R), cells,
        fontSize: P.fontSize, color: '#1a1a1a', border: P.stroke === '#d0342c' ? '#3a3f4b' : P.stroke, borderWidth: Math.min(P.width, 1.5), padding: 4, font: P.font,
        headerFill: s.head ? '#e9edf5' : undefined, headerBold: s.head,
      }]);
      this.objEntry('표 삽입', ch);
      if (!this.toolLock) this.setTool('select');
      toast('표를 삽입했습니다. 셀 텍스트는 “텍스트 편집” 도구로 수정할 수 있습니다.');
    } catch (e: any) { toast('표를 삽입할 수 없습니다: ' + e.message); }
  }

  /* ───────────── 이미지 / 서명 ───────────── */
  private pickImage() {
    const i = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp' });
    i.onchange = () => { if (i.files?.[0]) this.dropImages([i.files[0]]); };
    i.click();
  }
  async dropImages(files: File[]) { for (const f of files) await this.insertImage(f); }
  private async insertImage(blob: Blob, opts: { widthPt?: number } = {}) {
    try {
      const bmp = await createImageBitmap(blob);
      const max = 3000, k = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
      const jpg = blob.type === 'image/jpeg';
      const out: Blob = await new Promise(res => c.toBlob(b => res(b!), jpg ? 'image/jpeg' : 'image/png', 0.92));
      const bytes = new Uint8Array(await out.arrayBuffer());
      const page = this.V.current, key = this.V.pages[page].key, p = this.V.pages[page];
      let w = opts.widthPt || Math.min(p.w * 0.45, c.width * 0.6); let hh = w * c.height / c.width;
      if (hh > p.h * 0.6) { hh = p.h * 0.6; w = hh * c.width / c.height; }
      const s = this.V.slots[page], vt = Math.max(0, (this.V.el.scrollTop - s.top) / this.V.zoom), vb = Math.min(p.h, (this.V.el.scrollTop + this.V.el.clientHeight - s.top) / this.V.zoom);
      const rect = { x: (p.w - w) / 2, y: Math.max(8, Math.min(p.h - hh - 8, (vt + vb) / 2 - hh / 2)), w, h: hh };
      const ch = await this.E.call<ObjChange>('addImage', [this.doc.id, key, { bytes, kind: jpg ? 'jpg' : 'png', ...rect }]);
      this.objEntry('이미지 삽입', ch);
      this.setTool('select');
      this.sel = { kind: 'obj', page, key, obj: { h: ch.added[0].h, type: 'image', rect } };
      this.paintPage(page); this.renderProps();
      toast('이미지를 삽입했습니다. 드래그하여 이동하고, 모서리·가장자리 핸들로 크기를 조절합니다 (비율 유지는 상단에서 설정).');
    } catch (e: any) { toast('이미지를 삽입할 수 없습니다: ' + e.message); }
  }
  private async signature() {
    type SP = { x: number; y: number; t: number };
    const c = h('canvas', { class: 'sign-pad', width: '1200', height: '420' }) as HTMLCanvasElement;
    const g = c.getContext('2d', { willReadFrequently: true })!;
    let color = '#1b2a6b', texture = true;
    const strokes: SP[][] = []; let cur: SP[] | null = null;
    const cr = (a: number, b: number, c2: number, d: number, t: number) => { const t2 = t * t, t3 = t2 * t; return 0.5 * (2 * b + (-a + c2) * t + (2 * a - 5 * b + 4 * c2 - d) * t2 + (-a + 3 * b - 3 * c2 + d) * t3); };
    // 속도가 빠를수록 가늘게 — 자필 펜처럼 굵기를 바꾼다
    const widthsOf = (s: SP[]) => {
      const w: number[] = []; const MAX = 10, MIN = 2.6, VREF = 2.6;
      for (let i = 0; i < s.length; i++) { const a = s[Math.max(0, i - 1)], b = s[i]; const dt = Math.max(1, b.t - a.t); const sp = Math.hypot(b.x - a.x, b.y - a.y) / dt; w[i] = MAX - (MAX - MIN) * Math.min(1, sp / VREF); }
      for (let i = 1; i < w.length; i++) w[i] = w[i] * 0.4 + w[i - 1] * 0.6; // 부드럽게(보정)
      for (let i = w.length - 2; i >= 0; i--) w[i] = w[i] * 0.6 + w[i + 1] * 0.4;
      return w;
    };
    const dot = (x: number, y: number, r: number, tex: boolean) => { g.globalAlpha = tex ? 0.9 + Math.random() * 0.1 : 1; g.beginPath(); g.arc(x, y, Math.max(0.6, r), 0, 7); g.fill(); };
    const paintStroke = (s: SP[], tex: boolean) => {
      g.fillStyle = color;
      if (s.length === 1) { dot(s[0].x, s[0].y, 3.2, false); g.globalAlpha = 1; return; }
      const w = widthsOf(s);
      for (let i = 0; i < s.length - 1; i++) {
        const p0 = s[i - 1] || s[i], p1 = s[i], p2 = s[i + 1], p3 = s[i + 2] || s[i + 1];
        const steps = Math.max(2, Math.round(Math.hypot(p2.x - p1.x, p2.y - p1.y) / 1.6));
        for (let j = 0; j <= steps; j++) { const t = j / steps; const x = cr(p0.x, p1.x, p2.x, p3.x, t), y = cr(p0.y, p1.y, p2.y, p3.y, t); let r = (w[i] + (w[i + 1] - w[i]) * t) / 2; if (tex) r *= 0.86 + Math.random() * 0.28; dot(x, y, r, tex); }
      }
      g.globalAlpha = 1;
    };
    const redraw = () => { g.clearRect(0, 0, c.width, c.height); for (const s of strokes) paintStroke(s, texture); if (cur) paintStroke(cur, false); };
    const pt = (e: PointerEvent): SP => { const r = c.getBoundingClientRect(); return { x: (e.clientX - r.left) * c.width / r.width, y: (e.clientY - r.top) * c.height / r.height, t: performance.now() }; };
    c.addEventListener('pointerdown', e => { cur = [pt(e)]; try { c.setPointerCapture(e.pointerId); } catch { /* */ } redraw(); });
    c.addEventListener('pointermove', e => { if (!cur) return; const p = pt(e); const l = cur[cur.length - 1]; if (Math.hypot(p.x - l.x, p.y - l.y) < 1.2) return; cur.push(p); redraw(); });
    const end = () => { if (cur) { strokes.push(cur); cur = null; redraw(); } };
    c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end);

    // 그린 서명을 여백 잘라 PNG로 — 저장·삽입 양쪽에서 쓴다
    const cropPng = (): { png: string; ar: number; blob: Promise<Blob> } | null => {
      if (!strokes.length) return null;
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let x0 = c.width, y0 = c.height, x1 = 0, y1 = 0;
      for (let y = 0; y < c.height; y += 2) for (let x = 0; x < c.width; x += 2) if (d[(y * c.width + x) * 4 + 3] > 10) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      if (x1 <= x0 || y1 <= y0) return null;
      const pad = 14, cw = x1 - x0 + pad * 2, chh = y1 - y0 + pad * 2;
      const o = h('canvas', { width: String(cw), height: String(chh) }) as HTMLCanvasElement;
      o.getContext('2d')!.drawImage(c, x0 - pad, y0 - pad, cw, chh, 0, 0, cw, chh);
      return { png: o.toDataURL('image/png'), ar: cw / chh, blob: new Promise<Blob>(res => o.toBlob(b => res(b!), 'image/png')) };
    };

    const clear = h('button', { class: 'btn sm', type: 'button', onclick: () => { strokes.length = 0; cur = null; redraw(); } }, '다시 작성');
    // 문서에 넣지 않고 라이브러리에만 저장 — 창을 닫지 않으므로 여러 개 등록 가능
    const saveBtn = h('button', { class: 'btn sm', type: 'button', title: '작성한 서명을 목록에 저장 (문서에는 삽입하지 않음)', onclick: () => {
      const c2 = cropPng(); if (!c2) { toast('먼저 서명을 작성하세요'); return; }
      saveSignature({ id: 'sg' + Date.now().toString(36), png: c2.png, ar: c2.ar });
      strokes.length = 0; cur = null; redraw(); renderSaved();
      toast('서명을 저장했습니다. 추가로 작성하여 저장할 수 있습니다.');
    } }, '서명 저장');
    const colors = h('div', { class: 'swatches' }, ...['#1b2a6b', '#1a1a1a', '#c0262d'].map(col => { const b = h('button', { class: 'sw' + (col === color ? ' on' : ''), type: 'button', style: { background: col }, 'aria-label': '펜 색', onclick: () => { color = col; colors.querySelectorAll('.sw').forEach(s => s.classList.toggle('on', (s as HTMLElement).style.background === col)); redraw(); } }); return b; }));
    const texBox = h('input', { type: 'checkbox', checked: '' }) as HTMLInputElement;
    texBox.addEventListener('change', () => { texture = texBox.checked; redraw(); });
    const rememberBox = h('input', { type: 'checkbox', checked: '' }) as HTMLInputElement;

    // 저장해 둔 서명 목록
    const savedRow = h('div', { class: 'sign-saved' });
    const picked = { png: '', ar: 1 };
    let primaryBtn: HTMLElement | null = null;
    const renderSaved = () => {
      const list = loadSignatures();
      savedRow.textContent = '';
      if (!list.length) { savedRow.append(h('p', { class: 'empty sm' }, '저장된 서명이 없습니다. 아래에 서명을 작성한 후 “이 서명 저장”을 선택하고 삽입하면 다음부터 바로 사용할 수 있습니다.')); return; }
      savedRow.append(h('div', { class: 'sign-saved-hd' }, '저장된 서명'));
      const grid = h('div', { class: 'sign-grid' });
      for (const sg of list) {
        const im = h('img', { src: sg.png, alt: '서명', class: 'sign-thumb-img' });
        const del = h('button', { class: 'tb sm sign-del', type: 'button', title: '삭제', 'aria-label': '이 서명 삭제', onclick: (e: MouseEvent) => { e.stopPropagation(); removeSignature(sg.id); renderSaved(); } }, icon('close'));
        grid.append(h('button', { class: 'sign-thumb', type: 'button', title: '이 서명 삽입', onclick: () => { picked.png = sg.png; picked.ar = sg.ar; primaryBtn?.click(); } }, im, del));
      }
      savedRow.append(grid);
    };
    renderSaved();

    const body = h('div', { class: 'sign-wrap' }, savedRow,
      h('div', { class: 'sign-pad-box' }, c),
      h('div', { class: 'sign-tools' }, colors,
        h('label', { class: 'sign-opt' }, texBox, '펜 질감'),
        h('label', { class: 'sign-opt' }, rememberBox, '이 서명 저장'),
        saveBtn, clear));
    const r = await dialog({
      title: '서명', wide: true, body,
      onOpen: root => { primaryBtn = root.querySelector('.btn.primary'); },
      buttons: [{ label: '취소', value: false }, { label: '서명 삽입', value: true, primary: true }],
    });
    if (!r?.value) return;

    // 저장해 둔 서명을 골랐으면 그걸 넣는다
    if (picked.png) { const blob = await (await fetch(picked.png)).blob(); await this.insertImage(blob, { widthPt: 150 }); return; }
    // 그린 서명: 여백 잘라 PNG로
    const crop = cropPng();
    if (!crop) return;
    if (rememberBox.checked) saveSignature({ id: 'sg' + Date.now().toString(36), png: crop.png, ar: crop.ar });
    await this.insertImage(await crop.blob, { widthPt: 150 });
  }

  /* ───────────── 주석 ───────────── */
  /** 고른 글자에 형광펜·밑줄·취소선을 넣는다. 하나라도 넣었으면 true */
  private async markupFromSelection(): Promise<boolean> {
    const parts = this.V.selection();
    this.V.clearSelection();
    if (!parts.length) return false;
    const t = this.tool;
    const subtype = t === 'highlight' ? ANNOT.HIGHLIGHT : t === 'underline' ? ANNOT.UNDERLINE : ANNOT.STRIKEOUT;
    const label = t === 'highlight' ? '형광펜' : t === 'underline' ? '밑줄' : '취소선';
    let made = false;
    for (const part of parts) {
      if (!part.rects.length) continue;
      const key = this.V.pages[part.page].key;
      const aid = await this.E.call<number>('addAnnot', [this.doc.id, key, {
        subtype, quads: part.rects, color: t === 'highlight' ? this.props.hl : this.props.annotColor,
        opacity: t === 'highlight' ? this.props.opacity : undefined, contents: part.text.trim().slice(0, 500),
      }]);
      this.annotEntry(label, key, aid); made = true;
    }
    return made;
  }
  /** 체크 표시 넣기: 누른 곳의 네모 칸을 찾아 크기·위치를 맞추고, 못 찾으면 기본 크기로 */
  private async placeCheck(page: number, x: number, y: number) {
    const key = this.V.pages[page].key, id = this.doc.id;
    // 1순위: 문서에 글자로 찍힌 네모칸(□ 등)을 찾아 맞춘다. 2순위: 그려진 네모칸을 그림에서 찾는다.
    const box = await this.detectCheckGlyph(page, key, x, y).catch(() => null) || await this.detectBox(page, x, y).catch(() => null);
    const def = Math.max(9, Math.min(22, this.props.fontSize * 1.1));
    const r = box ? this.squareish(box) : { x: x - def / 2, y: y - def / 2, w: def, h: def };
    const width = Math.max(0.6, Math.min(r.w, r.h) / 7);
    let ch: ObjChange;
    try { ch = await this.E.call<ObjChange>('addMark', [id, key, { kind: this.props.checkKind, x: r.x, y: r.y, w: r.w, h: r.h, color: this.props.checkColor, width }]); }
    catch (e: any) { toast('표시를 추가할 수 없습니다: ' + (e?.message || e)); return; }
    this.objEntry(this.props.checkKind === 'fill' ? '채운 원' : this.props.checkKind === 'x' ? 'X 표시' : '체크', ch);
    this.sel = null; this.renderProps(); // 계속 다음 칸을 누를 수 있게 선택하지 않는다
  }
  /** 문서에 글자로 찍힌 네모칸(□ 등) 중 누른 곳에 가장 가까운 것을 찾는다. 못 찾으면 null */
  private async detectCheckGlyph(page: number, key: number, x: number, y: number): Promise<Rect | null> {
    const boxes = await this.E.call<Rect[]>('checkGlyphs', [this.doc.id, key]);
    if (!boxes?.length) return null;
    let best: Rect | null = null, bestD = Infinity;
    for (const r of boxes) {
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2, d = Math.hypot(cx - x, cy - y);
      const reach = Math.max(r.w, r.h) * 1.3 + 4; // 칸 안이거나 아주 가까이 눌렀을 때만
      if (d < reach && d < bestD) { bestD = d; best = r; }
    }
    return best;
  }
  /** 누른 곳 둘레의 네모 칸(테두리)을 찾아 화면 좌표 사각형으로 돌려준다. 못 찾으면 null */
  private async detectBox(page: number, cx: number, cy: number): Promise<Rect | null> {
    const k = 4, half = 26; // ±26pt 창을 4배로 렌더
    const ox = Math.max(0, cx - half), oy = Math.max(0, cy - half);
    const region = { x: ox * k, y: oy * k, w: half * 2 * k, h: half * 2 * k };
    const res: any = await this.E.call('render', [this.doc.id, page, k, region, false, false]);
    const c = document.createElement('canvas'); c.width = res.width; c.height = res.height;
    const g = c.getContext('2d', { willReadFrequently: true })!;
    if (res.bitmap) { g.drawImage(res.bitmap, 0, 0); res.bitmap.close(); } else g.putImageData(new ImageData(res.data, res.width, res.height), 0, 0);
    const W = c.width, H = c.height, d = g.getImageData(0, 0, W, H).data;
    const dark = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) dark[i] = (d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114) < 150 ? 1 : 0;
    // 가운데에서 네 방향으로 테두리 선(가로/세로로 길게 이어진 어두운 줄)을 찾는다
    const run = Math.round(6 * k); // 테두리로 인정할 최소 길이
    const hLine = (y: number, x: number) => { if (y < 0 || y >= H) return false; let n = 0; for (let xx = Math.max(0, x - run); xx < Math.min(W, x + run); xx++) if (dark[y * W + xx]) n++; return n >= run * 1.4; };
    const vLine = (x: number, y: number) => { if (x < 0 || x >= W) return false; let n = 0; for (let yy = Math.max(0, y - run); yy < Math.min(H, y + run); yy++) if (dark[yy * W + x]) n++; return n >= run * 1.4; };
    const limit = Math.round(half * 1.6 * k);
    // 누른 점이 칸 복판이 아니어도 찾도록 가까운 몇 점을 씨앗으로 시도한다
    const j = Math.round(4 * k);
    const seeds: [number, number][] = [[0, 0], [-j, 0], [j, 0], [0, -j], [0, j], [-j, -j], [j, j], [-j, j], [j, -j]];
    const find = (sx: number, sy: number): Rect | null => {
      let top = -1, bot = -1, left = -1, right = -1;
      for (let o = 2; o < limit; o++) { if (top < 0 && hLine(sy - o, sx)) top = sy - o; if (bot < 0 && hLine(sy + o, sx)) bot = sy + o; if (left < 0 && vLine(sx - o, sy)) left = sx - o; if (right < 0 && vLine(sx + o, sy)) right = sx + o; }
      if (top < 0 || bot < 0 || left < 0 || right < 0) return null;
      const bw = (right - left) / k, bh = (bot - top) / k, ar = bw / bh;
      if (bw < 6 || bh < 6 || bw > half * 2 || bh > half * 2 || ar < 0.45 || ar > 2.2) return null; // 칸 같지 않으면 포기
      return { x: ox + left / k, y: oy + top / k, w: bw, h: bh };
    };
    const px = Math.round((cx - ox) * k), py = Math.round((cy - oy) * k);
    for (const [dx, dy] of seeds) { const r = find(px + dx, py + dy); if (r) return this.squareish(r); }
    return null;
  }
  /** 거의 정사각형인 칸은 반듯한 정사각형으로 다듬어 체크가 이쁘게 들어가게 한다 */
  private squareish(r: Rect): Rect {
    const ar = r.w / r.h;
    if (ar < 0.8 || ar > 1.25) return r;
    const s = Math.min(r.w, r.h);
    return { x: r.x + (r.w - s) / 2, y: r.y + (r.h - s) / 2, w: s, h: s };
  }
  private async placeNote(page: number, x: number, y: number) {
    const key = this.V.pages[page].key, doc = this.doc;
    const text = await this.noteDialog('메모 추가', '');
    if (text === null) return;
    // 입력하는 동안 탭이 바뀌었거나 페이지가 삭제되었으면 넣지 않는다
    if (this.doc !== doc || !this.V.pages.some(p => p.key === key)) { toast('페이지가 변경되어 메모를 추가하지 않았습니다.'); return; }
    try {
      const aid = await this.E.call<number>('addAnnot', [doc.id, key, { subtype: ANNOT.TEXT, point: { x, y }, contents: text, color: this.props.annotColor === '#d0342c' ? '#ffd400' : this.props.annotColor }]);
      this.annotEntry('메모', key, aid);
    } catch (e: any) { toast('메모를 추가할 수 없습니다: ' + (e?.message || e)); }
  }
  private async noteDialog(title: string, value: string) {
    const ta = h('textarea', { class: 'field note-field', rows: '5', 'aria-label': '메모 내용' }, value) as HTMLTextAreaElement;
    const r = await dialog({ title, body: h('div', { class: 'form' }, ta, h('p', { class: 'hint' }, `작성자: ${this.app.prefs.author || '사용자'} · 도구 → 작성자 이름에서 변경할 수 있습니다.`)), buttons: [{ label: '취소', value: false }, { label: '저장', value: true, primary: true }], collect: () => ta.value });
    return r?.value ? (r.data as string) : null;
  }
  private async editAnnotContents(a: AnnotInfo) {
    const v = await this.noteDialog(`${a.kind} 내용`, a.contents);
    if (v === null || v === a.contents) return;
    const key = this.sel?.kind === 'annot' && this.sel.annot.id === a.id ? this.sel.key : this.V.pages[a.page].key, id = this.doc.id, old = a.contents;
    await this.E.call('updateAnnot', [id, key, a.id, { contents: v }]);
    this.push({ label: '주석 내용 수정', keys: [key], undo: () => this.E.call('updateAnnot', [id, key, a.id, { contents: old }]), redo: () => this.E.call('updateAnnot', [id, key, a.id, { contents: v }]) });
    this.changed(key); this.refreshAnnotList();
  }
  private listT = 0;
  refreshAnnotList() {
    clearTimeout(this.listT);
    this.listT = window.setTimeout(() => this.buildAnnotList(), 120);
  }
  private async buildAnnotList() {
    const panel = this.annotPanel?.firstElementChild as HTMLElement | undefined; if (!panel || !this.app.doc) return;
    const n = this.V.pages.length;
    const all: AnnotInfo[] = [];
    panel.innerHTML = '<p class="empty"><span class="spin sm"></span> 주석을 불러오는 중…</p>';
    const keyOf = new Map<AnnotInfo, number>(); // 페이지 번호 대신 페이지 키를 기억한다 (목록을 만든 뒤 페이지를 지우거나 옮겨도 맞는 페이지를 찾게)
    for (let i = 0; i < n; i++) { try { const k = this.V.pages[i].key; for (const a of await this.getAnnots(i)) { const x = { ...a, page: i }; keyOf.set(x, k); all.push(x); } } catch { /* */ } }
    panel.innerHTML = '';
    if (!all.length) { panel.append(h('p', { class: 'empty' }, '주석이 없습니다. 상단의 주석 도구로 형광펜·메모·펜 주석을 추가할 수 있습니다.')); return; }
    panel.append(h('div', { class: 'al-head' }, `주석 ${all.length}개`));
    let lastPage = -1;
    for (const a of all) {
      const pk = keyOf.get(a)!;
      const here = () => { const i = this.V.pages.findIndex(p => p.key === pk); return i < 0 ? null : { ...a, page: i }; };
      if (a.page !== lastPage) { panel.append(h('div', { class: 'al-page' }, `${a.page + 1}페이지`)); lastPage = a.page; }
      const d = /D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?/.exec(a.modified);
      panel.append(h('div', { class: 'al-item', dataset: { id: String(a.id) } },
        h('button', { class: 'al-main', type: 'button', onclick: () => { const x = here(); if (!x) { this.refreshAnnotList(); return; } this.V.scrollToRect(x.page, x.rect); this.setTab('annot'); this.setTool('aselect'); this.sel = { kind: 'annot', page: x.page, key: pk, annot: x }; this.paintPage(x.page); this.renderProps(); } },
          h('span', { class: 'al-dot', style: { background: a.color } }),
          h('span', { class: 'al-kind' }, a.kind),
          h('span', { class: 'al-meta' }, [a.author, d ? `${d[2]}.${d[3]} ${d[4] || ''}:${d[5] || ''}` : ''].filter(Boolean).join(' · ')),
          a.contents ? h('span', { class: 'al-text' }, a.contents) : null),
        h('div', { class: 'al-act' },
          h('button', { class: 'tb sm', type: 'button', title: '내용 편집', 'aria-label': '내용 편집', onclick: () => { const x = here(); if (x) this.editAnnotContents(x); else this.refreshAnnotList(); } }, icon('edit')),
          h('button', { class: 'tb sm', type: 'button', title: '삭제', 'aria-label': '삭제', onclick: async () => { const x = here(); if (!x) { this.refreshAnnotList(); return; } this.sel = { kind: 'annot', page: x.page, key: pk, annot: x }; await this.deleteSel(); } }, icon('trash')))));
    }
  }
  private highlightAnnotInList(id: number) {
    const p = this.annotPanel; if (!p) return;
    p.querySelector('.al-item.cur')?.classList.remove('cur');
    const it = p.querySelector(`.al-item[data-id="${id}"]`); it?.classList.add('cur'); it?.scrollIntoView({ block: 'nearest' });
  }

  /* ───────────── 페이지 다루기 ───────────── */
  private targets() { return this.app.sidebar.targetPages(); }
  /** scope: auto(선택한 페이지가 있으면 그 페이지, 없으면 현재 페이지) / current / picked / all */
  async rotate(dir: number, scope: 'auto' | 'current' | 'picked' | 'all' = 'auto') {
    const all = this.V.pages.map(p => p.key);
    const keys = scope === 'all' ? all : scope === 'current' ? [all[this.V.current]] : scope === 'picked' ? all.filter(k => this.app.sidebar.selected.has(k)) : this.targets();
    if (!keys.length) { toast('선택한 페이지가 없습니다. 왼쪽 페이지 목록에서 Ctrl+클릭으로 선택하세요.'); return; }
    const id = this.doc.id;
    for (const k of keys) await this.E.call('rotatePage', [id, k, dir]);
    this.push({ label: '페이지 회전', keys, structural: true, undo: async () => { for (const k of keys) await this.E.call('rotatePage', [id, k, -dir]); }, redo: async () => { for (const k of keys) await this.E.call('rotatePage', [id, k, dir]); } });
    await this.app.reloadPages(); keys.forEach(k => this.changed(k));
    toast(`${keys.length === all.length ? '모든 페이지' : keys.length + '페이지'}을 ${dir > 0 ? '오른쪽' : '왼쪽'}으로 회전했습니다.`, 1600);
  }
  /** 회전 단추: 범위 선택 */
  private rotateMenu(ev: MouseEvent, dir: number) {
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    const picked = this.app.sidebar.selected.size;
    const dirName = dir > 0 ? '오른쪽' : '왼쪽';
    menu({ x: r.left, y: r.bottom + 4 }, [
      { label: `현재 페이지 (${this.V.current + 1}페이지) ${dirName}으로`, icon: dir > 0 ? 'rotR' : 'rotL', hint: dir > 0 ? 'Ctrl+]' : 'Ctrl+[', action: () => this.rotate(dir, 'current') },
      { label: `선택한 페이지 ${picked ? `(${picked}페이지)` : '— 페이지 목록에서 선택하세요'}`, icon: dir > 0 ? 'rotR' : 'rotL', action: () => this.rotate(dir, 'picked'), disabled: !picked },
      { label: `모든 페이지 (${this.V.pages.length}페이지) ${dirName}으로`, icon: dir > 0 ? 'rotR' : 'rotL', hint: dir > 0 ? 'Ctrl+Shift+]' : '', action: () => this.rotate(dir, 'all') },
    ]);
  }
  /** 여러 페이지를 한 자리(at: 옮기기 전 목록 기준 넣을 자리)로 옮긴다. 되돌리기는 한 번에 */
  async movePages(keys: number[], at: number) {
    const id = this.doc.id, order = this.V.pages.map(p => p.key), want = new Set(keys);
    const sel = order.filter(k => want.has(k));
    const pos = at - order.slice(0, at).filter(k => want.has(k)).length;
    // 바라는 최종 순서를 만든 뒤, 앞에서부터 다른 자리만 그 자리로 옮긴다
    const rest = order.filter(k => !want.has(k));
    const goal = [...rest.slice(0, pos), ...sel, ...rest.slice(pos)];
    const cur = [...order], moves: { key: number; from: number; to: number }[] = [];
    for (let i = 0; i < goal.length; i++) {
      if (cur[i] === goal[i]) continue;
      const from = cur.indexOf(goal[i]);
      moves.push({ key: goal[i], from, to: i }); cur.splice(from, 1); cur.splice(i, 0, goal[i]);
    }
    if (!moves.length) return;
    for (const m of moves) await this.E.call('movePage', [id, m.key, m.to]);
    this.push({ label: sel.length > 1 ? `${sel.length}페이지 이동` : '페이지 이동', keys: [], structural: true,
      undo: async () => { for (const m of [...moves].reverse()) await this.E.call('movePage', [id, m.key, m.from]); },
      redo: async () => { for (const m of moves) await this.E.call('movePage', [id, m.key, m.to]); } });
    await this.app.reloadPages(pos);
  }
  async insertBlank(atIndex?: number) {
    const id = this.doc.id, at = atIndex ?? this.V.current + 1, ref = this.V.pages[Math.min(Math.max(0, at - 1), this.V.pages.length - 1)];
    const key = await this.E.call<number>('insertBlank', [id, at, ref.w, ref.h]);
    this.push({ label: '빈 페이지 삽입', keys: [], structural: true, undo: () => this.E.call('removePages', [id, [key]]), redo: () => this.E.call('insertBlank', [id, at, ref.w, ref.h, key]) });
    await this.app.reloadPages(at);
    toast(`${at + 1}페이지에 빈 페이지를 삽입했습니다.`);
  }
  /** only: 지울 페이지(키)를 직접 줄 때 — 이미 확인을 받았으므로 다시 묻지 않는다 */
  async deletePages(only?: number[]) {
    const keys = only || this.targets(), id = this.doc.id;
    if (keys.length >= this.V.pages.length) { toast('모든 페이지를 삭제할 수는 없습니다.'); return; }
    if (!only && keys.length > 1 && !(await confirmBox('페이지 삭제', `${keys.length}페이지를 삭제하시겠습니까? Ctrl+Z로 실행 취소할 수 있습니다.`, '삭제', true))) return;
    if (this.editing) this.commitPending();
    const saved: { key: number; at: number; tmp: number }[] = [];
    const order = keys.map(k => ({ k, at: this.V.pages.findIndex(p => p.key === k) })).sort((a, b) => b.at - a.at);
    for (const { k, at } of order) saved.push({ key: k, at, tmp: await this.E.call<number>('deletePage', [id, k]) });
    const entry: Entry = {
      label: '페이지 삭제', keys: [], structural: true,
      undo: async () => { for (const s of [...saved].reverse()) await this.E.call('restorePage', [id, s.key, s.at, s.tmp]); },
      redo: async () => { for (const s of saved) s.tmp = await this.E.call<number>('deletePage', [id, s.key]); },
    };
    this.push(entry);
    this.app.sidebar.selected.clear();
    await this.app.reloadPages();
    toast(`${keys.length}페이지를 삭제했습니다.`);
  }
  async movePage(key: number, to: number) {
    const id = this.doc.id, from = this.V.pages.findIndex(p => p.key === key);
    if (from === to || from < 0) return;
    await this.E.call('movePage', [id, key, to]);
    this.push({ label: '페이지 이동', keys: [], structural: true, undo: () => this.E.call('movePage', [id, key, from]), redo: () => this.E.call('movePage', [id, key, to]) });
    await this.app.reloadPages(to);
  }
  async shiftPages(dir: number) {
    const keys = this.targets();
    const idx = keys.map(k => this.V.pages.findIndex(p => p.key === k)).sort((a, b) => a - b);
    if (dir < 0 && idx[0] === 0 || dir > 0 && idx[idx.length - 1] === this.V.pages.length - 1) return;
    const id = this.doc.id;
    const seq = dir < 0 ? idx : [...idx].reverse();
    for (const i of seq) await this.E.call('movePage', [id, this.V.pages[i].key, i + dir]);
    const moves = seq.map(i => ({ key: this.V.pages[i].key, from: i, to: i + dir }));
    this.push({ label: '페이지 이동', keys: [], structural: true, undo: async () => { for (const m of [...moves].reverse()) await this.E.call('movePage', [id, m.key, m.from]); }, redo: async () => { for (const m of moves) await this.E.call('movePage', [id, m.key, m.to]); } });
    await this.app.reloadPages(this.V.current + dir);
  }
  async imagePages(files?: File[], atIndex?: number) {
    if (!files) files = await this.app.platform.pickImages();
    if (!files.length) return;
    const { loadImage, prepareImagePages } = await import('../tools.ts');
    const at = atIndex ?? this.V.current + 1;
    const prep = await prepareImagePages(this.app, files, at); if (!prep) return;
    const list = prep.files;
    const id = this.doc.id, mode = prep.mode;
    const specs: any[] = []; for (const f of list) { try { specs.push(await loadImage(f, f.name)); } catch { toast(`“${f.name}” 파일은 읽을 수 없는 이미지입니다.`); } }
    if (!specs.length) return;
    const cur = { keys: [] as number[] };
    const add = async () => { cur.keys = []; for (let i = 0; i < specs.length; i++) cur.keys.push(await this.E.call<number>('addImagePage', [id, at + i, specs[i], mode])); };
    await add();
    this.push({ label: '이미지 페이지 삽입', keys: [], structural: true, undo: () => this.E.call('removePages', [id, cur.keys]), redo: add });
    await this.app.reloadPages(at);
    toast(`이미지 ${specs.length}개를 페이지로 삽입했습니다.`);
  }
  async mergePdf(given?: { name: string; bytes: Uint8Array }[], atIndex?: number) {
    const files = given || await this.app.platform.pickPdfs(true);
    if (!files.length) return;
    const id = this.doc.id;
    const start = atIndex ?? this.V.current + 1;
    let at = start, total = 0;
    for (const f of files) {
      let pw = '';
      for (;;) {
        const r = await this.E.call<{ keys?: number[]; error?: string }>('importPdf', [id, f.bytes, pw, at]);
        if (r.keys) {
          const cur = { keys: r.keys }, at0 = at, bytes = f.bytes, pw0 = pw;
          this.push({ label: 'PDF 병합', keys: [], structural: true,
            undo: () => this.E.call('removePages', [id, cur.keys]),
            redo: async () => { cur.keys = (await this.E.call<{ keys: number[] }>('importPdf', [id, bytes, pw0, at0])).keys; } });
          at += r.keys.length; total += r.keys.length; break;
        }
        if (r.error === 'password') { const v = await promptBox('암호로 보호된 문서', `“${f.name}” 문서의 암호를 입력하세요.`, '', { type: 'password' }); if (v === null) break; pw = v; continue; }
        toast(`“${f.name}” 파일을 읽을 수 없습니다.`); break;
      }
    }
    if (total) { await this.app.reloadPages(start); toast(`${start + 1}페이지 위치에 ${total}페이지를 삽입했습니다. Ctrl+Z로 실행 취소할 수 있습니다.`); }
  }
  /** 페이지 추출 창 (범위·한 장씩·파일 이름 규칙) */
  extract() { import('../tools.ts').then(m => m.extractPages(this.app)); }
  thumbMenu(e: MouseEvent, _i: number) {
    const n = this.targets().length;
    menu({ x: e.clientX, y: e.clientY }, [
      { label: `${n}페이지 왼쪽으로 회전`, icon: 'rotL', hint: 'Ctrl+[', action: () => this.rotate(-1) },
      { label: `${n}페이지 오른쪽으로 회전`, icon: 'rotR', hint: 'Ctrl+]', action: () => this.rotate(1) },
      { label: '모든 페이지 오른쪽으로 회전', icon: 'rotR', action: () => this.rotate(1, 'all') },
      { label: '뒤에 빈 페이지 삽입', icon: 'pageAdd', action: () => this.insertBlank() },
      { label: `${n}페이지 추출…`, icon: 'extract', action: () => this.extract() }, '-',
      { label: `${n}페이지 삭제`, icon: 'trash', action: () => this.deletePages() },
    ]);
  }

  /* ───────────── 도구 ───────────── */
  /** 문서 보정: 사진·스캔 페이지를 반듯하게 펴고 그늘·대비를 바로잡는다 (선택한 페이지 또는 현재 페이지) */
  async correctPages() {
    await this.commitPending();
    const id = this.doc.id, keys = this.targets();
    const idx = keys.map(k => this.V.pages.findIndex(p => p.key === k)).filter(i => i >= 0);
    if (!idx.length) return;
    const { scanDialog } = await import('../scan/ui.ts');
    const { toBlob } = await import('../scan/scan.ts');
    const b = busy('페이지를 불러오는 중…');
    const srcs: { name: string; canvas: HTMLCanvasElement }[] = [];
    try {
      for (const i of idx) {
        // 스캔 페이지면 바탕 그림을 원래 해상도로 (여백 없이), 아니면 화면에 그린 그림으로
        const raw = await this.E.call<{ data: Uint8ClampedArray; width: number; height: number } | null>('pageImage', [id, this.V.pages[i].key]);
        const c = document.createElement('canvas');
        if (raw) { c.width = raw.width; c.height = raw.height; c.getContext('2d')!.putImageData(new ImageData(raw.data as any, raw.width, raw.height), 0, 0); }
        else {
          const r: any = await this.E.call('render', [id, i, 220 / 72, undefined, false, false]);
          c.width = r.width; c.height = r.height;
          const g = c.getContext('2d')!; if (r.bitmap) { g.drawImage(r.bitmap, 0, 0); r.bitmap.close(); } else g.putImageData(new ImageData(r.data, r.width, r.height), 0, 0);
        }
        const { toCanvas } = await import('../scan/scan.ts');
        srcs.push({ name: `${i + 1}페이지`, canvas: toCanvas(c, 3000) });
      }
    } finally { b.done(); }
    const out = await scanDialog(srcs, { title: idx.length > 1 ? `문서 보정 (${idx.length}페이지)` : '문서 보정', ok: '보정 적용' });
    if (!out) return;
    const b2 = busy('보정한 페이지를 적용하는 중…');
    const changes: ObjChange[] = [];
    try {
      for (const [n, c] of out.entries()) {
        b2.set(`보정한 페이지를 적용하는 중… ${n + 1}/${out.length}`);
        const bytes = new Uint8Array(await (await toBlob(c, 'color')).arrayBuffer());
        changes.push(await this.E.call<ObjChange>('replaceWithImage', [id, keys[n], { bytes, kind: 'jpg', iw: c.width, ih: c.height }]));
      }
    } catch (e: any) { toast('보정에 실패했습니다: ' + e.message); }
    finally { b2.done(); }
    if (!changes.length) return;
    this.push({ label: '문서 보정', keys: changes.map(c => c.key),
      undo: async () => { for (const c of changes) { await this.E.call('detach', [id, c.key, c.gen, c.added]); await this.E.call('attach', [id, c.key, c.gen, c.removed]); } },
      redo: async () => { for (const c of changes) { await this.E.call('detach', [id, c.key, c.gen, c.removed]); await this.E.call('attach', [id, c.key, c.gen, c.added]); } } });
    for (const c of changes) this.changed(c.key);
    if (await confirmBox('문서 보정', `${changes.length}페이지를 보정했습니다. 이어서 텍스트 인식(OCR)을 실행하여 검색·복사할 수 있도록 하시겠습니까?`, '텍스트 인식')) {
      const b3 = busy('텍스트 인식 엔진을 준비하는 중…');
      try {
        const { ocrPages } = await import('./ocr.ts');
        const r = await ocrPages(this.E, id, changes.map(c => ({ index: this.V.pages.findIndex(p => p.key === c.key), key: c.key })), { progress: m => b3.set(m) });
        if (r.changes.length) this.push({ label: '텍스트 인식', keys: r.changes.map(c => c.key), undo: async () => { for (const c of r.changes) { await this.E.call('detach', [id, c.key, c.gen, c.added]); await this.E.call('attach', [id, c.key, c.gen, c.removed]); } }, redo: async () => { for (const c of r.changes) { await this.E.call('detach', [id, c.key, c.gen, c.removed]); await this.E.call('attach', [id, c.key, c.gen, c.added]); } } });
        for (const c of r.changes) this.changed(c.key);
        toast(`단어 ${r.words}개를 인식했습니다. 이제 검색(Ctrl+F)할 수 있습니다.`, 4000);
      } catch (e: any) { toast('텍스트 인식에 실패했습니다: ' + e.message); }
      finally { b3.done(); }
    }
  }
  private async ocrDialog() {
    const sel = h('select', { class: 'field' }, h('option', { value: 'cur' }, `현재 페이지 (${this.V.current + 1}페이지)`), h('option', { value: 'empty' }, '텍스트가 없는 모든 페이지 (스캔 페이지)'), h('option', { value: 'all' }, '모든 페이지'));
    const up = h('input', { type: 'checkbox', checked: '' }) as HTMLInputElement;
    const r = await dialog({ title: '텍스트 인식 (OCR)', body: h('div', { class: 'form' }, h('p', {}, '스캔한 페이지의 텍스트를 한국어·영어로 인식하여 보이지 않는 텍스트 레이어로 추가합니다. 페이지 모양은 유지되며, 저장 후 다른 프로그램에서도 검색·복사할 수 있습니다. 다시 인식하면 기존 텍스트 레이어를 대체합니다. 인식은 이 컴퓨터에서만 처리됩니다.'), h('label', { class: 'lbl' }, '대상'), sel,
      h('label', { class: 'chk' }, up, ' 회전되거나 뒤집힌 페이지는 먼저 방향 보정')), buttons: [{ label: '취소', value: false }, { label: '인식 시작', value: true, primary: true }], collect: () => sel.value });
    if (!r?.value) return;
    const which = r.data as string;
    const id = this.doc.id;
    const pages = which === 'cur' ? [this.V.current] : this.V.pages.map((_, i) => i);
    const keysAt = this.V.pages.map(p => p.key); // 도중에 다른 탭으로 가도 이 문서의 페이지에 넣는다
    const b = busy('텍스트 인식 엔진을 준비하는 중…');
    let cancelled = false;
    const cancelBtn = h('button', { class: 'btn sm', type: 'button', onclick: () => { cancelled = true; } }, '중지');
    document.querySelector('.busy-card')?.append(cancelBtn);
    const changes: ObjChange[] = [];
    let done = 0, words = 0, rotated: { key: number; turns: number }[] = [];
    try {
      const { ocrPages } = await import('./ocr.ts');
      const r = await ocrPages(this.E, id, pages.map(i => ({ index: i, key: keysAt[i] })), { skipText: which === 'empty', progress: m => b.set(m), cancelled: () => cancelled, upright: up.checked });
      changes.push(...r.changes); done = r.done; words = r.words; rotated = r.rotated;
      for (const c of r.changes) this.changed(c.key);
    } catch (e: any) { b.done(); toast('텍스트 인식에 실패했습니다: ' + e.message, 5000); return; }
    b.done();
    if (changes.length || rotated.length) {
      this.push({
        label: '텍스트 인식', keys: changes.map(c => c.key), structural: rotated.length > 0,
        undo: async () => { for (const c of changes) { await this.E.call('detach', [id, c.key, c.gen, c.added]); await this.E.call('attach', [id, c.key, c.gen, c.removed]); } for (const t of rotated) await this.E.call('rotatePage', [id, t.key, -t.turns]); },
        redo: async () => { for (const t of rotated) await this.E.call('rotatePage', [id, t.key, t.turns]); for (const c of changes) { await this.E.call('detach', [id, c.key, c.gen, c.removed]); await this.E.call('attach', [id, c.key, c.gen, c.added]); } },
      });
      if (rotated.length) await this.app.reloadPages();
    }
    toast(done ? `${done}페이지에서 단어 ${words}개를 인식했습니다.${rotated.length ? ` ${rotated.length}페이지는 방향을 보정했습니다.` : ''} 이제 검색(Ctrl+F)할 수 있습니다.` : '인식할 페이지가 없습니다 (텍스트가 있는 페이지는 제외됩니다).', 5000);
  }
  /** 암호 걸기·바꾸기·없애기 (한 창에서) */
  async passwordDialog() {
    const enc = !!this.doc.info.encrypted;
    const a = h('input', { class: 'field', type: 'password', autocomplete: 'new-password', 'aria-label': '새 암호' }) as HTMLInputElement;
    const b2 = h('input', { class: 'field', type: 'password', autocomplete: 'new-password', 'aria-label': '암호 확인' }) as HTMLInputElement;
    const show = h('input', { type: 'checkbox' }) as HTMLInputElement;
    show.addEventListener('change', () => { a.type = b2.type = show.checked ? 'text' : 'password'; });
    const err = h('p', { class: 'warn', hidden: true });
    const body = h('div', { class: 'form pw-form' },
      enc ? h('p', { class: 'hint' }, '이 문서에는 문서 열기 암호가 설정되어 있습니다. 암호를 변경하거나 해제할 수 있습니다.') : null,
      h('label', { class: 'lbl' }, enc ? '새 문서 열기 암호' : '문서 열기 암호'), a, h('label', { class: 'lbl' }, '암호 확인'), b2,
      h('label', { class: 'chk' }, show, ' 암호 표시'), err,
      h('p', { class: 'hint' }, 'AES-256으로 암호화합니다. 저장 시 적용되며, 암호를 분실하면 문서를 열 수 없습니다.'));
    const check = () => {
      const msg = !a.value ? '암호를 입력하세요.' : a.value !== b2.value ? '암호가 일치하지 않습니다.' : '';
      err.textContent = msg; err.hidden = !msg; return !msg;
    };
    const buttons: any[] = [{ label: '취소', value: 'cancel' }];
    if (enc) buttons.unshift({ label: '암호 해제', value: 'remove', danger: true, left: true });
    buttons.push({ label: enc ? '변경' : '암호 설정', value: 'set', primary: true });
    let res: any;
    for (;;) {
      res = await dialog({ title: enc ? '문서 암호' : '문서 암호 설정', body, buttons, onOpen: () => a.focus() });
      if (!res || res.value !== 'set' || check()) break;
    }
    if (!res || res.value === 'cancel') return;
    if (res.value === 'remove') {
      if (!(await confirmBox('암호 해제', '저장 시 암호가 해제되며, 누구나 문서를 열 수 있게 됩니다.', '해제', true))) return;
      await this.E.call('removePassword', [this.doc.id]);
      this.doc.info.encrypted = false; this.app.markDirty(); this.app.updateStatus();
      toast('저장하면 암호가 해제됩니다.');
      return;
    }
    await this.E.call('setPassword', [this.doc.id, a.value, '']);
    this.doc.info.encrypted = true; this.app.markDirty(); this.app.updateStatus();
    toast('저장하면 암호가 설정됩니다.');
  }
  private async editMeta() {
    const i = this.doc.info;
    const f = (v: string) => h('input', { class: 'field', value: v });
    const t = f(i.title), a = f(i.author), s = f(i.subject);
    const r = await dialog({ title: '문서 속성', body: h('div', { class: 'form' }, h('label', { class: 'lbl' }, '제목'), t, h('label', { class: 'lbl' }, '작성자'), a, h('label', { class: 'lbl' }, '주제'), s), buttons: [{ label: '취소', value: false }, { label: '적용', value: true, primary: true }], collect: () => [t.value, a.value, s.value] });
    if (!r?.value) return;
    const [nt, na, ns] = r.data as string[];
    const id = this.doc.id;
    await this.E.call('setMeta', [id, 'Title', nt]); await this.E.call('setMeta', [id, 'Author', na]); await this.E.call('setMeta', [id, 'Subject', ns]);
    Object.assign(i, { title: nt, author: na, subject: ns });
    this.app.markDirty(); toast('문서 속성을 변경했습니다. 저장 시 반영됩니다.');
  }
  private async setAuthor() {
    const v = await promptBox('작성자 이름', '주석에 기록할 이름', this.app.prefs.author || '', { hint: '새로 작성하는 메모·형광펜 등의 주석에 이 이름이 기록됩니다.' });
    if (v === null) return;
    this.app.prefs.author = v.trim(); this.app.savePrefs();
    this.E.call('setAuthor', [v.trim() || '사용자']);
    toast('작성자 이름을 변경했습니다.');
  }

  /* ───────────── 키보드 / 단축 메뉴 ───────────── */
  key(e: KeyboardEvent): boolean {
    // 방향키 이동은 Shift(크게)·Alt(미세)와 함께 쓰므로 아래 보조키 가드보다 먼저 처리한다
    if (!e.ctrlKey && !e.metaKey && this.sel && this.sel.kind !== 'annot' && e.key.startsWith('Arrow')) {
      e.preventDefault();
      const now = performance.now();
      const rep = !!this.nudge && this.nudge.key === e.key && now - this.nudge.t < 220;
      const accel = rep ? Math.min(this.nudge!.accel * 1.3, 6) : 1;
      this.nudge = { key: e.key, t: now, accel };
      const basePx = e.altKey ? 0.5 : e.shiftKey ? 24 : 6;
      const step = Math.max(0.1, Math.round((basePx * accel / this.V.zoom) * 100) / 100);
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0, dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      this.nudgeQ = this.nudgeQ.then(() => this.moveSel(dx, dy, true, true)).catch((err: any) => toast('이동에 실패했습니다: ' + (err?.message || err)));
      return true;
    }
    // 상황에 따라 뜻이 바뀌는 키만 여기서 처리한다 (나머지는 단축키 목록)
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.sel) { e.preventDefault(); this.deleteSel(); return true; }
    if (e.key === 'Escape') {
      if (this.tool === 'addText' || this.tool === 'check') { if (this.sel) { const p = this.sel.page; this.sel = null; this.more = []; this.paintPage(p); } this.setTool('select'); this.app.updateStatus(); return true; }
      if (this.sel) { const p = this.sel.page; this.sel = null; this.more = []; this.paintPage(p); this.renderProps(); } else if (this.tool !== 'select' && this.tool !== 'aselect') this.setTool(this.tab === 'annot' ? 'aselect' : 'select'); this.app.updateStatus(); return true;
    }
    if (e.key === 'Enter' && this.sel?.kind === 'run') { e.preventDefault(); this.openRunEditor(this.sel.page, this.sel.run); return true; }
    return false;
  }
  contextMenu(e: MouseEvent, page: number, x: number, y: number): boolean {
    const run = this.hitRun(page, x, y), obj = run ? null : this.hitObj(page, x, y);
    const key = this.V.pages[page].key;
    const hit: Sel | null = run ? { kind: 'run', page, key, run } : obj ? { kind: 'obj', page, key, obj } : null;
    // 이미 고른 것들 안을 누르면 그 선택을 유지하고, 아니면 누른 것 하나(묶음이면 묶음 전체)를 고른다
    if (hit) {
      const already = this.allSel().some(q => q.page === page && this.sameRect(this.rectOf(q), this.rectOf(hit)));
      if (!already) { this.sel = hit; this.more = []; this.expandGroup(this.sel); }
    }
    this.paintPage(page); this.renderProps();
    const all = this.allSel();
    const canGroup = all.length >= 2 && all.every(q => q.kind !== 'annot');
    const grouped = all.some(q => this.groupOf(q));
    menu({ x: e.clientX, y: e.clientY }, [
      ...(run ? [{ label: '이 텍스트 편집', icon: 'editText' as IconName, hint: 'Enter', action: () => this.openRunEditor(page, run) }] : []),
      ...(canGroup && !grouped ? [{ label: '그룹화', icon: 'layers' as IconName, action: () => this.group() }] : []),
      ...(grouped ? [{ label: '그룹 해제', icon: 'layers' as IconName, action: () => this.ungroup() }] : []),
      ...(run || obj ? [
        { label: '맨 앞으로 가져오기', icon: 'front' as IconName, action: () => this.arrange('front') },
        { label: '앞으로 가져오기', icon: 'up' as IconName, action: () => this.arrange('forward') },
        { label: '뒤로 보내기', icon: 'down' as IconName, action: () => this.arrange('backward') },
        { label: '맨 뒤로 보내기', icon: 'back' as IconName, action: () => this.arrange('back') }, '-' as const,
        { label: '삭제', icon: 'trash' as IconName, hint: 'Delete', action: () => this.deleteSel() }, '-' as const] : []),
      { label: '여기에 텍스트 추가', icon: 'addText', action: () => this.openNewTextEditor(page, x, y - this.props.fontSize * 0.7) },
      { label: '여기에 메모 추가', icon: 'note', action: () => this.placeNote(page, x, y) },
      { label: '이미지 삽입…', icon: 'image', action: () => this.pickImage() },
      { label: '서명 삽입…', icon: 'pen', action: () => this.signature() }, '-',
      { label: '보기 모드로 전환', icon: 'view', hint: 'Ctrl+E', action: () => this.app.setMode('view') },
    ]);
    return true;
  }
}

// 붙여넣기: 편집 모드에서 이미지 붙여넣기
document.addEventListener('paste', e => {
  const app = (window as any).__app as App | undefined;
  if (!app || app.mode !== 'edit' || (e.target as HTMLElement).matches('input, textarea')) return;
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (item) { e.preventDefault(); app.editor?.dropImages([item.getAsFile()!]); }
});
