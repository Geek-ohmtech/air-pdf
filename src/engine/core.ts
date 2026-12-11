/**
 * PdfEngine: PDFium(WebAssembly) 위에 얹은 문서 엔진.
 * 웹 워커 안에서 돌며(노드 테스트에서도 동작), UI와는 "화면 좌표(pt, 좌상단 원점, 회전 적용 후)"로만 대화한다.
 * PDF 내부 좌표(좌하단 원점, /Rotate 적용 전) 변환은 전부 여기서 처리한다.
 */
import type { WrappedPdfiumModule } from '@embedpdf/pdfium';
import type { FontKit } from './fonts.ts';
import type {
  AnnotInfo, DocInfo, LinkInfo, OutlineItem, PageObjInfo, Rect, RenderResult, SearchHit, TextData, TextRun,
} from './types.ts';

type M6 = [number, number, number, number, number, number];

const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
const OBJ_TEXT = 1, OBJ_PATH = 2, OBJ_IMAGE = 3, OBJ_FORM = 5;
// 체크칸으로 쓰이는 네모 글자들(빈 네모·네모+체크·네모+엑스, 크기별)
const CHECK_GLYPHS = new Set([0x2610, 0x2611, 0x2612, 0x25A1, 0x25A2, 0x25FB, 0x25FC, 0x25FD, 0x25FE, 0x2B1B, 0x2B1C, 0x25A0, 0xFFED, 0x3390, 0x20DE]);
const TEXTMODE_FILL = 0, TEXTMODE_FILL_STROKE = 2, TEXTMODE_INVISIBLE = 3;
const FONT_TRUETYPE = 2;
export const ANNOT = {
  TEXT: 1, LINK: 2, FREETEXT: 3, LINE: 4, SQUARE: 5, CIRCLE: 6, POLYGON: 7, POLYLINE: 8,
  HIGHLIGHT: 9, UNDERLINE: 10, SQUIGGLY: 11, STRIKEOUT: 12, STAMP: 13, CARET: 14, INK: 15,
  POPUP: 16, FILEATTACHMENT: 17, WIDGET: 20, REDACT: 28,
} as const;
const ANNOT_NAMES: Record<number, string> = {
  1: '메모', 3: '텍스트 상자', 4: '선', 5: '사각형', 6: '원', 7: '다각형', 8: '꺾은선', 9: '형광펜', 10: '밑줄',
  11: '물결 밑줄', 12: '취소선', 13: '스탬프', 14: '삽입 기호', 15: '펜', 17: '첨부 파일', 28: '삭제 표시',
};

interface PageCtx {
  key: number;
  pinned?: boolean;      // 편집기가 이 페이지 객체 번호를 기억하고 있음 (되도록 닫지 않는다)
  page: number;          // FPDF_PAGE
  text: number;          // FPDF_TEXTPAGE (0 = 아직 없음)
  m: M6;                 // page → display (pt)
  inv: M6;               // display → page
  w: number; h: number;  // display size (pt)
  dirty: boolean;
  used: number;
  form?: number;         // 입력란 환경에 올렸으면 그 핸들
  nested?: Map<number, NestedInfo>; // 양식(Form XObject) 안 객체 → 위치 정보
}
interface NestedInfo { parent: number; top: number; fm: M6; path: number[] }
interface DocCtx {
  id: number;
  doc: number;
  buf: number;           // 원본 바이트가 들어있는 wasm 메모리 (문서 수명 동안 유지)
  keys: number[];        // 페이지 순서대로의 안정 키
  nextKey: number;
  pages: Map<number, PageCtx>;
  removedAnnots: Map<number, Set<number>>;
  gen: Map<number, number>; // 키별 세대 (페이지를 통째로 되살리면 증가 → 이전 객체 핸들은 무효)
  password: string;
  form: { info: number; handle: number } | null;
}

const mul = (a: M6, b: M6): M6 => [ // a 다음 b
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];
const invert = (m: M6): M6 => {
  const det = m[0] * m[3] - m[1] * m[2];
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
};
const ap = (m: M6, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const hex2 = (n: number) => n.toString(16).padStart(2, '0');
const toHex = (r: number, g: number, b: number) => '#' + hex2(r) + hex2(g) + hex2(b);
const fromHex = (h: string) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const yieldNow = () => new Promise(r => setTimeout(r, 0));

export class PdfEngine {
  P: WrappedPdfiumModule;
  M: any;
  fonts: FontKit;
  docs = new Map<number, DocCtx>();
  nextDoc = 1;
  author = '사용자';
  private searchToken = 0;

  constructor(P: WrappedPdfiumModule, fonts: FontKit) {
    this.P = P; this.M = P.pdfium; this.fonts = fonts;
    P.PDFiumExt_Init();
    fonts.installFallback(P);
  }

  /* ───────────── 메모리 도우미 ───────────── */
  private malloc(n: number) { return this.M.wasmExports.malloc(n); }
  private free(p: number) { if (p) this.M.wasmExports.free(p); }
  private put(bytes: Uint8Array) { const p = this.malloc(bytes.length || 1); this.M.HEAPU8.set(bytes, p); return p; }
  private wstr(s: string) { const n = (s.length + 1) * 2; const p = this.malloc(n); this.M.stringToUTF16(s, p, n); return p; }
  private f32(p: number, n: number) { return Array.from(this.M.HEAPF32.subarray(p >> 2, (p >> 2) + n)) as number[]; }
  private f64(p: number, n: number) { return Array.from(this.M.HEAPF64.subarray(p >> 3, (p >> 3) + n)) as number[]; }
  private u32(p: number, n: number) { return Array.from(this.M.HEAPU32.subarray(p >> 2, (p >> 2) + n)) as number[]; }
  private setF32(p: number, vals: number[]) { this.M.HEAPF32.set(vals, p >> 2); }
  /** 버퍼에 UTF-16 문자열을 받아오는 PDFium 함수 패턴 */
  private readW(fn: (buf: number, len: number) => number): string {
    const n = fn(0, 0); if (n <= 2) return '';
    const b = this.malloc(n); fn(b, n);
    const s = this.M.UTF16ToString(b); this.free(b); return s;
  }

  /* ───────────── 문서 ───────────── */
  open(bytes: Uint8Array, password = ''): { docId?: number; error?: 'password' | 'format' | 'unknown' } {
    const buf = this.put(bytes);
    const doc = this.P.FPDF_LoadMemDocument64(buf, bytes.length, password);
    if (!doc) {
      const err = this.P.FPDF_GetLastError();
      this.free(buf);
      return { error: err === 4 ? 'password' : err === 3 || err === 2 ? 'format' : 'unknown' };
    }
    const id = this.nextDoc++;
    const n = this.P.FPDF_GetPageCount(doc);
    this.docs.set(id, { id, doc, buf, keys: Array.from({ length: n }, (_, i) => i + 1), nextKey: n + 1, pages: new Map(), gen: new Map(), removedAnnots: new Map(), password, form: null });
    this.initForm(this.docs.get(id)!);
    return { docId: id };
  }
  close(docId: number) {
    const d = this.docs.get(docId); if (!d) return;
    for (const pc of d.pages.values()) this.closePage(pc);
    if (d.form) { this.P.PDFiumExt_ExitFormFillEnvironment(d.form.handle); this.P.PDFiumExt_CloseFormFillInfo(d.form.info); }
    this.P.FPDF_CloseDocument(d.doc); this.free(d.buf); this.docs.delete(docId);
  }
  /** 입력란(AcroForm) 환경: 입력란을 그리고 값을 바꾸는 데 필요 */
  private initForm(d: DocCtx) {
    if (d.form || this.P.FPDF_GetFormType(d.doc) <= 0) return;
    const info = this.P.PDFiumExt_OpenFormFillInfo();
    const handle = this.P.PDFiumExt_InitFormFillEnvironment(d.doc, info);
    if (!handle) { this.P.PDFiumExt_CloseFormFillInfo(info); return; }
    this.P.FPDF_SetFormFieldHighlightColor(handle, 0, 0x00FFE8D6);
    this.P.FPDF_SetFormFieldHighlightAlpha(handle, 110);
    d.form = { info, handle };
  }
  /** 빈 새 문서 (이미지로 PDF 만들기 등) */
  createDoc(): number {
    const doc = this.P.FPDF_CreateNewDocument();
    const id = this.nextDoc++;
    this.docs.set(id, { id, doc, buf: 0, keys: [], nextKey: 1, pages: new Map(), gen: new Map(), removedAnnots: new Map(), password: '', form: null });
    return id;
  }
  private D(docId: number) { const d = this.docs.get(docId); if (!d) throw new Error('문서가 열려 있지 않습니다'); return d; }

  info(docId: number): DocInfo {
    const d = this.D(docId);
    const sz = this.malloc(8);
    const pages = d.keys.map((key, i) => {
      this.P.FPDF_GetPageSizeByIndexF(d.doc, i, sz);
      const [w, h] = this.f32(sz, 2);
      return { key, w, h };
    });
    this.free(sz);
    const meta = (k: string) => this.readW((b, l) => this.P.FPDF_GetMetaText(d.doc, k, b, l));
    const verP = this.malloc(4); this.P.FPDF_GetFileVersion(d.doc, verP); const ver = this.M.HEAP32[verP >> 2]; this.free(verP);
    return {
      pageCount: pages.length, pages,
      title: meta('Title'), author: meta('Author'), subject: meta('Subject'), creator: meta('Creator'), producer: meta('Producer'),
      created: meta('CreationDate'), modified: meta('ModDate'),
      version: ver ? (ver / 10).toFixed(1) : '',
      encrypted: !!this.P.EPDF_IsEncrypted(d.doc),
      permissions: this.P.FPDF_GetDocPermissions(d.doc) >>> 0,
    };
  }

  /* ───────────── 페이지 ───────────── */
  private keyAt(d: DocCtx, index: number) { const k = d.keys[index]; if (k === undefined) throw new Error('페이지 범위를 벗어났습니다'); return k; }
  indexOfKey(docId: number, key: number) { return this.D(docId).keys.indexOf(key); }
  keys(docId: number) { return this.D(docId).keys.slice(); }

  private pageByKey(d: DocCtx, key: number): PageCtx {
    let pc = d.pages.get(key);
    if (pc) { pc.used = performance.now(); return pc; }
    const index = d.keys.indexOf(key);
    const page = this.P.FPDF_LoadPage(d.doc, index);
    if (!page) throw new Error(`${index + 1}페이지를 읽을 수 없습니다`);
    pc = { key, page, text: 0, dirty: false, used: performance.now(), ...this.geometry(page) };
    if (d.form) { this.P.FORM_OnAfterLoadPage(page, d.form.handle); pc.form = d.form.handle; }
    d.pages.set(key, pc);
    this.evict(d);
    return pc;
  }
  private page(d: DocCtx, index: number) { return this.pageByKey(d, this.keyAt(d, index)); }
  /** 메모리를 아끼려고 오래 안 쓴 깨끗한 페이지를 닫는다. 편집기가 객체를 기억하는 페이지(pinned)은 64페이지까지 남기고, 닫으면 알린다 */
  onEvict: ((docId: number, key: number) => void) | null = null;
  private evict(d: DocCtx) {
    if (d.pages.size <= 24) return;
    const clean = [...d.pages.values()].filter(p => !p.dirty).sort((a, b) => (a.pinned ? 1 : 0) - (b.pinned ? 1 : 0) || a.used - b.used);
    let extra = d.pages.size - 24;
    for (const pc of clean) {
      if (extra <= 0) break;
      if (pc.pinned && d.pages.size <= 64) break;
      this.closePage(pc); d.pages.delete(pc.key); extra--;
      d.gen.set(pc.key, this.gen(d, pc.key) + 1); // 그 페이지의 옛 객체 번호는 더 이상 쓰면 안 된다
      if (pc.pinned) this.onEvict?.(d.id, pc.key);
    }
  }
  /**
   * 넘어온 객체 번호가 정말 이 페이지(또는 페이지 안의 양식)에 있는지 확인한다.
   * 닫혔다 다시 열린 페이지나 다른 페이지·다른 문서의 번호로 고치면 엔진 메모리가 망가지므로 미리 막는다.
   */
  private assertOwned(pc: PageCtx, objs: number[]) {
    if (!objs.length) return;
    const own = new Set<number>();
    this.walk(pc, o => { own.add(o); }, false);
    if (objs.some(o => !own.has(o))) throw new Error('선택한 내용이 변경되었습니다. 다시 선택하세요');
  }
  private closePage(pc: PageCtx) {
    if (pc.text) this.P.FPDFText_ClosePage(pc.text);
    if (pc.form) this.P.FORM_OnBeforeClosePage(pc.page, pc.form);
    this.P.FPDF_ClosePage(pc.page);
  }
  private textPage(pc: PageCtx) {
    if (!pc.text) pc.text = this.P.FPDFText_LoadPage(pc.page);
    return pc.text;
  }
  private touch(pc: PageCtx) {
    pc.dirty = true;
    if (pc.text) { this.P.FPDFText_ClosePage(pc.text); pc.text = 0; }
    this.P.FPDFPage_GenerateContent(pc.page);
    const g = this.geometry(pc.page); pc.m = g.m; pc.inv = g.inv; pc.w = g.w; pc.h = g.h;
  }

  /** PDF 좌표 → 화면 좌표 행렬. PDFium이 쓰는 CropBox∩MediaBox와 /Rotate를 따른다. */
  private geometry(page: number) {
    const p = this.malloc(16);
    const box = (fn: 'FPDFPage_GetCropBox' | 'FPDFPage_GetMediaBox') =>
      (this.P[fn] as any)(page, p, p + 4, p + 8, p + 12) ? this.f32(p, 4) : null; // l b r t
    let mb = box('FPDFPage_GetMediaBox') || [0, 0, 612, 792];
    let cb = box('FPDFPage_GetCropBox') || mb;
    this.free(p);
    const norm = (b: number[]) => [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])];
    mb = norm(mb); cb = norm(cb);
    let [x0, y0, x1, y1] = [Math.max(mb[0], cb[0]), Math.max(mb[1], cb[1]), Math.min(mb[2], cb[2]), Math.min(mb[3], cb[3])];
    if (x1 - x0 < 1 || y1 - y0 < 1) [x0, y0, x1, y1] = mb;
    const r = ((this.P.FPDFPage_GetRotation(page) % 4) + 4) % 4;
    let m: M6;
    if (r === 0) m = [1, 0, 0, -1, -x0, y1];
    else if (r === 1) m = [0, 1, 1, 0, -y0, -x0];
    else if (r === 2) m = [-1, 0, 0, 1, x1, -y0];
    else m = [0, -1, -1, 0, y1, x1];
    const W = x1 - x0, H = y1 - y0;
    return { m, inv: invert(m), w: r % 2 ? H : W, h: r % 2 ? W : H };
  }
  pageGeom(docId: number, index: number) { const pc = this.page(this.D(docId), index); return { w: pc.w, h: pc.h, rotation: this.P.FPDFPage_GetRotation(pc.page) }; }

  private toDisp(pc: PageCtx, l: number, b: number, r: number, t: number): Rect {
    const pts = [ap(pc.m, l, b), ap(pc.m, r, t), ap(pc.m, l, t), ap(pc.m, r, b)];
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }
  private toPage(pc: PageCtx, x: number, y: number) { return ap(pc.inv, x, y); }

  /* ───────────── 렌더링 ───────────── */
  /** scale: pt → px 배율. region: 그릴 영역(px). 없으면 페이지 전체 */
  render(docId: number, index: number, scale: number, region?: { x: number; y: number; w: number; h: number }, annots = true, fieldHighlight = true): RenderResult {
    const d = this.D(docId); const pc = this.page(d, index);
    const fullW = Math.max(1, Math.round(pc.w * scale)), fullH = Math.max(1, Math.round(pc.h * scale));
    const rg = region ? {
      x: Math.max(0, Math.floor(region.x)), y: Math.max(0, Math.floor(region.y)),
      w: Math.max(1, Math.min(Math.ceil(region.w), fullW - Math.floor(region.x))),
      h: Math.max(1, Math.min(Math.ceil(region.h), fullH - Math.floor(region.y))),
    } : { x: 0, y: 0, w: fullW, h: fullH };
    const bm = this.P.FPDFBitmap_Create(rg.w, rg.h, 1);
    this.P.FPDFBitmap_FillRect(bm, 0, 0, rg.w, rg.h, 0xffffffff);
    // PDFium은 페이지의 기본 화면 행렬(뒤집기·회전, 정수 크기)을 먼저 적용한 뒤 이 행렬을 곱한다
    const sx = (fullW / pc.w) * (pc.w / Math.max(1, Math.trunc(pc.w))), sy = (fullH / pc.h) * (pc.h / Math.max(1, Math.trunc(pc.h)));
    const m: M6 = [sx, 0, 0, sy, -rg.x, -rg.y];
    const mp = this.malloc(24), cp = this.malloc(16);
    this.setF32(mp, m); this.setF32(cp, [0, 0, rg.w, rg.h]);
    this.P.FPDF_RenderPageBitmapWithMatrix(bm, pc.page, mp, cp, (annots ? FPDF_ANNOT : 0) | FPDF_REVERSE_BYTE_ORDER);
    this.free(mp); this.free(cp);
    // 입력란(위젯)은 PDFium이 따로 그린다
    if (annots && pc.form && d.form) {
      this.P.FPDF_SetFormFieldHighlightAlpha(d.form.handle, fieldHighlight ? 110 : 0);
      this.P.FPDF_FFLDraw(d.form.handle, bm, pc.page, -rg.x, -rg.y, fullW, fullH, 0, FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER);
    }
    const ptr = this.P.FPDFBitmap_GetBuffer(bm), stride = this.P.FPDFBitmap_GetStride(bm);
    const data = new Uint8ClampedArray(rg.w * rg.h * 4);
    if (stride === rg.w * 4) data.set(this.M.HEAPU8.subarray(ptr, ptr + data.length));
    else for (let y = 0; y < rg.h; y++) data.set(this.M.HEAPU8.subarray(ptr + y * stride, ptr + y * stride + rg.w * 4), y * rg.w * 4);
    this.P.FPDFBitmap_Destroy(bm);
    return { width: rg.w, height: rg.h, x: rg.x, y: rg.y, data };
  }

  /* ───────────── 글자 정보 / 검색 / 링크 / 목차 ───────────── */
  textData(docId: number, index: number): TextData {
    const pc = this.page(this.D(docId), index);
    const tp = this.textPage(pc);
    const n = this.P.FPDFText_CountChars(tp);
    const boxes = new Float32Array(n * 4);
    const rp = this.malloc(16), op = this.malloc(16);
    let text = '';
    for (let i = 0; i < n; i++) {
      const u = this.P.FPDFText_GetUnicode(tp, i);
      text += u && u < 0x10000 ? String.fromCharCode(u) : u ? '\ufffd' : ' ';
      if (this.P.FPDFText_GetLooseCharBox(tp, i, rp)) {
        let [l, t, r, b] = this.f32(rp, 4);
        // 글꼴 상자(bbox)를 그대로 쓰는 글꼴은 위아래가 지나치게 크다 → 기준선 둘레로 줄인다
        const fs = this.P.FPDFText_GetFontSize(tp, i);
        const ang = this.P.FPDFText_GetCharAngle(tp, i);
        if (fs > 0 && t - b > fs * 1.6 && (Math.abs(ang) < 0.01 || Math.abs(ang - Math.PI * 2) < 0.01) && this.P.FPDFText_GetCharOrigin(tp, i, op, op + 8)) {
          const oy = this.f64(op + 8, 1)[0];
          t = oy + fs * 0.92; b = oy - fs * 0.24;
        }
        const rc = this.toDisp(pc, l, b, r, t);
        boxes.set([rc.x, rc.y, rc.x + rc.w, rc.y + rc.h], i * 4);
      }
    }
    this.free(rp); this.free(op);
    return { text, boxes };
  }

  /** 문서에 글자로 그려진 네모 체크칸(□ ☐ ☑ 등)의 화면 좌표 사각형들. 체크 표시를 칸에 맞춰 넣을 때 쓴다. */
  checkGlyphs(docId: number, key: number): Rect[] {
    const d = this.D(docId); const pc = this.pageByKey(d, key); const tp = this.textPage(pc);
    const n = this.P.FPDFText_CountChars(tp);
    const p = this.malloc(32); const out: Rect[] = []; // GetCharBox는 double 4개(left,right,bottom,top)
    for (let i = 0; i < n; i++) {
      if (!CHECK_GLYPHS.has(this.P.FPDFText_GetUnicode(tp, i))) continue;
      this.P.FPDFText_GetCharBox(tp, i, p, p + 8, p + 16, p + 24); // 글리프에 꽉 맞는 상자(□의 실제 네모)
      const [l, r, b, t] = this.f64(p, 4);
      if (!(r > l && t > b)) continue;
      const rc = this.toDisp(pc, l, b, r, t);
      if (rc.w > 1 && rc.h > 1 && rc.w < pc.w * 0.1 && rc.h < pc.h * 0.1) out.push(rc);
    }
    this.free(p);
    return out;
  }

  async search(docId: number, query: string, opts: { matchCase?: boolean; wholeWord?: boolean }, onPage: (hits: SearchHit[], page: number, total: number) => void) {
    const token = ++this.searchToken;
    const d = this.D(docId);
    const q = this.wstr(query);
    const flags = (opts.matchCase ? 1 : 0) | (opts.wholeWord ? 2 : 0);
    const rp = this.malloc(32);
    let found = 0;
    try {
      for (let i = 0; i < d.keys.length; i++) {
        if (token !== this.searchToken) return { cancelled: true, found };
        const pc = this.page(d, i);
        const tp = this.textPage(pc);
        const h = this.P.FPDFText_FindStart(tp, q, flags, 0);
        const hits: SearchHit[] = [];
        let text: string | null = null;
        while (this.P.FPDFText_FindNext(h)) {
          const idx = this.P.FPDFText_GetSchResultIndex(h), cnt = this.P.FPDFText_GetSchCount(h);
          const rects: Rect[] = [];
          const nr = this.P.FPDFText_CountRects(tp, idx, cnt);
          for (let k = 0; k < nr; k++) {
            this.P.FPDFText_GetRect(tp, k, rp, rp + 8, rp + 16, rp + 24);
            const [l, t, r, b] = this.f64(rp, 4);
            rects.push(this.toDisp(pc, l, b, r, t));
          }
          if (text === null) {
            const n = this.P.FPDFText_CountChars(tp);
            const b = this.malloc((n + 1) * 2); this.P.FPDFText_GetText(tp, 0, n, b);
            text = this.M.UTF16ToString(b); this.free(b);
          }
          const s = Math.max(0, idx - 24), e = Math.min(text!.length, idx + cnt + 36);
          hits.push({ page: i, index: idx, length: cnt, rects, before: text!.slice(s, idx).replace(/\s+/g, ' '), match: text!.slice(idx, idx + cnt), after: text!.slice(idx + cnt, e).replace(/\s+/g, ' ') });
        }
        this.P.FPDFText_FindClose(h);
        found += hits.length;
        onPage(hits, i, d.keys.length);
        if (i % 4 === 3) await yieldNow();
      }
    } finally { this.free(q); this.free(rp); }
    return { cancelled: false, found };
  }
  cancelSearch() { this.searchToken++; }

  links(docId: number, index: number): LinkInfo[] {
    const d = this.D(docId); const pc = this.page(d, index);
    const out: LinkInfo[] = [];
    const sp = this.malloc(4), lp = this.malloc(4), rp = this.malloc(16);
    this.M.HEAP32[sp >> 2] = 0;
    while (this.P.FPDFLink_Enumerate(pc.page, sp, lp)) {
      const link = this.M.HEAP32[lp >> 2];
      if (!this.P.FPDFLink_GetAnnotRect(link, rp)) continue;
      const [l, t, r, b] = this.f32(rp, 4);
      const rect = this.toDisp(pc, l, b, r, t);
      let dest = this.P.FPDFLink_GetDest(d.doc, link);
      const action = this.P.FPDFLink_GetAction(link);
      if (!dest && action) {
        const type = this.P.FPDFAction_GetType(action);
        if (type === 1) dest = this.P.FPDFAction_GetDest(d.doc, action);
        else if (type === 3) {
          const n = this.P.FPDFAction_GetURIPath(d.doc, action, 0, 0);
          const b = this.malloc(n); this.P.FPDFAction_GetURIPath(d.doc, action, b, n);
          out.push({ rect, uri: this.M.UTF8ToString(b) }); this.free(b); continue;
        }
      }
      if (dest) { const t2 = this.destTarget(d, dest); if (t2) out.push({ rect, ...t2 }); }
    }
    this.free(sp); this.free(lp);
    // 본문에 적힌 웹 주소
    const wl = this.P.FPDFLink_LoadWebLinks(this.textPage(pc));
    if (wl) {
      const n = this.P.FPDFLink_CountWebLinks(wl);
      for (let i = 0; i < n; i++) {
        const uri = this.readW((b, l) => this.P.FPDFLink_GetURL(wl, i, b, l / 2) * 2);
        const nr = this.P.FPDFLink_CountRects(wl, i);
        for (let k = 0; k < nr; k++) {
          const dp = this.malloc(32);
          this.P.FPDFLink_GetRect(wl, i, k, dp, dp + 8, dp + 16, dp + 24);
          const [l, t, r, b] = this.f64(dp, 4); this.free(dp);
          if (uri) out.push({ rect: this.toDisp(pc, l, b, r, t), uri });
        }
      }
      this.P.FPDFLink_CloseWebLinks(wl);
    }
    this.free(rp);
    return out;
  }
  private destTarget(d: DocCtx, dest: number): { page: number; top?: number } | null {
    const page = this.P.FPDFDest_GetDestPageIndex(d.doc, dest);
    if (page < 0) return null;
    const p = this.malloc(24);
    let top: number | undefined;
    if (this.P.FPDFDest_GetLocationInPage(dest, p, p + 4, p + 8, p + 12, p + 16, p + 20)) {
      const hasX = this.M.HEAP32[p >> 2], hasY = this.M.HEAP32[(p + 4) >> 2];
      const [x, y] = this.f32(p + 12, 2);
      if (hasY) { try { const pc = this.page(d, page); top = ap(pc.m, hasX ? x : 0, y)[1]; } catch { /* ignore */ } }
    }
    this.free(p);
    return { page, top };
  }
  outline(docId: number): OutlineItem[] {
    const d = this.D(docId);
    const walk = (parent: number, depth: number): OutlineItem[] => {
      const items: OutlineItem[] = [];
      let bm = this.P.FPDFBookmark_GetFirstChild(d.doc, parent);
      let guard = 0;
      while (bm && guard++ < 5000) {
        const title = this.readW((b, l) => this.P.FPDFBookmark_GetTitle(bm, b, l));
        let dest = this.P.FPDFBookmark_GetDest(d.doc, bm);
        if (!dest) { const a = this.P.FPDFBookmark_GetAction(bm); if (a && this.P.FPDFAction_GetType(a) === 1) dest = this.P.FPDFAction_GetDest(d.doc, a); }
        const t = dest ? this.destTarget(d, dest) : null;
        items.push({ title, page: t ? t.page : -1, top: t?.top, children: depth < 12 ? walk(bm, depth + 1) : [] });
        bm = this.P.FPDFBookmark_GetNextSibling(d.doc, bm);
      }
      return items;
    };
    return walk(0, 0);
  }

  /* ───────────── 입력란(AcroForm) ───────────── */
  formType(docId: number) { return this.P.FPDF_GetFormType(this.D(docId).doc); }
  fields(docId: number, index: number): FieldInfo[] {
    const d = this.D(docId); if (!d.form) return [];
    const pc = this.page(d, index), f = d.form.handle;
    const out: FieldInfo[] = [];
    const n = this.P.FPDFPage_GetAnnotCount(pc.page);
    const rp = this.malloc(16), fp = this.malloc(4);
    for (let i = 0; i < n; i++) {
      const a = this.P.FPDFPage_GetAnnot(pc.page, i); if (!a) continue;
      try {
        if (this.P.FPDFAnnot_GetSubtype(a) !== ANNOT.WIDGET || (this.P.FPDFAnnot_GetFlags(a) & 2)) continue;
        const type = this.P.FPDFAnnot_GetFormFieldType(f, a);
        if (type <= 0 || type === 1 || type === 7) continue; // 단추, 서명란은 제외
        this.P.FPDFAnnot_GetRect(a, rp);
        const [l, t, r, b] = this.f32(rp, 4);
        const flags = this.P.FPDFAnnot_GetFormFieldFlags(f, a);
        const options: { label: string; selected: boolean }[] = [];
        const oc = this.P.FPDFAnnot_GetOptionCount(f, a);
        for (let k = 0; k < oc; k++) options.push({ label: this.readW((bb, ll) => this.P.FPDFAnnot_GetOptionLabel(f, a, k, bb, ll)), selected: !!this.P.FPDFAnnot_IsOptionSelected(f, a, k) });
        this.P.FPDFAnnot_GetFontSize(f, a, fp);
        out.push({
          id: this.P.EPDFAnnot_GetObjectNumber(a), page: index, type: (['', '', 'checkbox', 'radio', 'combo', 'list', 'text'] as const)[type] || 'text',
          name: this.readW((bb, ll) => this.P.FPDFAnnot_GetFormFieldName(f, a, bb, ll)),
          value: this.readW((bb, ll) => this.P.FPDFAnnot_GetFormFieldValue(f, a, bb, ll)),
          rect: this.toDisp(pc, Math.min(l, r), Math.min(b, t), Math.max(l, r), Math.max(b, t)),
          readOnly: !!(flags & 1), required: !!(flags & 2), multiline: type === 6 && !!(flags & (1 << 12)), password: type === 6 && !!(flags & (1 << 13)),
          multiSelect: type === 5 && !!(flags & (1 << 21)), editable: type === 4 && !!(flags & (1 << 18)),
          checked: type === 2 || type === 3 ? !!this.P.FPDFAnnot_IsChecked(f, a) : false,
          exportValue: type === 2 || type === 3 ? this.readW((bb, ll) => this.P.FPDFAnnot_GetFormFieldExportValue(f, a, bb, ll)) : '',
          options, fontSize: this.f32(fp, 1)[0] || 0,
        });
      } finally { this.P.FPDFPage_CloseAnnot(a); }
    }
    this.free(rp); this.free(fp);
    return out;
  }
  /**
   * 입력란 값 바꾸기. value: 글자(글자칸·콤보), true/false(확인란·단일 선택), 선택한 번호들(목록)
   * 한글처럼 기본 글꼴(Helvetica)에 없는 글자가 있으면, 입력란 모양을 글자 윤곽선(벡터)으로 직접 그려 넣는다
   * → 이 앱, 다른 PDF 프로그램, 인쇄 어디서나 한글이 보인다. 값(/V)은 그대로 진짜 글자로 저장된다.
   */
  async setField(docId: number, key: number, id: number, value: string | boolean | number | number[]) {
    const d = this.D(docId); if (!d.form) return false;
    const pc = this.pageByKey(d, key), f = d.form.handle;
    const a = this.P.EPDFPage_GetAnnotByObjectNumber(pc.page, id); if (!a) return false;
    let ok = true;
    try {
      const type = this.P.FPDFAnnot_GetFormFieldType(f, a);
      if (!this.P.FORM_SetFocusedAnnot(f, a)) return false;
      if (type === 6 || (type === 4 && typeof value === 'string')) {
        this.P.FORM_SelectAllText(f, pc.page);
        const w = this.wstr(String(value)); this.P.FORM_ReplaceSelection(f, pc.page, w); this.free(w);
      } else if (type === 2 || type === 3) {
        if (!!this.P.FPDFAnnot_IsChecked(f, a) !== !!value) ok = this.P.FORM_OnChar(f, pc.page, 0x20, 0);
      } else if (type === 4 && typeof value === 'number') {
        ok = this.P.FORM_SetIndexSelected(f, pc.page, value, true);
      } else if (type === 5 && Array.isArray(value)) {
        const oc = this.P.FPDFAnnot_GetOptionCount(f, a);
        for (let k = 0; k < oc; k++) this.P.FORM_SetIndexSelected(f, pc.page, k, value.includes(k));
      }
      this.P.FORM_ForceToKillFocus(f);
      if (type === 4 || type === 5 || type === 6) {
        this.P.EPDFAnnot_GenerateFormFieldAP(a);
        const shown = type === 5 ? '' : this.readW((bb, ll) => this.P.FPDFAnnot_GetFormFieldValue(f, a, bb, ll));
        if ([...shown].some(c => c.charCodeAt(0) > 0xff)) await this.vectorFieldAP(d, pc, a, shown, type);
      }
    } finally { this.P.FPDFPage_CloseAnnot(a); }
    this.touch(pc);
    return ok;
  }
  /** 입력란 모양을 글꼴 없이 윤곽선으로 그린다 */
  private async vectorFieldAP(d: DocCtx, pc: PageCtx, a: number, text: string, type: number) {
    const f = d.form!.handle, ttf = await this.fonts.outlines();
    const rp = this.malloc(16); this.P.FPDFAnnot_GetRect(a, rp);
    const [l0, t0, r0, b0] = this.f32(rp, 4); this.free(rp);
    const l = Math.min(l0, r0), r = Math.max(l0, r0), b = Math.min(b0, t0), t = Math.max(b0, t0);
    const w = r - l, hh = t - b;
    const fp = this.malloc(4); this.P.FPDFAnnot_GetFontSize(f, a, fp); let fs = this.f32(fp, 1)[0]; this.free(fp);
    const flags = this.P.FPDFAnnot_GetFormFieldFlags(f, a);
    const multi = type === 6 && !!(flags & (1 << 12));
    if (!fs) fs = multi ? 10 : Math.max(4, Math.min(12, (hh - 4) * 0.72));
    const cp = this.malloc(12);
    const [cr, cg, cb] = this.P.FPDFAnnot_GetFontColor(f, a, cp, cp + 4, cp + 8) ? this.u32(cp, 3) : [0, 0, 0]; this.free(cp);
    const align = this.P.EPDFAnnot_GetTextAlignment(a);
    const pad = 2;
    // 줄 나누기 (여러 줄 칸이면 폭에 맞춰 감싸기)
    let lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (multi) {
      const wrapped: string[] = [];
      for (const ln of lines) {
        let cur = '';
        for (const ch of ln) { if (cur && ttf.width(cur + ch, fs) > w - pad * 2) { wrapped.push(cur); cur = ch; } else cur += ch; }
        wrapped.push(cur);
      }
      lines = wrapped;
    } else lines = [lines.join(' ')];
    const lh = fs * 1.18;
    let body = '';
    lines.forEach((ln, i) => {
      const tw = ttf.width(ln, fs);
      const x = align === 1 ? l + (w - tw) / 2 : align === 2 ? r - pad - tw : l + pad;
      const y = multi ? t - pad - fs * 0.88 - i * lh : b + (hh - fs) / 2 + fs * 0.2;
      body += ttf.pdfPath(ln, fs, x, y);
    });
    const c = (n: number) => (n / 255).toFixed(3);
    const ap = `/Tx BMC\nq\n${(l + 1).toFixed(2)} ${(b + 1).toFixed(2)} ${(w - 2).toFixed(2)} ${(hh - 2).toFixed(2)} re W n\n${c(cr)} ${c(cg)} ${c(cb)} rg\n${body}f\nQ\nEMC\n`;
    const p = this.wstr(ap); this.P.FPDFAnnot_SetAP(a, 0, p); this.free(p);
  }

  /* ───────────── 주석 ───────────── */
  annots(docId: number, index: number): AnnotInfo[] {
    const d = this.D(docId); const pc = this.page(d, index);
    const n = this.P.FPDFPage_GetAnnotCount(pc.page);
    const out: AnnotInfo[] = [];
    const rp = this.malloc(16), cp = this.malloc(16);
    for (let i = 0; i < n; i++) {
      const a = this.P.FPDFPage_GetAnnot(pc.page, i); if (!a) continue;
      const sub = this.P.FPDFAnnot_GetSubtype(a);
      if (ANNOT_NAMES[sub] && !(this.P.FPDFAnnot_GetFlags(a) & 2)) {
        this.P.FPDFAnnot_GetRect(a, rp);
        const [l, b, r, t] = this.f32(rp, 4);
        let color = '#ffd400';
        if (this.P.FPDFAnnot_GetColor(a, 0, cp, cp + 4, cp + 8, cp + 12)) { const [R, G, B] = this.u32(cp, 3); color = toHex(R, G, B); }
        out.push({
          id: this.P.EPDFAnnot_GetObjectNumber(a), subtype: sub, kind: ANNOT_NAMES[sub], page: index,
          rect: this.toDisp(pc, Math.min(l, r), Math.min(b, t), Math.max(l, r), Math.max(b, t)),
          contents: this.annotStr(a, 'Contents'), author: this.annotStr(a, 'T'), modified: this.annotStr(a, 'M'), color,
        });
      }
      this.P.FPDFPage_CloseAnnot(a);
    }
    this.free(rp); this.free(cp);
    return out;
  }
  private annotStr(a: number, key: string) { return this.readW((b, l) => this.P.FPDFAnnot_GetStringValue(a, key, b, l)); }
  private setAnnotStr(a: number, key: string, v: string) { const p = this.wstr(v); this.P.FPDFAnnot_SetStringValue(a, key, p); this.free(p); }
  private pdfDate() {
    const t = new Date(), z = -t.getTimezoneOffset(), p2 = (n: number) => String(Math.abs(n)).padStart(2, '0');
    return `D:${t.getFullYear()}${p2(t.getMonth() + 1)}${p2(t.getDate())}${p2(t.getHours())}${p2(t.getMinutes())}${p2(t.getSeconds())}${z >= 0 ? '+' : '-'}${p2(Math.floor(z / 60))}'${p2(z % 60)}'`;
  }

  /** 새 주석. 좌표는 화면 pt. 돌려주는 id(객체 번호)로 나중에 고치거나 지운다. */
  addAnnot(docId: number, key: number, spec: AnnotSpec): number {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const a = this.P.EPDFPage_CreateAnnot(pc.page, spec.subtype);
    if (!a) throw new Error('주석을 생성할 수 없습니다');
    const [R, G, B] = fromHex(spec.color || '#ffd400');
    const rp = this.malloc(32);
    let bounds: number[] | null = null;
    const grow = (x: number, y: number) => { bounds = bounds ? [Math.min(bounds[0], x), Math.min(bounds[1], y), Math.max(bounds[2], x), Math.max(bounds[3], y)] : [x, y, x, y]; };
    if (spec.quads) {
      for (const q of spec.quads) {
        // 화면 기준 좌상, 우상, 좌하, 우하 → PDF QuadPoints 순서
        const tl = this.toPage(pc, q.x, q.y), tr = this.toPage(pc, q.x + q.w, q.y), bl = this.toPage(pc, q.x, q.y + q.h), br = this.toPage(pc, q.x + q.w, q.y + q.h);
        this.setF32(rp, [...tl, ...tr, ...bl, ...br]);
        this.P.FPDFAnnot_AppendAttachmentPoints(a, rp);
        [tl, tr, bl, br].forEach(p => grow(p[0], p[1]));
      }
    }
    if (spec.ink) {
      for (const stroke of spec.ink) {
        const pp = this.malloc(stroke.length * 8);
        stroke.forEach(([x, y], i) => { const p = this.toPage(pc, x, y); this.setF32(pp + i * 8, p); grow(p[0], p[1]); });
        this.P.FPDFAnnot_AddInkStroke(a, pp, stroke.length);
        this.free(pp);
      }
    }
    if (spec.rect) {
      const p1 = this.toPage(pc, spec.rect.x, spec.rect.y), p2 = this.toPage(pc, spec.rect.x + spec.rect.w, spec.rect.y + spec.rect.h);
      grow(p1[0], p1[1]); grow(p2[0], p2[1]);
    }
    if (spec.point) {
      const p = this.toPage(pc, spec.point.x, spec.point.y);
      grow(p[0], p[1] - 20); grow(p[0] + 20, p[1]);
    }
    const pad = (spec.width || 1) / 2 + 1;
    const bb = bounds || [0, 0, 10, 10];
    const isMarkup = spec.subtype >= 9 && spec.subtype <= 12;
    this.setF32(rp, isMarkup || spec.subtype === ANNOT.TEXT || spec.subtype === ANNOT.REDACT
      ? [bb[0], bb[3], bb[2], bb[1]]
      : [bb[0] - pad, bb[3] + pad, bb[2] + pad, bb[1] - pad]);
    this.P.FPDFAnnot_SetRect(a, rp);
    this.free(rp);
    if (spec.subtype === ANNOT.REDACT) this.P.FPDFAnnot_SetColor(a, 1, R, G, B, 255);
    else this.P.FPDFAnnot_SetColor(a, 0, R, G, B, 255);
    if (spec.fill) { const [r2, g2, b2] = fromHex(spec.fill); this.P.FPDFAnnot_SetColor(a, 1, r2, g2, b2, 255); }
    if (spec.width) this.P.FPDFAnnot_SetBorder(a, 0, 0, spec.width);
    if (spec.opacity !== undefined && spec.opacity < 1) this.P.EPDFAnnot_SetOpacity(a, Math.round(spec.opacity * 255));
    if (spec.contents) this.setAnnotStr(a, 'Contents', spec.contents);
    this.setAnnotStr(a, 'T', spec.author || this.author);
    this.setAnnotStr(a, 'M', this.pdfDate());
    if (spec.subtype === ANNOT.TEXT) this.P.FPDFAnnot_SetFlags(a, 4 | 8 | 16); // Print, NoZoom, NoRotate
    else this.P.FPDFAnnot_SetFlags(a, 4);
    if (spec.subtype !== ANNOT.REDACT) this.P.EPDFAnnot_GenerateAppearance(a);
    const id = this.P.EPDFAnnot_GetObjectNumber(a);
    this.P.FPDFPage_CloseAnnot(a);
    this.touch(pc);
    return id;
  }
  updateAnnot(docId: number, key: number, id: number, patch: { contents?: string; color?: string }) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const a = this.P.EPDFPage_GetAnnotByObjectNumber(pc.page, id); if (!a) return false;
    if (patch.contents !== undefined) this.setAnnotStr(a, 'Contents', patch.contents);
    if (patch.color) { const [R, G, B] = fromHex(patch.color); this.P.FPDFAnnot_SetColor(a, 0, R, G, B, 255); this.P.EPDFAnnot_GenerateAppearance(a); }
    this.setAnnotStr(a, 'M', this.pdfDate());
    this.P.FPDFPage_CloseAnnot(a);
    this.touch(pc);
    return true;
  }
  /**
   * 주석 삭제/되살리기. 바로 지우지 않고 숨겨 두었다가(되돌리기 가능) 저장할 때 실제로 뺀다.
   */
  setAnnotRemoved(docId: number, key: number, id: number, removed: boolean) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const a = this.P.EPDFPage_GetAnnotByObjectNumber(pc.page, id); if (!a) return false;
    const f = this.P.FPDFAnnot_GetFlags(a);
    this.P.FPDFAnnot_SetFlags(a, removed ? f | 2 : f & ~2);
    this.P.FPDFPage_CloseAnnot(a);
    const set = d.removedAnnots.get(key) || new Set<number>();
    removed ? set.add(id) : set.delete(id);
    d.removedAnnots.set(key, set);
    this.touch(pc);
    return true;
  }

  /** 되돌리기용: 페이지를 통째로 임시 문서에 복사해 둔다 (원본 페이지는 그대로). 반환: 임시 문서 핸들.
   * 복사본은 이 문서(d.doc)와 따로여서 저장되지 않는다 → 영역 삭제한 내용은 저장본에 남지 않는다. */
  snapshotPage(docId: number, key: number): number {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    this.P.FPDFPage_GenerateContent(pc.page);
    const index = d.keys.indexOf(key);
    const tmp = this.P.FPDF_CreateNewDocument();
    const ip = this.malloc(4); this.M.HEAP32[ip >> 2] = index;
    this.P.FPDF_ImportPagesByIndex(tmp, d.doc, ip, 1, 0); this.free(ip);
    return tmp;
  }
  /** 되돌리기용: 현재 페이지를 snapshotPage로 떠 둔 복사본으로 바꾼다. tmp는 닫지 않아 다시 쓸 수 있다. */
  replacePage(docId: number, key: number, tmp: number) {
    const d = this.D(docId); const index = d.keys.indexOf(key);
    if (index < 0) return false;
    const pc = d.pages.get(key);
    if (pc) { this.closePage(pc); d.pages.delete(key); }
    this.P.FPDFPage_Delete(d.doc, index);
    const ip = this.malloc(4); this.M.HEAP32[ip >> 2] = 0;
    const ok = this.P.FPDF_ImportPagesByIndex(d.doc, tmp, ip, 1, index); this.free(ip);
    if (!ok) throw new Error('페이지를 복원할 수 없습니다');
    d.gen.set(key, this.gen(d, key) + 1); // 옛 객체 번호는 무효
    this.pageByKey(d, key).dirty = true;
    return true;
  }
  /** 더 안 쓰는 페이지 복사본을 닫아 메모리를 비운다 */
  closeSnapshot(tmp: number) { if (tmp) this.P.FPDF_CloseDocument(tmp); return true; }

  /** 영역 안의 글자·그림·선을 실제로 지운다(겉만 덮는 것이 아님). */
  redact(docId: number, key: number, rect: Rect, fill: string | null) {
    const id = this.addAnnot(docId, key, { subtype: ANNOT.REDACT, quads: [rect], rect, color: fill || '#000000' });
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const a = this.P.EPDFPage_GetAnnotByObjectNumber(pc.page, id);
    if (!fill) this.P.FPDFAnnot_SetColor(a, 1, 255, 255, 255, 0);
    const ok = this.P.EPDFAnnot_ApplyRedaction(pc.page, a);
    this.P.FPDFPage_CloseAnnot(a);
    this.touch(pc);
    return ok;
  }

  /** 영역 안의 글자만 지운다. 그림·선·표 테두리는 남긴다. 되돌릴 수 없다. */
  redactText(docId: number, key: number, rect: Rect) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const p1 = this.toPage(pc, rect.x, rect.y), p2 = this.toPage(pc, rect.x + rect.w, rect.y + rect.h);
    const L = Math.min(p1[0], p2[0]), R = Math.max(p1[0], p2[0]), B = Math.min(p1[1], p2[1]), T = Math.max(p1[1], p2[1]);
    const hit = (b: number[] | null) => !!b && b[0] < R && b[2] > L && b[1] < T && b[3] > B;
    // 양식 안 글자는 먼저 페이지로 꺼낸다
    const nested: number[] = [];
    this.walk(pc, (o, t, fm) => { if (t === OBJ_TEXT && fm) { const b = this.objBounds(o); if (b && hit(this.mapBounds(b, fm))) nested.push(o); } });
    this.liftObjs(d, pc, nested);
    // 글자가 아닌 객체(그림·선·양식)는 잠시 떼어 두었다가 다시 붙인다
    const keep: { h: number; idx: number }[] = [];
    const n = this.P.FPDFPage_CountObjects(pc.page);
    for (let i = 0; i < n; i++) { const o = this.P.FPDFPage_GetObject(pc.page, i); if (this.P.FPDFPageObj_GetType(o) !== OBJ_TEXT && hit(this.objBounds(o))) keep.push({ h: o, idx: i }); }
    for (const k of keep) this.P.FPDFPage_RemoveObject(pc.page, k.h);
    const rp = this.malloc(16);
    this.setF32(rp, [L, T, R, B]); // left top right bottom
    const ok = this.P.EPDFText_RedactInRect(pc.page, rp, false, false);
    this.free(rp);
    for (const k of keep) this.P.FPDFPage_InsertObjectAtIndex(pc.page, k.h, Math.min(k.idx, this.P.FPDFPage_CountObjects(pc.page)));
    this.touch(pc);
    return ok;
  }

  /** 글자 객체의 색·굵게를 바꾼다. 되돌리기용으로 바꾸기 전 상태를 돌려준다 */
  setTextStyle(docId: number, key: number, objs: number[], style: { color?: string; bold?: boolean; italic?: boolean }) {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const also = this.liftObjs(d, pc, objs);
    const before = objs.map(o => this.textStyleOf(o));
    const ITAL = 0.21; // 기울임 전단량 (≈12°)
    for (const o of objs) {
      const cur = this.textStyleOf(o);
      const rgb = style.color ? [...fromHex(style.color), cur.fill[3]] : cur.fill;
      this.P.FPDFPageObj_SetFillColor(o, rgb[0], rgb[1], rgb[2], rgb[3]);
      // 기울임: 글자 행렬의 전단량을 목표값(켜면 0.21, 끄면 0)으로 맞춘다
      if (style.italic !== undefined) {
        const m = cur.m, cs = this.matShear(m), delta = (style.italic ? ITAL : 0) - cs;
        if (Math.abs(delta) > 1e-4) this.setMatrix(o, [m[0], m[1], m[2] + m[0] * delta, m[3] + m[1] * delta, m[4], m[5]]);
      }
      if (cur.mode === TEXTMODE_INVISIBLE) continue;
      const bold = style.bold ?? cur.mode === TEXTMODE_FILL_STROKE;
      if (bold) this.fakeBold(o, rgb, this.fontSize(o) * Math.hypot(...this.objMatrix(o).slice(2, 4) as [number, number]));
      else this.P.FPDFTextObj_SetTextRenderMode(o, TEXTMODE_FILL);
    }
    this.touch(pc);
    return { before, also };
  }
  restoreTextStyle(docId: number, key: number, states: { h: number; fill: number[]; stroke: number[]; width: number; mode: number; m?: M6 }[]) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    for (const s of states) {
      this.P.FPDFPageObj_SetFillColor(s.h, s.fill[0], s.fill[1], s.fill[2], s.fill[3]);
      this.P.FPDFPageObj_SetStrokeColor(s.h, s.stroke[0], s.stroke[1], s.stroke[2], s.stroke[3]);
      this.P.FPDFPageObj_SetStrokeWidth(s.h, s.width);
      this.P.FPDFTextObj_SetTextRenderMode(s.h, s.mode);
      if (s.m) this.setMatrix(s.h, s.m);
    }
    this.touch(pc);
    return true;
  }
  private textStyleOf(o: number) {
    const p = this.malloc(20);
    this.P.FPDFPageObj_GetStrokeColor(o, p, p + 4, p + 8, p + 12);
    const stroke = this.u32(p, 4);
    this.P.FPDFPageObj_GetStrokeWidth(o, p + 16);
    const width = this.f32(p + 16, 1)[0];
    this.free(p);
    return { h: o, fill: this.objColor(o), stroke, width, mode: this.P.FPDFTextObj_GetTextRenderMode(o), m: this.objMatrix(o) };
  }
  /** 글자 줄에 밑줄 선을 넣거나(on) 아래 깔린 밑줄 선을 지운다(off). 되돌리기용 변경 내역을 돌려준다 */
  underlineObjs(docId: number, key: number, objs: number[], on: boolean): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    this.liftObjs(d, pc, objs);
    // 글줄의 가로 범위와, 글자 행렬에서 읽은 기준선(baseline) 높이·글자 크기
    let L = Infinity, R = -Infinity, baseY = Infinity, vsize = 0;
    for (const o of objs) {
      const b = this.objBounds(o); if (b) { L = Math.min(L, b[0]); R = Math.max(R, b[2]); }
      const m = this.objMatrix(o); baseY = Math.min(baseY, m[5]); vsize = Math.max(vsize, this.fontSize(o) * Math.hypot(m[2], m[3]));
    }
    if (!vsize) vsize = this.fontSize(objs[0]) || 12;
    const yU = baseY - vsize * 0.13; // 기준선 바로 아래(글자에 붙게)
    const gen = this.gen(d, key);
    if (!on) {
      const removed: { h: number; idx: number }[] = [];
      const hits: number[] = [];
      // 이 글줄의 기준선 근처(±글자높이)에 걸친 우리 밑줄 선을 찾아 지운다
      this.walk(pc, (o, t) => { if (t === OBJ_PATH && this.P.FPDFPageObj_CountMarks(o) && this.metaOf(o)?.t === 'uline') { const b = this.objBounds(o); if (b && b[0] < R - 0.5 && b[2] > L + 0.5 && b[3] > yU - vsize * 0.5 && b[3] < yU + vsize * 0.6) hits.push(o); } }, false);
      for (const o of hits) removed.push({ h: o, idx: this.objIndex(pc, o) });
      for (const o of hits) this.P.FPDFPage_RemoveObject(pc.page, o);
      this.touch(pc);
      return { key, gen, removed, added: [], substituted: false };
    }
    const size = vsize;
    const col = this.objColor(objs[0]);
    const path = this.P.FPDFPageObj_CreateNewPath(L, yU);
    this.P.FPDFPath_LineTo(path, R, yU);
    this.P.FPDFPageObj_SetStrokeColor(path, col[0], col[1], col[2], 255);
    this.P.FPDFPageObj_SetStrokeWidth(path, Math.max(0.4, size * 0.055));
    this.P.FPDFPageObj_SetLineCap(path, 0);
    this.P.FPDFPath_SetDrawMode(path, 0, true);
    this.P.FPDFPage_InsertObject(pc.page, path);
    this.setObjMeta(d, path, { t: 'uline' });
    this.touch(pc);
    return { key, gen, removed: [], added: [{ h: path, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 }], substituted: false };
  }

  /* ───────────── 원본 글자 편집 (페이지 객체) ───────────── */
  private objMatrix(o: number): M6 { const p = this.malloc(24); this.P.FPDFPageObj_GetMatrix(o, p); const m = this.f32(p, 6) as M6; this.free(p); return m; }
  private objBounds(o: number) { const p = this.malloc(16); const ok = this.P.FPDFPageObj_GetBounds(o, p, p + 4, p + 8, p + 12); const v = this.f32(p, 4); this.free(p); return ok ? v : null; } // l b r t
  private objText(o: number, tp: number) { return this.readW((b, l) => this.P.FPDFTextObj_GetText(o, tp, b, l)); }
  private objColor(o: number) { const p = this.malloc(16); this.P.FPDFPageObj_GetFillColor(o, p, p + 4, p + 8, p + 12); const v = this.u32(p, 4); this.free(p); return v; }
  private fontSize(o: number) { const p = this.malloc(4); this.P.FPDFTextObj_GetFontSize(o, p); const v = this.f32(p, 1)[0]; this.free(p); return v; }
  private fontName(f: number) {
    const n = this.P.FPDFFont_GetBaseFontName(f, 0, 0); if (n <= 1) return '';
    const b = this.malloc(n); this.P.FPDFFont_GetBaseFontName(f, b, n); const s = this.M.UTF8ToString(b); this.free(b); return s;
  }

  /** 페이지의 글자 객체를 줄 단위로 묶어 돌려준다 */
  textRuns(docId: number, key: number): TextRun[] {
    const d = this.D(docId); const pc = this.pageByKey(d, key); pc.pinned = true;
    const tp = this.textPage(pc);
    type Item = { o: number; text: string; raw: string | null; m: M6; size: number; vs: number; ang: number; font: number; fname: string; color: number[]; mode: number; b: number[]; ox: number; oy: number; left: number; right: number };
    const items: Item[] = [];
    const names = new Map<number, string>();
    const fname = (f: number): string => { const had = names.get(f); if (had !== undefined) return had; const n = this.fontName(f).replace(/^[A-Z]{6}\+/, '').replace(/[,-](Regular|Roman|Normal)$/i, ''); names.set(f, n); return n; };
    // PDFium 글자 흐름에서 객체마다 처음·끝 글자 번호 (사이에 띄어쓰기가 있는지 알아보는 데 쓴다)
    const span = new Map<number, [number, number]>();
    const nChars = this.P.FPDFText_CountChars(tp);
    for (let i = 0; i < nChars; i++) { const o = this.P.FPDFText_GetTextObject(tp, i); if (!o) continue; const sp = span.get(o); if (sp) sp[1] = i; else span.set(o, [i, i]); }
    const spaceBetween = (a: number, b: number): boolean | null => {
      const sa = span.get(a), sb = span.get(b); if (!sa || !sb) return null;
      if (sb[0] === sa[1] + 1) return false;
      if (sb[0] > sa[1] + 1 && sb[0] - sa[1] <= 3) { for (let i = sa[1] + 1; i < sb[0]; i++) if (this.P.FPDFText_GetUnicode(tp, i) === 32) return true; return false; }
      return null;
    };
    const frame = (ang: number, x: number, y: number) => { const c = Math.cos(-ang), s = Math.sin(-ang); return [x * c - y * s, x * s + y * c]; };
    this.walk(pc, (o, t, fm) => {
      if (t !== OBJ_TEXT) return;
      const text = this.objText(o, tp);
      if (!text || !text.trim()) return;
      const mt = this.P.FPDFPageObj_CountMarks(o) ? this.metaOf(o) : null;
      if (!fm && mt?.t === 'tb') return; // 글상자 글자는 글상자로 수정한다
      const raw: string | null = mt?.t === 'addtext' ? mt.s : null;
      let b = this.objBounds(o); if (!b) return;
      let m = this.objMatrix(o);
      if (fm) { m = mul(m, fm); b = this.mapBounds(b, fm); }
      const size = this.fontSize(o), ang = Math.atan2(m[1], m[0]);
      const [ox, oy] = frame(ang, m[4], m[5]);
      const xs = [[b[0], b[1]], [b[2], b[3]], [b[0], b[3]], [b[2], b[1]]].map(([x, y]) => frame(ang, x, y)[0]);
      const font = this.P.FPDFTextObj_GetFont(o);
      items.push({ o, text, raw, m, size, vs: size * Math.hypot(m[2], m[3]), ang, font, fname: fname(font), color: this.objColor(o), mode: this.P.FPDFTextObj_GetTextRenderMode(o), b, ox, oy, left: Math.min(...xs), right: Math.max(...xs) });
    });
    const rules = this.verticalRules(pc);
    // 1) 같은 기울기·같은 기준선끼리 한 줄로 모은다 (내용 순서가 뒤섞여 있어도 화면 위치로)
    const angKey = (a: number) => Math.round(a * 50);
    items.sort((a, b) => angKey(a.ang) - angKey(b.ang) || b.oy - a.oy || a.left - b.left);
    const lines: Item[][] = [];
    for (const it of items) {
      const ln = lines.length ? lines[lines.length - 1] : null, f = ln?.[0];
      if (ln && f && angKey(f.ang) === angKey(it.ang) && Math.abs(f.oy - it.oy) < Math.max(f.vs, it.vs) * 0.3) ln.push(it);
      else lines.push([it]);
    }
    // 2) 줄 안에서 왼쪽부터: 모양이 같고 가까우면 한 덩어리. 표의 세로줄을 넘거나 멀리 떨어지면 나눈다
    const runs: TextRun[] = [];
    for (const ln of lines) {
      ln.sort((a, b) => a.left - b.left);
      let cur: { items: Item[]; text: string; right: number } | null = null;
      for (const it of ln) {
        if (cur) {
          const p = cur.items[cur.items.length - 1];
          const gap = it.left - cur.right;
          const sameLook = Math.abs(p.vs - it.vs) < Math.max(0.6, p.vs * 0.08) && p.color.join() === it.color.join() && p.mode === it.mode;
          const sameFont = p.fname === it.fname;
          const near = gap > -it.vs * 0.5 && gap < it.vs * (sameFont ? 1.0 : 0.3);
          const ruled = Math.abs(it.ang) < 0.01 && rules.some(r => r.x > cur!.right - 0.3 && r.x < it.left + 0.3 && r.y0 < it.oy + it.vs * 0.2 && r.y1 > it.oy + it.vs * 0.3);
          if (sameLook && near && !ruled) {
            const known = spaceBetween(p.o, it.o);
            const needSpace = !/\s$/.test(cur.text) && !/^\s/.test(it.text) && (known ?? (gap > it.vs * 0.25 && !/^[·.,:;)\]}%]/.test(it.text) && !/[·(\[{]$/.test(cur.text)));
            cur.text += (needSpace ? ' ' : '') + it.text; cur.items.push(it); cur.right = Math.max(cur.right, it.right);
            continue;
          }
          runs.push(this.makeRun(pc, cur.items, cur.text));
        }
        cur = { items: [it], text: it.text, right: it.right };
      }
      if (cur) runs.push(this.makeRun(pc, cur.items, cur.text));
    }
    // 밑줄: 우리가 넣은 밑줄 선(메타 t:'uline')이 글줄 밑에 깔려 있으면 그 글줄에 귀속시킨다
    const ulines = this.underlineRects(pc);
    if (ulines.length) for (const run of runs) {
      const rr = run.rect; // 화면(표시) 좌표
      const mine = ulines.filter(u => u.x < rr.x + rr.w - 1 && u.x + u.w > rr.x + 1 && u.y > rr.y + rr.h * 0.55 && u.y < rr.y + rr.h * 1.6);
      if (mine.length) { run.underline = true; const hs = mine.map(u => u.h).filter(h => h); if (hs.length) run.uobjs = hs; }
    }
    // 묶음 번호: 글자 글리프에 달린 묶음 메타를 글줄에 노출한다 (글자+도형 함께 묶기)
    for (const run of runs) { const g = this.metaOf(run.objs[0])?.g; if (g) run.g = g; }
    return runs;
  }
  /** 우리가 넣은 밑줄 선들의 화면 좌표 사각형 + 손잡이(최상위 path만) */
  private underlineRects(pc: PageCtx): (Rect & { h: number })[] {
    const out: (Rect & { h: number })[] = [];
    this.walk(pc, (o, t, fm) => {
      if (t !== OBJ_PATH) return;
      if (this.P.FPDFPageObj_CountMarks(o) === 0) return;
      const mt = this.metaOf(o); if (mt?.t !== 'uline') return;
      let bb = this.objBounds(o); if (!bb) return;
      if (fm) bb = this.mapBounds(bb, fm);
      out.push({ ...this.toDisp(pc, bb[0], bb[1], bb[2], bb[3]), h: fm ? 0 : o });
    }, false);
    return out;
  }
  /** 표의 세로줄 (페이지 좌표). 글자 줄을 칸마다 나누는 데 쓴다 */
  private verticalRules(pc: PageCtx) {
    const rules: { x: number; y0: number; y1: number }[] = [];
    let budget = 40000;
    const pt = this.malloc(8);
    this.walk(pc, (o, t, fm) => {
      if (t !== OBJ_PATH || budget <= 0) return;
      const b0 = this.objBounds(o); if (!b0) return;
      const bb = fm ? this.mapBounds(b0, fm) : b0;
      if (bb[2] - bb[0] < 3 && bb[3] - bb[1] > 3) { rules.push({ x: (bb[0] + bb[2]) / 2, y0: bb[1], y1: bb[3] }); return; }
      const n = this.P.FPDFPath_CountSegments(o); if (n <= 0 || n > 4000) return;
      budget -= n;
      let m = this.objMatrix(o); if (fm) m = mul(m, fm);
      const pts: number[][] = []; const flush = () => {
        if (pts.length < 2) { pts.length = 0; return; }
        const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
        const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
        if (w < 3 && h > 3) rules.push({ x: (Math.max(...xs) + Math.min(...xs)) / 2, y0: Math.min(...ys), y1: Math.max(...ys) });
        else for (let i = 1; i < pts.length; i++) { const a = pts[i - 1], c = pts[i]; if (Math.abs(a[0] - c[0]) < 0.8 && Math.abs(a[1] - c[1]) > 3) rules.push({ x: (a[0] + c[0]) / 2, y0: Math.min(a[1], c[1]), y1: Math.max(a[1], c[1]) }); }
        pts.length = 0;
      };
      for (let i = 0; i < n; i++) {
        const sg = this.P.FPDFPath_GetPathSegment(o, i); if (!sg) continue;
        const type = this.P.FPDFPathSegment_GetType(sg);
        if (!this.P.FPDFPathSegment_GetPoint(sg, pt, pt + 4)) continue;
        const [x, y] = this.f32(pt, 2);
        if (type === 2 /* MOVETO */) flush();
        pts.push(ap(m, x, y));
        if (this.P.FPDFPathSegment_GetClose(sg) && pts.length) pts.push(pts[0]);
      }
      flush();
    }, false);
    this.free(pt);
    return rules;
  }
  private makeRun(pc: PageCtx, items: any[], text: string): TextRun {
    let l = Infinity, b = Infinity, r = -Infinity, t = -Infinity;
    for (const it of items) { l = Math.min(l, it.b[0]); b = Math.min(b, it.b[1]); r = Math.max(r, it.b[2]); t = Math.max(t, it.b[3]); }
    const f = items[0];
    const name = this.fontName(f.font);
    const weight = this.P.FPDFFont_GetWeight(f.font);
    const ip = this.malloc(4); this.P.FPDFFont_GetItalicAngle(f.font, ip); const fontItalic = this.M.HEAP32[ip >> 2] !== 0 || /Italic|Oblique/i.test(name); this.free(ip);
    // 글꼴 자체가 기울임이 아니어도, 우리가 넣은 전단(shear) 행렬이면 기울임으로 본다
    const shear = this.matShear(f.m);
    const [ox, oy] = ap(pc.m, f.m[4], f.m[5]);
    return {
      objs: items.map((i: any) => i.o), text: ((items.length === 1 && items[0].raw != null ? items[0].raw : text) as string).replace(/\s+$/, ''), rect: this.toDisp(pc, l, b, r, t),
      inForm: items.some((i: any) => pc.nested?.has(i.o)),
      size: Math.round(f.vs * 10) / 10, color: toHex(f.color[0], f.color[1], f.color[2]),
      // 굵게: 굵은 글꼴이거나, 외곽선 겹쳐 그리기(fake bold)면 굵게로 본다
      font: name.replace(/^[A-Z]{6}\+/, ''), bold: weight >= 600 || /Bold|Black|Heavy|Semibold|Demi/i.test(name) || f.mode === TEXTMODE_FILL_STROKE,
      italic: fontItalic || shear > 0.1, embedded: !!this.P.FPDFFont_GetIsEmbedded(f.font), invisible: f.mode === TEXTMODE_INVISIBLE, underline: false,
      origin: { x: ox, y: oy }, angle: Math.round(-f.ang * 180 / Math.PI) % 360,
    };
  }
  /** 글자 행렬의 전단량(y축이 x축 쪽으로 기운 정도). 똑바른 글자는 ≈0, 기울임은 0.2 안팎 */
  private matShear(m: M6) { const d = m[0] * m[0] + m[1] * m[1]; return d ? (m[0] * m[2] + m[1] * m[3]) / d : 0; }

  /** 페이지에서 해당 글꼴이 이미 그린 글자 모음 (재사용 가능 여부 판단용) */
  private fontChars(pc: PageCtx, font: number) {
    const tp = this.textPage(pc);
    const set = new Set<string>();
    this.walk(pc, (o, t) => { if (t === OBJ_TEXT && this.P.FPDFTextObj_GetFont(o) === font) for (const ch of this.objText(o, tp)) set.add(ch); }, false);
    return set;
  }

  /**
   * 원본 글자 줄을 새 글자로 바꾼다.
   * - 원래 글꼴에 필요한 글자가 다 있으면 원래 글꼴을 그대로 쓴다(모양 유지).
   * - 없으면 Noto Sans KR 부분 글꼴을 문서에 넣어 진짜 글자(벡터)로 쓴다. 이미지로 바꾸지 않는다.
   * 원래 객체는 떼어 두었다가 되돌리기에 쓴다.
   */
  async editRun(docId: number, key: number, objs: number[], newText: string, opts: { font?: string } = {}): Promise<ObjChange> {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const also = this.liftObjs(d, pc, objs);
    const first = objs[0];
    const m = this.objMatrix(first), size = this.fontSize(first), font = this.P.FPDFTextObj_GetFont(first);
    const color = this.objColor(first), mode = this.P.FPDFTextObj_GetTextRenderMode(first);
    const lines = newText.replace(/\r/g, '').split('\n');
    const chars = [...new Set([...lines.join('')])];
    const known = this.fontChars(pc, font);
    const embedded = !!this.P.FPDFFont_GetIsEmbedded(font);
    let reuse = !opts.font && chars.every(c => known.has(c) || c === ' ' || (!embedded && c.charCodeAt(0) < 256));
    // 한글 글꼴이 여러 조각(부분 글꼴)으로 나뉜 PDF: 같은 이름의 조각들을 이어 써서 원래 글꼴을 지킨다
    let pieceFonts: { font: number; chars: Set<string> }[] | null = null;
    if (!reuse && !opts.font && embedded) {
      const base = this.baseFontName(font);
      const cands = this.fontCharMap(pc).filter(c => this.baseFontName(c.font) === base && this.P.FPDFFont_GetIsEmbedded(c.font));
      cands.sort((a, b) => (b.font === font ? 1 : 0) - (a.font === font ? 1 : 0));
      if (cands.length > 1 && chars.every(c => c === ' ' || cands.some(k => k.chars.has(c)))) pieceFonts = cands;
    }
    if (pieceFonts) { reuse = true; }
    const splitWords = reuse && !pieceFonts && embedded && !known.has(' ') && lines.some(l => l.includes(' '));
    let useFont = font, fake = false;
    if (!reuse) {
      const name = this.fontName(font);
      fake = this.P.FPDFFont_GetWeight(font) >= 600 || /Bold|Black|Heavy/i.test(name);
      const sub = opts.font || (/myeongjo|myungjo|batang|times|serif|mincho|song|gungsuh|명조|바탕|궁서|garamond|georgia/i.test(name) ? 'nanum-myeongjo' : 'noto-sans');
      useFont = await this.loadSubsetFont(d, lines.join(''), sub);
    }
    const index = this.objIndex(pc, first);
    const removed = objs.map(o => ({ h: o, idx: this.objIndex(pc, o) }));
    for (const o of objs) this.P.FPDFPage_RemoveObject(pc.page, o);
    const added: { h: number; idx: number }[] = [];
    const vs = size * Math.hypot(m[2], m[3]);
    const ux = m[2] / Math.hypot(m[2], m[3]), uy = m[3] / Math.hypot(m[2], m[3]); // 글줄의 위쪽 방향
    const dirLen = Math.hypot(m[0], m[1]) || 1, dx = m[0] / dirLen, dyv = m[1] / dirLen; // 글줄 진행 방향
    const place = (o: number) => {
      this.P.FPDFPageObj_SetFillColor(o, color[0], color[1], color[2], color[3]);
      if (mode === TEXTMODE_INVISIBLE) this.P.FPDFTextObj_SetTextRenderMode(o, TEXTMODE_INVISIBLE);
      const at = Math.min(index + added.length, this.P.FPDFPage_CountObjects(pc.page));
      this.P.FPDFPage_InsertObjectAtIndex(pc.page, o, at);
      added.push({ h: o, idx: at });
    };
    const tagLine = (line: string, start: number) => { if (added.length > start && (/ {2,}/.test(line) || /^ /.test(line))) this.setObjMeta(d, added[start].h, { t: 'addtext', s: line }); };
    lines.forEach((line, i) => {
      if (!line && lines.length > 1) return;
      const lineStart = added.length;
      const dy = i * vs * 1.25;
      let ox = m[4] - ux * dy, oy = m[5] - uy * dy;
      if (pieceFonts) {
        // 글자마다 그 글자가 든 조각 글꼴을 선택해 이어 붙인다. 앞으로 나아가는 거리는 정확히 잰다
        const pf = pieceFonts;
        const pieces: { font: number; text: string }[] = [];
        for (const ch of line) {
          const last = pieces[pieces.length - 1];
          if (last && (last.font < 0 ? ch === ' ' : (pf.find(k => k.font === last.font)!.chars.has(ch)))) { last.text += ch; continue; }
          if (ch === ' ') { const k = pf.find(k => k.chars.has(' ')); if (k && last && last.font === k.font) last.text += ch; else pieces.push({ font: k ? k.font : -1, text: ch }); continue; }
          pieces.push({ font: pf.find(k => k.chars.has(ch))!.font, text: ch });
        }
        for (const pc2 of pieces) {
          if (pc2.font < 0) { const adv = pc2.text.length * size * 0.28; ox += m[0] * adv; oy += m[1] * adv; continue; }
          const o = this.P.FPDFPageObj_CreateTextObj(d.doc, pc2.font, size);
          const w = this.wstr(pc2.text); this.P.FPDFText_SetText(o, w); this.free(w);
          this.setMatrix(o, [m[0], m[1], m[2], m[3], ox, oy]);
          place(o);
          const adv = this.advance(d, pc2.font, size, pc2.text);
          ox += m[0] * adv; oy += m[1] * adv;
        }
        tagLine(line, lineStart);
        return;
      }
      // 원래 글꼴에 공백 글자가 없으면 낱말마다 객체를 나눠 놓는다
      const pieces = splitWords ? line.split(/( +)/).filter(Boolean) : [line];
      for (const piece of pieces) {
        if (splitWords && /^ +$/.test(piece)) { const adv = piece.length * vs * 0.28; ox += dx * adv; oy += dyv * adv; continue; }
        const o = this.P.FPDFPageObj_CreateTextObj(d.doc, useFont, size);
        const w = this.wstr(piece); this.P.FPDFText_SetText(o, w); this.free(w);
        this.setMatrix(o, [m[0], m[1], m[2], m[3], ox, oy]);
        this.P.FPDFPageObj_SetFillColor(o, color[0], color[1], color[2], color[3]);
        if (mode === TEXTMODE_INVISIBLE) this.P.FPDFTextObj_SetTextRenderMode(o, TEXTMODE_INVISIBLE);
        else if (fake) this.fakeBold(o, color, size);
        const at = Math.min(index + added.length, this.P.FPDFPage_CountObjects(pc.page));
        this.P.FPDFPage_InsertObjectAtIndex(pc.page, o, at);
        added.push({ h: o, idx: at });
        if (splitWords) {
          const b = this.objBounds(o);
          if (b) { const proj = [[b[0], b[1]], [b[2], b[3]], [b[0], b[3]], [b[2], b[1]]].map(([x, y]) => (x - ox) * dx + (y - oy) * dyv); const adv = Math.max(...proj); ox += dx * adv; oy += dyv * adv; }
        }
      }
      tagLine(line, lineStart);
    });
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed, added, substituted: !reuse, also };
  }
  /** 글꼴 이름 (부분 글꼴 접두어·Regular 떼고) */
  private baseFontName(f: number) { return this.fontName(f).replace(/^[A-Z]{6}\+/, '').replace(/[,-](Regular|Roman|Normal)$/i, ''); }
  /** 페이지에 쓰인 글꼴마다 그 글꼴로 그린 글자 모음 */
  private fontCharMap(pc: PageCtx) {
    const tp = this.textPage(pc), map = new Map<number, Set<string>>();
    this.walk(pc, (o, t) => { if (t !== OBJ_TEXT) return; const f = this.P.FPDFTextObj_GetFont(o); let set = map.get(f); if (!set) { set = new Set(); map.set(f, set); } for (const ch of this.objText(o, tp)) set.add(ch); }, false);
    return [...map].map(([font, chars]) => ({ font, chars }));
  }
  /** 글자들이 앞으로 나아가는 거리 (글자 공간 단위): 두 번 이어 쓴 것과 한 번 쓴 것의 오른쪽 끝 차이 */
  private advance(d: DocCtx, font: number, size: number, text: string) {
    const right = (t: string) => {
      const o = this.P.FPDFPageObj_CreateTextObj(d.doc, font, size);
      const w = this.wstr(t); this.P.FPDFText_SetText(o, w); this.free(w);
      this.setMatrix(o, [1, 0, 0, 1, 0, 0]);
      const b = this.objBounds(o); this.P.FPDFPageObj_Destroy(o);
      return b ? b[2] : 0;
    };
    if (!text.trim()) return text.length * size * 0.28;
    return Math.max(0, right(text + text) - right(text));
  }
  private fakeBold(o: number, color: number[], size: number) {
    this.P.FPDFTextObj_SetTextRenderMode(o, TEXTMODE_FILL_STROKE);
    this.P.FPDFPageObj_SetStrokeColor(o, color[0], color[1], color[2], color[3] ?? 255);
    this.P.FPDFPageObj_SetStrokeWidth(o, Math.max(0.2, size * 0.035));
  }
  private setMatrix(o: number, m: number[], image = false) { const p = this.malloc(24); this.setF32(p, m); image ? this.P.FPDFImageObj_SetMatrix(o, m[0], m[1], m[2], m[3], m[4], m[5]) : this.P.FPDFPageObj_SetMatrix(o, p); this.free(p); }
  private objIndex(pc: PageCtx, o: number) {
    const n = this.P.FPDFPage_CountObjects(pc.page);
    for (let i = 0; i < n; i++) if (this.P.FPDFPage_GetObject(pc.page, i) === o) return i;
    return n;
  }
  private gen(d: DocCtx, key: number) { return d.gen.get(key) || 0; }
  private async loadSubsetFont(d: DocCtx, text: string, fontId = 'noto-sans') {
    const sub = await this.fonts.subset(text + ' ', fontId);
    const p = this.put(sub);
    const f = this.P.FPDFText_LoadFont(d.doc, p, sub.length, FONT_TRUETYPE, true);
    this.free(p);
    if (!f) throw new Error('글꼴을 문서에 포함할 수 없습니다');
    return f;
  }

  pageGen(docId: number, key: number) { return this.gen(this.D(docId), key); }
  /** 컴퓨터 글꼴을 엔진에 등록 (이후 font id로 쓴다) */
  registerFont(id: string, bytes: Uint8Array, index = 0) { this.fonts.register(id, bytes, index); return true; }
  hasFont(id: string) { return this.fonts.has(id); }

  /* ───────────── 양식(Form XObject) 안의 객체 ───────────── */
  /** 페이지의 객체를 양식 안까지 훑는다. fm: 그 객체가 든 양식 공간 → 페이지 공간 행렬 (페이지에 바로 있으면 null) */
  private walk(pc: PageCtx, fn: (o: number, type: number, fm: M6 | null) => void, record = true) {
    if (record) pc.nested = new Map();
    const n = this.P.FPDFPage_CountObjects(pc.page);
    for (let i = 0; i < n; i++) {
      const o = this.P.FPDFPage_GetObject(pc.page, i);
      const t = this.P.FPDFPageObj_GetType(o);
      fn(o, t, null);
      if (t === OBJ_FORM) this.walkForm(pc, o, o, this.objMatrix(o), [], 0, fn, record);
    }
  }
  private walkForm(pc: PageCtx, form: number, top: number, fm: M6, path: number[], depth: number, fn: (o: number, type: number, fm: M6 | null) => void, record: boolean) {
    if (depth > 5) return;
    const n = this.P.FPDFFormObj_CountObjects(form);
    for (let i = 0; i < n; i++) {
      const o = this.P.FPDFFormObj_GetObject(form, i); if (!o) continue;
      const t = this.P.FPDFPageObj_GetType(o);
      const info: NestedInfo = { parent: form, top, fm, path: [...path, i] };
      if (record) pc.nested!.set(o, info);
      fn(o, t, fm);
      if (t === OBJ_FORM) this.walkForm(pc, o, top, mul(this.objMatrix(o), fm), info.path, depth + 1, fn, record);
    }
  }
  private mapBounds(b: number[], m: M6) {
    const pts = [ap(m, b[0], b[1]), ap(m, b[2], b[3]), ap(m, b[0], b[3]), ap(m, b[2], b[1])];
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  /** 양식의 생김새 지문: 같은 양식(스트림)을 여러 곳에서 쓰는지 알아보는 데 쓴다 */
  private formSig(form: number) {
    const n = this.P.FPDFFormObj_CountObjects(form);
    const parts: string[] = [String(n)];
    for (let i = 0; i < Math.min(n, 10); i++) {
      const o = this.P.FPDFFormObj_GetObject(form, i);
      const b = this.objBounds(o);
      parts.push(this.P.FPDFPageObj_GetType(o) + ':' + (b ? b.map(v => Math.round(v * 10)).join(',') : '-'));
    }
    return parts.join('|');
  }
  private atPath(top: number, path: number[]): { o: number; parent: number; fm: M6 } | null {
    let parent = top, fm = this.objMatrix(top), o = 0;
    for (let k = 0; k < path.length; k++) {
      if (this.P.FPDFPageObj_GetType(parent) !== OBJ_FORM) return null;
      o = this.P.FPDFFormObj_GetObject(parent, path[k]); if (!o) return null;
      if (k < path.length - 1) { fm = mul(this.objMatrix(o), fm); parent = o; }
    }
    return { o, parent, fm };
  }
  /** 양식 안 객체를 양식에서 꺼내 페이지에 바로 놓는다. 모양과 글꼴은 그대로. */
  private liftOne(pc: PageCtx, o: number, parent: number, fm: M6, top: number) {
    const m = this.objMatrix(o);
    if (!this.P.FPDFFormObj_RemoveObject(parent, o)) return false;
    this.setMatrix(o, mul(m, fm));
    this.P.FPDFPageObj_TransformClipPath(o, fm[0], fm[1], fm[2], fm[3], fm[4], fm[5]);
    this.P.FPDFPage_InsertObjectAtIndex(pc.page, o, Math.min(this.objIndex(pc, top) + 1, this.P.FPDFPage_CountObjects(pc.page)));
    pc.nested?.delete(o);
    pc.dirty = true;
    return true;
  }
  /**
   * 수정할 객체 가운데 양식 안에 든 것을 꺼낸다.
   * 양식 스트림은 여러 페이지(또는 한 페이지의 여러 곳)이 함께 쓸 수 있어서, 같은 양식을 쓰는 다른 곳에서도
   * 같은 객체를 함께 꺼내야 그쪽 글자가 사라지지 않는다. 돌려주는 값: 함께 바뀐 다른 페이지의 키
   */
  private liftObjs(d: DocCtx, pc: PageCtx, objs: number[]): number[] {
    if (!pc.nested || !objs.some(o => pc.nested!.has(o))) return [];
    pc.dirty = true; // 훑는 동안 내려가지 않게
    const list = objs.map(o => ({ o, info: pc.nested!.get(o) })).filter(x => x.info) as { o: number; info: NestedInfo }[];
    // 같은 양식 안에서 뒤쪽 번호부터 꺼내야 앞쪽 번호가 바뀌지 않는다
    list.sort((a, b) => { const pa = a.info.path, pb = b.info.path; for (let k = 0; k < Math.max(pa.length, pb.length); k++) { const x = pa[k] ?? -1, y = pb[k] ?? -1; if (x !== y) return y - x; } return 0; });
    const tops = [...new Set(list.map(x => x.info.top))];
    const sigs = new Map(tops.map(t => [t, this.formSig(t)]));
    // 같은 지문의 양식을 쓰는 다른 곳 찾기
    const twins: { pc: PageCtx; top: number; srcTop: number }[] = [];
    for (const key of d.keys) {
      const other = this.pageByKey(d, key);
      const n = this.P.FPDFPage_CountObjects(other.page);
      for (let i = 0; i < n; i++) {
        const o = this.P.FPDFPage_GetObject(other.page, i);
        if (this.P.FPDFPageObj_GetType(o) !== OBJ_FORM) continue;
        for (const t of tops) if (o !== t && this.formSig(o) === sigs.get(t)) { twins.push({ pc: other, top: o, srcTop: t }); other.dirty = true; }
      }
    }
    const also = new Set<number>();
    for (const { o, info } of list) {
      for (const tw of twins) {
        if (tw.srcTop !== info.top) continue;
        const hit = this.atPath(tw.top, info.path);
        if (hit && this.P.FPDFPageObj_GetType(hit.o) === this.P.FPDFPageObj_GetType(o)) { this.liftOne(tw.pc, hit.o, hit.parent, hit.fm, tw.top); if (tw.pc !== pc) also.add(tw.pc.key); }
      }
      this.liftOne(pc, o, info.parent, info.fm, info.top);
    }
    for (const k of also) this.touch(this.pageByKey(d, k));
    return [...also];
  }
  /**
   * 겹친 순서 바꾸기. front 맨 앞 / back 맨 뒤 / forward 한 단계 앞 / backward 한 단계 뒤.
   * 한 단계는 선택한 것과 겹치는 바로 위(아래) 객체를 넘는다. 돌려주는 값은 되돌리기용 원래 자리.
   */
  reorder(docId: number, key: number, objs: number[], how: 'front' | 'back' | 'forward' | 'backward') {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const also = this.liftObjs(d, pc, objs);
    const n = this.P.FPDFPage_CountObjects(pc.page);
    const list: number[] = []; for (let i = 0; i < n; i++) list.push(this.P.FPDFPage_GetObject(pc.page, i));
    const sel = new Set(objs);
    const before = objs.map(o => ({ h: o, idx: list.indexOf(o) })).filter(x => x.idx >= 0).sort((a, b) => a.idx - b.idx);
    if (!before.length) return { before, also, changed: false };
    let u = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { h } of before) { const b = this.objBounds(h); if (b) u = [Math.min(u[0], b[0]), Math.min(u[1], b[1]), Math.max(u[2], b[2]), Math.max(u[3], b[3])]; }
    const overlaps = (o: number) => { const b = this.objBounds(o); return !!b && b[0] < u[2] && b[2] > u[0] && b[1] < u[3] && b[3] > u[1]; };
    const pageBg = (o: number) => { const b = this.objBounds(o); return !!b && this.P.FPDFPageObj_GetType(o) === OBJ_PATH && (b[2] - b[0]) > pc.w * 0.95 && (b[3] - b[1]) > pc.h * 0.95; };
    const lo = before[0].idx, hi = before[before.length - 1].idx;
    let anchor = 0, after = true;
    if (how === 'front') anchor = -1;
    else if (how === 'back') { anchor = 0; for (const o of list) { if (sel.has(o)) continue; if (pageBg(o)) anchor = o; else break; } after = !!anchor; if (!anchor) anchor = -2; }
    else if (how === 'forward') { anchor = list.slice(hi + 1).find(o => !sel.has(o) && overlaps(o)) || 0; if (!anchor) return { before, also, changed: false }; }
    else { anchor = list.slice(0, lo).reverse().find(o => !sel.has(o) && overlaps(o) && !pageBg(o)) || 0; after = false; if (!anchor) return { before, also, changed: false }; }
    for (const { h } of before) this.P.FPDFPage_RemoveObject(pc.page, h);
    const count = () => this.P.FPDFPage_CountObjects(pc.page);
    let at = anchor === -1 ? count() : anchor === -2 ? 0 : this.objIndex(pc, anchor) + (after ? 1 : 0);
    for (const { h } of before) { this.P.FPDFPage_InsertObjectAtIndex(pc.page, h, Math.min(at, count())); at++; }
    this.touch(pc);
    return { before, also, changed: true };
  }
  /** reorder 되돌리기: 원래 자리로 */
  restoreOrder(docId: number, key: number, before: { h: number; idx: number }[]) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    for (const { h } of before) if (this.objIndex(pc, h) < this.P.FPDFPage_CountObjects(pc.page)) this.P.FPDFPage_RemoveObject(pc.page, h);
    for (const { h, idx } of [...before].sort((a, b) => a.idx - b.idx)) this.P.FPDFPage_InsertObjectAtIndex(pc.page, h, Math.min(idx, this.P.FPDFPage_CountObjects(pc.page)));
    this.touch(pc);
    return true;
  }
  /** 객체 삭제(떼어 두기) */
  removeObjs(docId: number, key: number, objs: number[]): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const also = this.liftObjs(d, pc, objs);
    const removed = objs.map(o => ({ h: o, idx: this.objIndex(pc, o) }));
    for (const o of objs) this.P.FPDFPage_RemoveObject(pc.page, o);
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed, added: [], substituted: false, also };
  }
  setMeta(docId: number, key: string, value: string) {
    const d = this.D(docId); const p = this.wstr(value);
    const ok = this.P.EPDF_SetMetaText(d.doc, key, p); this.free(p); return ok;
  }
  /** 되돌리기/다시하기용: 객체를 떼거나 다시 붙인다 */
  detach(docId: number, key: number, gen: number, objs: { h: number }[]) {
    const d = this.D(docId); if (this.gen(d, key) !== gen) return false;
    const pc = this.pageByKey(d, key);
    for (const o of objs) this.P.FPDFPage_RemoveObject(pc.page, o.h);
    this.touch(pc); return true;
  }
  attach(docId: number, key: number, gen: number, objs: { h: number; idx: number }[]) {
    const d = this.D(docId); if (this.gen(d, key) !== gen) return false;
    const pc = this.pageByKey(d, key);
    for (const o of [...objs].sort((a, b) => a.idx - b.idx)) this.P.FPDFPage_InsertObjectAtIndex(pc.page, o.h, Math.min(o.idx, this.P.FPDFPage_CountObjects(pc.page)));
    this.touch(pc); return true;
  }
  /** 화면 좌표 dx,dy만큼 이동 (scale이 있으면 기준점 둘레로 확대) */
  transformObjs(docId: number, key: number, gen: number, objs: number[], dx: number, dy: number, scale: number | [number, number] = 1, about?: { x: number; y: number }) {
    const d = this.D(docId); if (this.gen(d, key) !== gen) return false;
    const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const also = this.liftObjs(d, pc, objs);
    // 화면 공간 변환 T를 페이지 공간으로: inv ∘ T ∘ m  (m: page→disp)
    const ax = about?.x ?? 0, ay = about?.y ?? 0;
    const [sx, sy] = Array.isArray(scale) ? scale : [scale, scale];
    const T: M6 = [sx, 0, 0, sy, ax - ax * sx + dx, ay - ay * sy + dy];
    const PT = mul(mul(pc.m, T), pc.inv);
    const before = this.unionBounds(pc, objs);
    for (const o of objs) this.P.FPDFPageObj_Transform(o, PT[0], PT[1], PT[2], PT[3], PT[4], PT[5]);
    this.touch(pc);
    // 다시 그릴 범위: 옮기기 전 자리 + 옮긴 뒤 자리 (화면 좌표)
    const bounds = this.joinRects(before, this.unionBounds(pc, objs));
    return also.length ? { also, bounds } : { bounds };
  }
  /** 객체들이 차지하는 화면 영역 (테두리·글자 번짐 여유 포함). 페이지에 직접 놓인 객체만 — 양식 안 객체가 섞이면 null(전체 다시 그리기) */
  private unionBounds(pc: PageCtx, hs: number[]): Rect | null {
    let L = Infinity, B = Infinity, R = -Infinity, T = -Infinity;
    for (const o of hs) {
      const b = this.objBounds(o); if (!b) continue;
      L = Math.min(L, b[0]); B = Math.min(B, b[1]); R = Math.max(R, b[2]); T = Math.max(T, b[3]);
    }
    if (!isFinite(L)) return null;
    const r = this.toDisp(pc, L, B, R, T), pad = 3;
    return { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 };
  }
  private joinRects(a: Rect | null, b: Rect | null): Rect | null {
    if (!a || !b) return a || b;
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  }
  /** 바뀐 객체(새로 생긴 것·빠진 것)가 차지하는 화면 영역. 페이지 밖(양식 안)의 새 객체가 있으면 null */
  changeBounds(docId: number, key: number, added: number[], removed: number[]): Rect | null {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    if (added.length) {
      const on = new Set<number>(); const n = this.P.FPDFPage_CountObjects(pc.page);
      for (let i = 0; i < n; i++) on.add(this.P.FPDFPage_GetObject(pc.page, i));
      if (added.some(h => !on.has(h))) return null;
    }
    return this.unionBounds(pc, [...added, ...removed]);
  }

  /** 고른 객체들을 똑같이 복제한다(제자리에). 복제본 핸들을 added로 돌려주며, 옮기기는 뒤이어 transformObjs로 한다. */
  cloneObjs(docId: number, key: number, gen: number, objs: number[]): ObjChange | false {
    const d = this.D(docId); if (this.gen(d, key) !== gen) return false;
    const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const tp = this.textPage(pc); // 글자 복제에 쓰니 touch(글자쪽 닫음) 전에 잡아 둔다
    const added: { h: number; idx: number }[] = [];
    for (const o of objs) {
      const n = this.cloneOne(d, pc, o, tp);
      if (n) added.push({ h: n, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 });
    }
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added, substituted: false };
  }
  /** 객체 하나를 종류별로 다시 만들어 페이지에 넣는다. 못 만들면 0 */
  private cloneOne(d: DocCtx, pc: PageCtx, o: number, tp: number): number {
    const type = this.P.FPDFPageObj_GetType(o);
    let n = 0;
    if (type === OBJ_PATH) {
      const pt = this.malloc(8), segN = this.P.FPDFPath_CountSegments(o);
      if (segN <= 0 || segN > 20000) { this.free(pt); return 0; }
      let bez: number[][] = [];
      for (let i = 0; i < segN; i++) {
        const sg = this.P.FPDFPath_GetPathSegment(o, i); if (!sg) continue;
        const st = this.P.FPDFPathSegment_GetType(sg);
        if (!this.P.FPDFPathSegment_GetPoint(sg, pt, pt + 4)) continue;
        const [x, y] = this.f32(pt, 2);
        if (st === 2) { if (!n) n = this.P.FPDFPageObj_CreateNewPath(x, y); else this.P.FPDFPath_MoveTo(n, x, y); bez = []; }
        else if (st === 0 && n) { this.P.FPDFPath_LineTo(n, x, y); }
        else if (st === 1 && n) { bez.push([x, y]); if (bez.length === 3) { this.P.FPDFPath_BezierTo(n, bez[0][0], bez[0][1], bez[1][0], bez[1][1], bez[2][0], bez[2][1]); bez = []; } }
        if (this.P.FPDFPathSegment_GetClose(sg) && n) this.P.FPDFPath_Close(n);
      }
      this.free(pt);
      if (!n) return 0;
      const cp = this.malloc(40);
      this.P.FPDFPath_GetDrawMode(o, cp, cp + 4); const fillMode = this.M.HEAP32[cp >> 2], strokeOn = this.M.HEAP32[(cp + 4) >> 2];
      this.P.FPDFPageObj_GetFillColor(o, cp + 8, cp + 12, cp + 16, cp + 20); const fc = this.u32(cp + 8, 4);
      this.P.FPDFPageObj_GetStrokeColor(o, cp + 8, cp + 12, cp + 16, cp + 20); const sc = this.u32(cp + 8, 4);
      this.P.FPDFPageObj_GetStrokeWidth(o, cp + 24); const sw = this.f32(cp + 24, 1)[0];
      this.free(cp);
      this.P.FPDFPageObj_SetFillColor(n, fc[0], fc[1], fc[2], fc[3]);
      this.P.FPDFPageObj_SetStrokeColor(n, sc[0], sc[1], sc[2], sc[3]);
      this.P.FPDFPageObj_SetStrokeWidth(n, sw);
      this.P.FPDFPath_SetDrawMode(n, fillMode, !!strokeOn);
      try { this.P.FPDFPageObj_SetLineCap(n, this.P.FPDFPageObj_GetLineCap(o)); this.P.FPDFPageObj_SetLineJoin(n, this.P.FPDFPageObj_GetLineJoin(o)); } catch { /* 선택 기능 */ }
    } else if (type === OBJ_TEXT) {
      const font = this.P.FPDFTextObj_GetFont(o), size = this.fontSize(o), txt = this.objText(o, tp);
      n = this.P.FPDFPageObj_CreateTextObj(d.doc, font, size);
      if (!n) return 0;
      if (txt) { const wp = this.wstr(txt); this.P.FPDFText_SetText(n, wp); this.free(wp); }
      const fc = this.objColor(o); this.P.FPDFPageObj_SetFillColor(n, fc[0], fc[1], fc[2], fc[3]);
      try { this.P.FPDFTextObj_SetTextRenderMode(n, this.P.FPDFTextObj_GetTextRenderMode(o)); } catch { /* */ }
    } else if (type === OBJ_IMAGE) {
      const bm = this.P.FPDFImageObj_GetBitmap(o); if (!bm) return 0;
      n = this.P.FPDFPageObj_NewImageObj(d.doc);
      if (!n) { this.P.FPDFBitmap_Destroy(bm); return 0; }
      this.P.FPDFImageObj_SetBitmap(0, 0, n, bm);
      this.P.FPDFBitmap_Destroy(bm);
    } else return 0;
    // 자리(행렬)·AirPDF 표시 복사
    this.setMatrix(n, this.objMatrix(o), type === OBJ_IMAGE);
    const meta = this.metaOf(o); if (meta) this.setObjMeta(d, n, meta);
    this.P.FPDFPage_InsertObject(pc.page, n);
    return n;
  }

  /** 편집 모드에서 고를 수 있는 그림/도형 객체 */
  pageObjects(docId: number, key: number): PageObjInfo[] {
    const d = this.D(docId); const pc = this.pageByKey(d, key); pc.pinned = true;
    const out: PageObjInfo[] = [];
    const groups = new Map<string, PageObjInfo & { b: number[] }>();
    this.walk(pc, (o, t, fm) => {
      if (t !== OBJ_IMAGE && t !== OBJ_PATH && t !== OBJ_TEXT) return;
      const meta = !fm && t !== OBJ_IMAGE ? this.metaOf(o) : null;
      if (t === OBJ_TEXT && meta?.t !== 'tb') return;
      if (meta?.t === 'ocrfix') return; // 스캔 글자를 고친 자리의 덮개는 페이지의 일부
      let b = this.objBounds(o); if (!b) return;
      if (fm) b = this.mapBounds(b, fm);
      if (meta?.t === 'tb') {
        const gr = groups.get(meta.g);
        if (gr) { gr.objs!.push(o); gr.b = [Math.min(gr.b[0], b[0]), Math.min(gr.b[1], b[1]), Math.max(gr.b[2], b[2]), Math.max(gr.b[3], b[3])]; }
        else { const it = { h: o, type: 'textbox' as const, rect: { x: 0, y: 0, w: 0, h: 0 }, objs: [o], meta, b }; groups.set(meta.g, it); out.push(it); }
        return;
      }
      const rect = this.toDisp(pc, b[0], b[1], b[2], b[3]);
      if (t === OBJ_PATH && !meta && (rect.w > pc.w * 0.95 && rect.h > pc.h * 0.95)) return; // 페이지 배경
      let vis: PageObjInfo['vis'];
      if (t === OBJ_PATH && !meta) {
        // 보이는지: 칠도 선도 없으면 빼고, 흰색으로만 칠한 상자(표 칸 바탕 등)는 눌러서 고르지 않게 표시
        const p2 = this.malloc(40);
        this.P.FPDFPath_GetDrawMode(o, p2, p2 + 4);
        const fillMode = this.M.HEAP32[p2 >> 2], strokeOn = this.M.HEAP32[(p2 + 4) >> 2];
        this.P.FPDFPageObj_GetFillColor(o, p2 + 8, p2 + 12, p2 + 16, p2 + 20);
        this.P.FPDFPageObj_GetStrokeColor(o, p2 + 24, p2 + 28, p2 + 32, p2 + 36);
        const fc = this.u32(p2 + 8, 4), sc = this.u32(p2 + 24, 4);
        this.free(p2);
        const fill = !!fillMode && fc[3] > 8, stroke = !!strokeOn && sc[3] > 8;
        if (!fill && !stroke) return;
        vis = { fill, stroke, ghost: fill && !stroke && fc[0] > 245 && fc[1] > 245 && fc[2] > 245 };
      }
      // 페이지 대부분을 덮는 그림(스캔·사진 PDF)은 페이지 바탕: 눌러서 잡지 않는다 (Alt+클릭으로는 잡힘)
      const bg = t === OBJ_IMAGE && rect.w * rect.h > pc.w * pc.h * 0.6;
      out.push({ h: o, type: t === OBJ_IMAGE ? 'image' : meta?.t === 'shape' ? 'shape' : meta?.t === 'free' ? 'free' : 'path', rect, inForm: !!fm, meta: meta || undefined, objs: [o], vis, bg: bg || undefined });
    });
    for (const gr of groups.values()) {
      // 글상자의 영역은 적어 둔 위치·폭을 쓴다 (글자 상자보다 정확)
      const m = gr.meta, r = this.toDisp(pc, gr.b[0], gr.b[1], gr.b[2], gr.b[3]);
      gr.rect = m.border || m.fill ? r : { x: Math.min(r.x, m.x), y: Math.min(r.y, m.y), w: Math.max(m.w, r.w), h: Math.max(r.h, r.y + r.h - m.y) };
      delete (gr as any).b;
    }
    return out;
  }

  /** 새 글자 삽입. x,y: 첫 줄 글자 상자의 왼쪽 위(화면 pt) */
  async addText(docId: number, key: number, spec: { x: number; y: number; text: string; size: number; color: string; bold?: boolean; invisible?: boolean; widthFit?: number; font?: string }): Promise<ObjChange> {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const lines = spec.text.replace(/\r/g, '').split('\n');
    const font = await this.loadSubsetFont(d, lines.join(''), spec.font);
    const added: { h: number; idx: number }[] = [];
    const [R, G, B] = fromHex(spec.color);
    lines.forEach((line, i) => {
      if (!line) return;
      const o = this.P.FPDFPageObj_CreateTextObj(d.doc, font, spec.size);
      const w = this.wstr(line); this.P.FPDFText_SetText(o, w); this.free(w);
      const baseY = spec.y + spec.size * (1.1 + i * 1.25);
      let m = this.uprightMatrix(pc, spec.x, baseY, 1);
      if (spec.widthFit) {
        this.setMatrix(o, (m));
        const b = this.objBounds(o);
        if (b) { const r = this.toDisp(pc, b[0], b[1], b[2], b[3]); const nat = r.w; if (nat > 0.1) m = this.uprightMatrix(pc, spec.x, baseY, spec.widthFit / nat); }
      }
      this.setMatrix(o, (m));
      this.P.FPDFPageObj_SetFillColor(o, R, G, B, 255);
      if (spec.invisible) this.P.FPDFTextObj_SetTextRenderMode(o, TEXTMODE_INVISIBLE);
      else if (spec.bold) this.fakeBold(o, [R, G, B, 255], spec.size);
      this.P.FPDFPage_InsertObject(pc.page, o);
      added.push({ h: o, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 });
      // PDFium 글자 추출은 연속 공백을 하나로 합치므로, 그런 줄은 원문을 메타에 적어 수정할 때 되살린다
      if (/ {2,}/.test(line) || /^ /.test(line)) this.setObjMeta(d, o, { t: 'addtext', s: line });
    });
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added, substituted: true };
  }
  /** 화면에서 똑바로 보이도록 하는 객체 행렬 (화면 (x,y)가 원점, sx: 가로 배율) */
  private uprightMatrix(pc: PageCtx, x: number, y: number, sx: number): M6 {
    const o = this.toPage(pc, x, y), rx = this.toPage(pc, x + 1, y), up = this.toPage(pc, x, y - 1);
    return [(rx[0] - o[0]) * sx, (rx[1] - o[1]) * sx, up[0] - o[0], up[1] - o[1], o[0], o[1]];
  }

  addImage(docId: number, key: number, spec: { bytes: Uint8Array; kind: 'jpg' | 'png'; x: number; y: number; w: number; h: number }): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const o = this.P.FPDFPageObj_NewImageObj(d.doc);
    const p = this.put(spec.bytes);
    const ok = spec.kind === 'jpg' ? this.P.EPDFImageObj_SetJpeg(pc.page, 0, o, p, spec.bytes.length) : this.P.EPDFImageObj_SetPng(pc.page, 0, o, p, spec.bytes.length);
    this.free(p);
    if (!ok) { this.P.FPDFPageObj_Destroy(o); throw new Error('이미지를 삽입할 수 없습니다'); }
    const bl = this.toPage(pc, spec.x, spec.y + spec.h), br = this.toPage(pc, spec.x + spec.w, spec.y + spec.h), tl = this.toPage(pc, spec.x, spec.y);
    this.setMatrix(o, ([br[0] - bl[0], br[1] - bl[1], tl[0] - bl[0], tl[1] - bl[1], bl[0], bl[1]]));
    this.P.FPDFPage_InsertObject(pc.page, o);
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added: [{ h: o, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 }], substituted: false };
  }

  /** 스캔 페이지의 바탕 그림을 원래 해상도로 꺼낸다 (보정용). 해당 없으면 null (그때는 화면 그림을 쓴다) */
  pageImage(docId: number, key: number): { data: Uint8ClampedArray; width: number; height: number } | null {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    if (this.P.FPDFPage_GetRotation(pc.page) !== 0) return null;
    const n = this.P.FPDFPage_CountObjects(pc.page);
    let best = 0, area = 0;
    for (let i = 0; i < n; i++) {
      const o = this.P.FPDFPage_GetObject(pc.page, i);
      if (this.P.FPDFPageObj_GetType(o) !== OBJ_IMAGE) continue;
      const b = this.objBounds(o); if (!b) continue;
      const a2 = (b[2] - b[0]) * (b[3] - b[1]); if (a2 > area) { area = a2; best = o; }
    }
    if (!best || area < pc.w * pc.h * 0.6) return null;
    // 회전·뒤집힘 없이 놓인 그림이면 원래 픽셀 그대로(GetBitmap), 아니면 놓인 모양대로(GetRenderedBitmap: 1pt=1px라 작다)
    const m = this.objMatrix(best);
    const plain = m[0] > 0 && m[3] > 0 && Math.abs(m[1]) < 1e-3 && Math.abs(m[2]) < 1e-3;
    const bm = plain ? this.P.FPDFImageObj_GetBitmap(best) : this.P.FPDFImageObj_GetRenderedBitmap(d.doc, pc.page, best); if (!bm) return null;
    try {
      const w = this.P.FPDFBitmap_GetWidth(bm), h = this.P.FPDFBitmap_GetHeight(bm);
      if (w * h > 16_000_000 || w < 200 || h < 200) return null;
      const fmt = this.P.FPDFBitmap_GetFormat(bm), stride = this.P.FPDFBitmap_GetStride(bm), ptr = this.P.FPDFBitmap_GetBuffer(bm), H8 = this.M.HEAPU8;
      const out = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        const row = ptr + y * stride;
        for (let x = 0; x < w; x++) {
          const o = (y * w + x) * 4;
          if (fmt === 1) { const g = H8[row + x]; out[o] = out[o + 1] = out[o + 2] = g; out[o + 3] = 255; }
          else { const bpp = fmt === 2 ? 3 : 4, s2 = row + x * bpp; out[o] = H8[s2 + 2]; out[o + 1] = H8[s2 + 1]; out[o + 2] = H8[s2]; out[o + 3] = fmt === 4 ? H8[s2 + 3] : 255; }
        }
      }
      // 투명한 곳은 흰 바탕으로
      for (let j = 3; j < out.length; j += 4) if (out[j] < 255) { const a3 = out[j] / 255; out[j - 3] = out[j - 3] * a3 + 255 * (1 - a3); out[j - 2] = out[j - 2] * a3 + 255 * (1 - a3); out[j - 1] = out[j - 1] * a3 + 255 * (1 - a3); out[j] = 255; }
      return { data: out, width: w, height: h };
    } finally { this.P.FPDFBitmap_Destroy(bm); }
  }
  /** 페이지 내용을 그림 한 장으로 바꾼다 (문서 보정). 원래 객체는 떼어 두어 되돌리기에 쓴다 */
  replaceWithImage(docId: number, key: number, spec: { bytes: Uint8Array; kind: 'jpg' | 'png'; iw?: number; ih?: number }): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const n = this.P.FPDFPage_CountObjects(pc.page);
    const removed: { h: number; idx: number }[] = [];
    for (let i = 0; i < n; i++) removed.push({ h: this.P.FPDFPage_GetObject(pc.page, i), idx: i });
    for (const r of [...removed].reverse()) this.P.FPDFPage_RemoveObject(pc.page, r.h);
    // 그림 비율을 지켜 페이지 안에 가운데로 (남는 곳은 흰 바탕)
    let x = 0, y = 0, w = pc.w, hh = pc.h;
    if (spec.iw && spec.ih) { const k = Math.min(pc.w / spec.iw, pc.h / spec.ih); w = spec.iw * k; hh = spec.ih * k; x = (pc.w - w) / 2; y = (pc.h - hh) / 2; }
    const ch = this.addImage(docId, key, { bytes: spec.bytes, kind: spec.kind, x, y, w, h: hh });
    return { ...ch, removed };
  }
  /** 선/사각형 등 도형(벡터 경로). segs: 화면 좌표 점 목록들 */
  private addPath(pc: PageCtx, d: DocCtx, polys: [number, number][][], o: { stroke?: string; width?: number; fill?: string; close?: boolean }) {
    const first = this.toPage(pc, polys[0][0][0], polys[0][0][1]);
    const path = this.P.FPDFPageObj_CreateNewPath(first[0], first[1]);
    polys.forEach((poly, pi) => {
      poly.forEach(([x, y], i) => {
        const p = this.toPage(pc, x, y);
        if (i === 0) { if (pi > 0) this.P.FPDFPath_MoveTo(path, p[0], p[1]); } else this.P.FPDFPath_LineTo(path, p[0], p[1]);
      });
      if (o.close) this.P.FPDFPath_Close(path);
    });
    if (o.stroke) { const [R, G, B] = fromHex(o.stroke); this.P.FPDFPageObj_SetStrokeColor(path, R, G, B, 255); this.P.FPDFPageObj_SetStrokeWidth(path, o.width || 1); }
    if (o.fill) { const [R, G, B] = fromHex(o.fill); this.P.FPDFPageObj_SetFillColor(path, R, G, B, 255); }
    this.P.FPDFPath_SetDrawMode(path, o.fill ? 1 : 0, !!o.stroke);
    this.P.FPDFPage_InsertObject(pc.page, path);
    return path;
  }
  /* ───────────── Air PDF 표시(marked content): 도형·글상자·자유선을 저장 뒤에도 다시 수정 위해 ───────────── */
  private setObjMeta(d: DocCtx, o: number, spec: any) {
    const mk = this.P.FPDFPageObj_AddMark(o, 'AirPDF');
    // 한글이 PDF 문자열에서 깨지지 않게 ASCII로만 적는다
    const json = JSON.stringify(spec).replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    if (mk) this.P.FPDFPageObjMark_SetStringParam(d.doc, o, mk, 'spec', json);
  }
  private metaOf(o: number): any | null {
    const n = this.P.FPDFPageObj_CountMarks(o);
    for (let i = 0; i < n; i++) {
      const mk = this.P.FPDFPageObj_GetMark(o, i); if (!mk) continue;
      const lp = this.malloc(4);
      const nb = this.malloc(64);
      this.P.FPDFPageObjMark_GetName(mk, nb, 64, lp);
      const name = this.M.UTF16ToString(nb); this.free(nb);
      if (name === 'AirPDF') {
        this.P.FPDFPageObjMark_GetParamStringValue(mk, 'spec', 0, 0, lp);
        const len = this.M.HEAP32[lp >> 2];
        const vb = this.malloc(len + 2); this.P.FPDFPageObjMark_GetParamStringValue(mk, 'spec', vb, len, lp);
        const v = this.M.UTF16ToString(vb); this.free(vb); this.free(lp);
        try { return JSON.parse(v); } catch { return null; }
      }
      this.free(lp);
    }
    return null;
  }
  /** 화면 좌표 경로 → PDF 경로 객체. segs: M/L/C/Z */
  private addSegPath(pc: PageCtx, segs: (string | number)[][], o: { stroke?: string; width?: number; fill?: string; opacity?: number }) {
    let path = 0;
    for (const sg of segs) {
      const t = sg[0];
      const pt = (i: number) => this.toPage(pc, sg[i] as number, sg[i + 1] as number);
      if (t === 'M') { const p = pt(1); if (!path) path = this.P.FPDFPageObj_CreateNewPath(p[0], p[1]); else this.P.FPDFPath_MoveTo(path, p[0], p[1]); }
      else if (t === 'L') { const p = pt(1); this.P.FPDFPath_LineTo(path, p[0], p[1]); }
      else if (t === 'C') { const a = pt(1), b = pt(3), c = pt(5); this.P.FPDFPath_BezierTo(path, a[0], a[1], b[0], b[1], c[0], c[1]); }
      else if (t === 'Z') this.P.FPDFPath_Close(path);
    }
    if (o.stroke) { const [R, G, B] = fromHex(o.stroke); this.P.FPDFPageObj_SetStrokeColor(path, R, G, B, Math.round((o.opacity ?? 1) * 255)); this.P.FPDFPageObj_SetStrokeWidth(path, o.width || 1); this.P.FPDFPageObj_SetLineCap(path, 1); this.P.FPDFPageObj_SetLineJoin(path, 1); }
    if (o.fill) { const [R, G, B] = fromHex(o.fill); this.P.FPDFPageObj_SetFillColor(path, R, G, B, 255); }
    this.P.FPDFPath_SetDrawMode(path, o.fill ? 1 : 0, !!o.stroke);
    this.P.FPDFPage_InsertObject(pc.page, path);
    return path;
  }
  private shapeSegs(kind: string, x: number, y: number, w: number, h: number, flip = false, radii?: number[]): (string | number)[][] {
    if (kind === 'line') return flip ? [['M', x, y + h], ['L', x + w, y]] : [['M', x, y], ['L', x + w, y + h]];
    if (kind === 'rect') {
      // 모서리 둥글기 [좌상, 우상, 우하, 좌하] — 한쪽이라도 있으면 둥근 사각형, 아니면 각진 사각형(기존과 동일)
      const lim = Math.min(w, h) / 2;
      const r = (radii || [0, 0, 0, 0]).map(v => Math.max(0, Math.min(v || 0, lim)));
      if (!r.some(v => v > 0.01)) return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
      const k = 0.5523, [tl, tr, br, bl] = r;
      return [
        ['M', x + tl, y],
        ['L', x + w - tr, y], ['C', x + w - tr + tr * k, y, x + w, y + tr - tr * k, x + w, y + tr],
        ['L', x + w, y + h - br], ['C', x + w, y + h - br + br * k, x + w - br + br * k, y + h, x + w - br, y + h],
        ['L', x + bl, y + h], ['C', x + bl - bl * k, y + h, x, y + h - bl + bl * k, x, y + h - bl],
        ['L', x, y + tl], ['C', x, y + tl - tl * k, x + tl - tl * k, y, x + tl, y],
        ['Z'],
      ];
    }
    const k = 0.5523, cx = x + w / 2, cy = y + h / 2, rx = w / 2, ry = h / 2;
    return [['M', cx + rx, cy], ['C', cx + rx, cy + ry * k, cx + rx * k, cy + ry, cx, cy + ry], ['C', cx - rx * k, cy + ry, cx - rx, cy + ry * k, cx - rx, cy],
      ['C', cx - rx, cy - ry * k, cx - rx * k, cy - ry, cx, cy - ry], ['C', cx + rx * k, cy - ry, cx + rx, cy - ry * k, cx + rx, cy], ['Z']];
  }
  addShape(docId: number, key: number, spec: { kind: 'rect' | 'line' | 'ellipse'; x: number; y: number; w: number; h: number; stroke?: string; width?: number; fill?: string }): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const flip = spec.kind === 'line' && (spec.w < 0) !== (spec.h < 0);
    const x = Math.min(spec.x, spec.x + spec.w), y = Math.min(spec.y, spec.y + spec.h), w = Math.abs(spec.w), h = Math.abs(spec.h);
    const path = this.addSegPath(pc, this.shapeSegs(spec.kind, x, y, w, h, flip), spec);
    this.setObjMeta(d, path, { t: 'shape', kind: spec.kind, stroke: spec.stroke || '', width: spec.width || 1, fill: spec.fill || '', flip });
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added: [{ h: path, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 }], substituted: false };
  }
  /** 체크 표시: 네모 칸 안에 ✓ / ✗ / ● 를 벡터로 넣는다 (rect는 화면 좌표의 칸 영역) */
  addMark(docId: number, key: number, spec: { kind: 'check' | 'x' | 'fill'; x: number; y: number; w: number; h: number; color: string; width: number }): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const { x, y, w, h, color } = spec;
    let path: number;
    if (spec.kind === 'fill') {
      path = this.addSegPath(pc, this.shapeSegs('ellipse', x + w * 0.24, y + h * 0.24, w * 0.52, h * 0.52), { fill: color });
      this.setObjMeta(d, path, { t: 'shape', kind: 'ellipse', stroke: '', width: 0, fill: color, flip: false });
    } else {
      const segs: (string | number)[][] = spec.kind === 'check'
        ? [['M', x + w * 0.15, y + h * 0.52], ['L', x + w * 0.40, y + h * 0.78], ['L', x + w * 0.87, y + h * 0.16]]
        : [['M', x + w * 0.2, y + h * 0.2], ['L', x + w * 0.8, y + h * 0.8], ['M', x + w * 0.8, y + h * 0.2], ['L', x + w * 0.2, y + h * 0.8]];
      path = this.addSegPath(pc, segs, { stroke: color, width: spec.width });
      this.setObjMeta(d, path, { t: 'free', stroke: color, width: spec.width, fill: '' });
    }
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added: [{ h: path, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 }], substituted: false };
  }
  /** 자유선: 손으로 그린 점들을 부드러운 곡선(베지에)으로 */
  addFree(docId: number, key: number, spec: { points: [number, number][]; stroke: string; width: number; opacity?: number }): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const pts: [number, number][] = [];
    for (const p of spec.points) { const l = pts[pts.length - 1]; if (!l || Math.hypot(p[0] - l[0], p[1] - l[1]) > 0.8) pts.push(p); }
    if (pts.length === 1) pts.push([pts[0][0] + 0.1, pts[0][1]]);
    const segs: (string | number)[][] = [['M', pts[0][0], pts[0][1]]];
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      segs.push(['C', p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6, p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6, p2[0], p2[1]]);
    }
    const path = this.addSegPath(pc, segs, { stroke: spec.stroke, width: spec.width, opacity: spec.opacity });
    this.setObjMeta(d, path, { t: 'free', stroke: spec.stroke, width: spec.width, fill: '' });
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added: [{ h: path, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 }], substituted: false };
  }
  /** 도형 선 색·굵기·채우기 바꾸기 (되돌리기용 이전 값을 돌려준다) */
  setShapeStyle(docId: number, key: number, objs: number[], st: { stroke?: string; width?: number; fill?: string }) {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const before = objs.map(o => this.pathStyleOf(o));
    for (const o of objs) {
      const cur = this.pathStyleOf(o);
      const stroke = st.stroke ?? cur.stroke, width = st.width ?? cur.width, fill = st.fill ?? cur.fill;
      this.applyPathStyle(o, { stroke, width, fill });
      const m = this.metaOf(o);
      if (m) { this.removeMeta(o); this.setObjMeta(d, o, { ...m, stroke, width, fill }); }
    }
    this.touch(pc);
    return before;
  }
  restoreShapeStyle(docId: number, key: number, states: { h: number; stroke: string; width: number; fill: string }[]) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    for (const s of states) { this.applyPathStyle(s.h, s); const m = this.metaOf(s.h); if (m) { this.removeMeta(s.h); this.setObjMeta(d, s.h, { ...m, stroke: s.stroke, width: s.width, fill: s.fill }); } }
    this.touch(pc); return true;
  }
  private removeMeta(o: number) {
    const n = this.P.FPDFPageObj_CountMarks(o);
    for (let i = n - 1; i >= 0; i--) { const mk = this.P.FPDFPageObj_GetMark(o, i); const nb = this.malloc(64), lp = this.malloc(4); this.P.FPDFPageObjMark_GetName(mk, nb, 64, lp); const name = this.M.UTF16ToString(nb); this.free(nb); this.free(lp); if (name === 'AirPDF') this.P.FPDFPageObj_RemoveMark(o, mk); }
  }
  /** 고른 객체들에 묶음 번호(g)를 달거나(gid>0) 뗀다(gid=0). 되돌리기용 이전 값 반환 */
  setGroup(docId: number, key: number, objs: number[], gid: number): { before: { h: number; g: number }[] } {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const before = objs.map(o => ({ h: o, g: this.metaOf(o)?.g || 0 }));
    for (const o of objs) this.writeGroup(d, o, gid);
    this.touch(pc);
    return { before };
  }
  restoreGroup(docId: number, key: number, before: { h: number; g: number }[]) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    for (const { h, g } of before) this.writeGroup(d, h, g);
    this.touch(pc); return true;
  }
  private writeGroup(d: DocCtx, o: number, gid: number) {
    const m = this.metaOf(o) || {};
    this.removeMeta(o);
    const nm: any = { ...m }; if (gid) nm.g = gid; else delete nm.g;
    if (Object.keys(nm).length) this.setObjMeta(d, o, nm);
  }
  private pathStyleOf(o: number) {
    const p = this.malloc(36);
    const m = this.P.FPDFPath_GetDrawMode(o, p, p + 4);
    const fillMode = this.M.HEAP32[p >> 2], strokeOn = this.M.HEAP32[(p + 4) >> 2];
    this.P.FPDFPageObj_GetStrokeColor(o, p + 8, p + 12, p + 16, p + 20);
    const sc = this.u32(p + 8, 3);
    this.P.FPDFPageObj_GetStrokeWidth(o, p + 24);
    const width = this.f32(p + 24, 1)[0];
    this.free(p);
    const fc = this.objColor(o);
    void m;
    return { h: o, stroke: strokeOn ? toHex(sc[0], sc[1], sc[2]) : '', width, fill: fillMode ? toHex(fc[0], fc[1], fc[2]) : '' };
  }
  private applyPathStyle(o: number, st: { stroke: string; width: number; fill: string }) {
    if (st.stroke) { const [R, G, B] = fromHex(st.stroke); this.P.FPDFPageObj_SetStrokeColor(o, R, G, B, 255); this.P.FPDFPageObj_SetStrokeWidth(o, st.width || 1); }
    if (st.fill) { const [R, G, B] = fromHex(st.fill); this.P.FPDFPageObj_SetFillColor(o, R, G, B, 255); }
    this.P.FPDFPath_SetDrawMode(o, st.fill ? 1 : 0, !!st.stroke);
  }
  /** 도형을 새 크기로 다시 그린다 (선 굵기가 찌그러지지 않게) */
  reshape(docId: number, key: number, objs: number[], rect: Rect): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const o = objs[0]; const m = this.metaOf(o);
    if (!m || m.t !== 'shape') throw new Error('다시 그릴 수 없는 도형입니다');
    const removed = [{ h: o, idx: this.objIndex(pc, o) }];
    this.P.FPDFPage_RemoveObject(pc.page, o);
    const path = this.addSegPath(pc, this.shapeSegs(m.kind, rect.x, rect.y, Math.max(1, rect.w), Math.max(1, rect.h), m.flip, m.r), m);
    this.P.FPDFPage_RemoveObject(pc.page, path);
    this.P.FPDFPage_InsertObjectAtIndex(pc.page, path, removed[0].idx);
    this.setObjMeta(d, path, m);
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed, added: [{ h: path, idx: removed[0].idx }], substituted: false };
  }

  /** 사각형 모서리 둥글기 바꾸기. radii = [좌상, 우상, 우하, 좌하] (화면 단위). 도형을 그 자리에 다시 그린다 */
  setCorners(docId: number, key: number, objs: number[], rect: Rect, radii: number[]): ObjChange {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const o = objs[0]; const m = this.metaOf(o);
    if (!m || m.t !== 'shape' || m.kind !== 'rect') throw new Error('모서리를 둥글게 처리할 수 없는 도형입니다');
    const lim = Math.min(rect.w, rect.h) / 2;
    const r = radii.map(v => Math.max(0, Math.min(v || 0, lim)));
    const nm = { ...m, r };
    const removed = [{ h: o, idx: this.objIndex(pc, o) }];
    this.P.FPDFPage_RemoveObject(pc.page, o);
    const path = this.addSegPath(pc, this.shapeSegs('rect', rect.x, rect.y, Math.max(1, rect.w), Math.max(1, rect.h), m.flip, r), nm);
    this.P.FPDFPage_RemoveObject(pc.page, path);
    this.P.FPDFPage_InsertObjectAtIndex(pc.page, path, removed[0].idx);
    this.setObjMeta(d, path, nm);
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed, added: [{ h: path, idx: removed[0].idx }], substituted: false };
  }

  /** 글상자: 테두리·배경(벡터) + 폭에 맞춰 줄 바꾼 진짜 글자. 모두 같은 묶음 번호로 표시해 나중에 통째로 수정한다 */
  async addTextBox(docId: number, key: number, spec: TextBoxSpec, at?: number): Promise<ObjChange & { rect: Rect }> {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const g = spec.g || 'tb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const font = spec.font || 'noto-sans';
    let ttf: any = null; try { ttf = await this.fonts.outlines(font); } catch { /* CFF 글꼴은 대략 계산 */ }
    const width = (t: string) => ttf ? ttf.width(t, spec.size) : [...t].reduce((s, c) => s + spec.size * (c.charCodeAt(0) > 0x2e80 ? 0.95 : 0.55), 0);
    const inner = Math.max(spec.size, spec.w - spec.pad * 2);
    const lines: string[] = [];
    for (const para of spec.text.replace(/\r/g, '').split('\n')) {
      let cur = '';
      for (const tok of para.split(/(\s+)/)) {
        if (!tok) continue;
        if (width(cur + tok) <= inner || !cur) {
          if (width(tok) > inner && !/^\s+$/.test(tok)) { for (const ch of tok) { if (cur && width(cur + ch) > inner) { lines.push(cur); cur = ''; } cur += ch; } }
          else cur += tok;
        } else { lines.push(cur.replace(/\s+$/, '')); cur = /^\s+$/.test(tok) ? '' : tok; }
      }
      lines.push(cur.replace(/\s+$/, ''));
    }
    const lh = spec.size * (spec.lh || 1.3);
    const hgt = Math.max(spec.size * 1.4, lines.length * lh) + spec.pad * 2;
    const rect = { x: spec.x, y: spec.y, w: spec.w, h: spec.minH ? Math.max(spec.minH, hgt) : hgt };
    const meta = { ...spec, t: 'tb', g, text: spec.text };
    const objs: number[] = [];
    if (spec.border || spec.fill) {
      const p = this.addSegPath(pc, this.shapeSegs('rect', rect.x, rect.y, rect.w, rect.h), { stroke: spec.border || undefined, width: spec.bw || 1, fill: spec.fill || undefined });
      objs.push(p);
    }
    const allText = lines.join('');
    if (allText.trim()) {
      const f = await this.loadSubsetFont(d, allText, font);
      const [R, G, B] = fromHex(spec.color);
      const top = rect.y + spec.pad + (rect.h - spec.pad * 2 - lines.length * lh) * (spec.valign === 'middle' ? 0.5 : 0);
      lines.forEach((ln, i) => {
        if (!ln) return;
        const o = this.P.FPDFPageObj_CreateTextObj(d.doc, f, spec.size);
        const w = this.wstr(ln); this.P.FPDFText_SetText(o, w); this.free(w);
        const tw = width(ln);
        const x = spec.align === 'center' ? rect.x + (rect.w - tw) / 2 : spec.align === 'right' ? rect.x + rect.w - spec.pad - tw : rect.x + spec.pad;
        const base = top + i * lh + (lh - spec.size) / 2 + spec.size * 0.86;
        this.setMatrix(o, this.uprightMatrix(pc, x, base, 1));
        this.P.FPDFPageObj_SetFillColor(o, R, G, B, 255);
        if (spec.bold) this.fakeBold(o, [R, G, B, 255], spec.size);
        this.P.FPDFPage_InsertObject(pc.page, o);
        objs.push(o);
      });
    }
    const added: { h: number; idx: number }[] = [];
    for (const o of objs) {
      this.setObjMeta(d, o, meta);
      if (at !== undefined) { this.P.FPDFPage_RemoveObject(pc.page, o); this.P.FPDFPage_InsertObjectAtIndex(pc.page, o, Math.min(at + added.length, this.P.FPDFPage_CountObjects(pc.page))); added.push({ h: o, idx: at + added.length }); }
      else added.push({ h: o, idx: this.objIndex(pc, o) });
    }
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added, substituted: true, rect };
  }
  /** 글상자 수정: 이전 묶음을 떼어 두고 새로 만든다 */
  async replaceTextBox(docId: number, key: number, objs: number[], spec: TextBoxSpec): Promise<ObjChange & { rect: Rect }> {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const removed = objs.map(o => ({ h: o, idx: this.objIndex(pc, o) })).sort((a, b) => a.idx - b.idx);
    for (const o of objs) this.P.FPDFPage_RemoveObject(pc.page, o);
    const ch = await this.addTextBox(docId, key, spec, removed[0]?.idx);
    return { ...ch, removed };
  }

  /** 표: 선(벡터) + 칸마다 진짜 글자 */
  async addTable(docId: number, key: number, t: TableSpec): Promise<ObjChange> {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const added: { h: number; idx: number }[] = [];
    const push = (h: number) => added.push({ h, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 });
    const xs = [t.x]; t.cols.forEach(w => xs.push(xs[xs.length - 1] + w));
    const ys = [t.y]; t.rows.forEach(h => ys.push(ys[ys.length - 1] + h));
    const X1 = xs[xs.length - 1], Y1 = ys[ys.length - 1];
    if (t.headerFill) push(this.addPath(pc, d, [[[t.x, t.y], [X1, t.y], [X1, ys[1]], [t.x, ys[1]]]], { fill: t.headerFill, close: true }));
    const lines: [number, number][][] = [];
    ys.forEach(y => lines.push([[t.x, y], [X1, y]]));
    xs.forEach(x => lines.push([[x, t.y], [x, Y1]]));
    push(this.addPath(pc, d, lines, { stroke: t.border, width: t.borderWidth }));
    const allText = t.cells.flat().join('');
    if (allText.trim()) {
      const font = await this.loadSubsetFont(d, allText, t.font);
      const [R, G, B] = fromHex(t.color);
      for (let r = 0; r < t.rows.length; r++) for (let c = 0; c < t.cols.length; c++) {
        const cell = (t.cells[r]?.[c] || '').split('\n');
        const fs = t.fontSize, lh = fs * 1.25;
        const blockH = cell.length * lh;
        cell.forEach((line, li) => {
          if (!line) return;
          const o = this.P.FPDFPageObj_CreateTextObj(d.doc, font, fs);
          const w = this.wstr(line); this.P.FPDFText_SetText(o, w); this.free(w);
          const top = ys[r] + (t.rows[r] - blockH) / 2 + li * lh;
          const base = top + fs * 0.95;
          let x = xs[c] + t.padding;
          this.setMatrix(o, (this.uprightMatrix(pc, x, base, 1)));
          const align = t.align?.[c] || (r === 0 && t.headerFill ? 'center' : 'left');
          if (align !== 'left') {
            const b = this.objBounds(o);
            if (b) { const rr = this.toDisp(pc, b[0], b[1], b[2], b[3]); const tw = rr.w; const cw = t.cols[c] - t.padding * 2; x = align === 'center' ? xs[c] + (t.cols[c] - tw) / 2 : xs[c] + t.padding + cw - tw; }
            this.setMatrix(o, (this.uprightMatrix(pc, x, base, 1)));
          }
          this.P.FPDFPageObj_SetFillColor(o, R, G, B, 255);
          if (r === 0 && t.headerBold) this.fakeBold(o, [R, G, B, 255], fs);
          this.P.FPDFPage_InsertObject(pc.page, o); push(o);
        });
      }
    }
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed: [], added, substituted: true };
  }

  /** OCR 결과를 보이지 않는 글자층으로 얹어 검색·복사가 되게 한다 */
  async addOcrLayer(docId: number, key: number, words: { text: string; x: number; y: number; w: number; h: number }[]): Promise<ObjChange> {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const all = words.map(w => w.text).join('');
    if (!all.trim()) return { key, gen: this.gen(d, key), removed: [], added: [], substituted: true };
    const font = await this.loadSubsetFont(d, all);
    // 다시 인식하면 예전 글자층(보이지 않는 글자)은 떼어 내고 새로 얹는다 (되돌리면 예전 것이 돌아온다)
    const removed: { h: number; idx: number }[] = [];
    const n0 = this.P.FPDFPage_CountObjects(pc.page);
    for (let i = 0; i < n0; i++) { const o = this.P.FPDFPage_GetObject(pc.page, i); if (this.P.FPDFPageObj_GetType(o) === OBJ_TEXT && this.P.FPDFTextObj_GetTextRenderMode(o) === TEXTMODE_INVISIBLE) removed.push({ h: o, idx: i }); }
    for (const r of [...removed].reverse()) this.P.FPDFPage_RemoveObject(pc.page, r.h);
    const added: { h: number; idx: number }[] = [];
    for (const wd of words) {
      if (!wd.text.trim()) continue;
      const size = Math.max(2, wd.h * 0.88);
      const o = this.P.FPDFPageObj_CreateTextObj(d.doc, font, size);
      const w = this.wstr(wd.text); this.P.FPDFText_SetText(o, w); this.free(w);
      const base = wd.y + wd.h * 0.86;
      this.setMatrix(o, (this.uprightMatrix(pc, wd.x, base, 1)));
      const b = this.objBounds(o);
      if (b) { const r = this.toDisp(pc, b[0], b[1], b[2], b[3]); const nat = Math.max(r.w, 0.1); this.setMatrix(o, (this.uprightMatrix(pc, wd.x, base, wd.w / nat))); }
      this.P.FPDFTextObj_SetTextRenderMode(o, TEXTMODE_INVISIBLE);
      this.P.FPDFPage_InsertObject(pc.page, o);
      added.push({ h: o, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 });
    }
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed, added, substituted: true };
  }
  /**
   * 스캔 글자 고치기: OCR 글자층(보이지 않는 글자)을 고치면, 그 자리의 그림 글자를 종이색으로 덮고
   * 새 글자를 보이게 쓴다. 빈 글로 고치면 그림 속 글자를 지운 것처럼 덮기만 한다.
   */
  async editOcrRun(docId: number, key: number, objs: number[], newText: string, o: { bg: string; color: string; font?: string; ink?: Rect; bold?: boolean; oldText?: string }): Promise<ObjChange> {
    const d = this.D(docId); const pc = this.pageByKey(d, key); this.assertOwned(pc, objs);
    const also = this.liftObjs(d, pc, objs);
    let u = [Infinity, Infinity, -Infinity, -Infinity];
    for (const ob of objs) { const b = this.objBounds(ob); if (b) u = [Math.min(u[0], b[0]), Math.min(u[1], b[1]), Math.max(u[2], b[2]), Math.max(u[3], b[3])]; }
    const r = this.toDisp(pc, u[0], u[1], u[2], u[3]);
    const first = objs[0], m = this.objMatrix(first), vs = this.fontSize(first) * Math.hypot(m[2], m[3]);
    const oy = ap(pc.m, m[4], m[5])[1]; // 첫 낱말의 기준선 (화면 좌표)
    const removed = objs.map(h => ({ h, idx: this.objIndex(pc, h) }));
    for (const ob of objs) this.P.FPDFPage_RemoveObject(pc.page, ob);
    const added: { h: number; idx: number }[] = [];
    // 그림 글자 덮기 (조금 넉넉하게)
    // 덮을 곳: OCR 낱말 상자와 실제로 글자가 찍힌 범위를 합친 것보다 조금 넉넉하게
    const cv = o.ink ? { x: Math.min(r.x, o.ink.x), y: Math.min(r.y, o.ink.y), w: 0, h: 0 } : { ...r };
    if (o.ink) { cv.w = Math.max(r.x + r.w, o.ink.x + o.ink.w) - cv.x; cv.h = Math.max(r.y + r.h, o.ink.y + o.ink.h) - cv.y; }
    const pad = Math.max(0.6, cv.h * 0.1);
    const patch = this.addSegPath(pc, this.shapeSegs('rect', cv.x - pad, cv.y - pad, cv.w + pad * 2, cv.h + pad * 2), { fill: o.bg });
    this.setObjMeta(d, patch, { t: 'ocrfix' });
    added.push({ h: patch, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 });
    const text = newText.replace(/\r/g, '').split('\n')[0].trim();
    if (text) {
      const font = await this.loadSubsetFont(d, text, o.font);
      // 원래 글자가 그림에 찍힌 범위(ink)에 맞춰: 높이가 같도록 크기를, 같은 자리에서 시작하도록 위치를
      const ink = o.ink && o.ink.h > 1 ? o.ink : null;
      let size = Math.max(3, vs * 0.95);
      const make = (sz: number, sx: number, x: number, base: number) => {
        const t2 = this.P.FPDFPageObj_CreateTextObj(d.doc, font, sz);
        const w2 = this.wstr(text); this.P.FPDFText_SetText(t2, w2); this.free(w2);
        this.setMatrix(t2, this.uprightMatrix(pc, x, base, sx));
        const bb = this.objBounds(t2); return { t: t2, r: bb ? this.toDisp(pc, bb[0], bb[1], bb[2], bb[3]) : null };
      };
      let t = 0;
      if (ink) {
        // 1) 크기: 시험 삼아 만들어 높이를 재고 비율로 맞춘다
        const probe = make(size, 1, ink.x, oy);
        if (probe.r && probe.r.h > 0.5) size = Math.max(3, size * ink.h / probe.r.h);
        this.P.FPDFPageObj_Destroy(probe.t);
        // 2) 글자 수가 비슷하면 폭도 원래대로 (자간·장평 느낌을 지킨다)
        const sameLen = o.oldText ? Math.abs([...text].length - [...o.oldText.replace(/\s/g, '')].length) <= Math.max(1, [...text].length * 0.15) : false;
        const p2 = make(size, 1, ink.x, oy);
        let sx = 1;
        if (p2.r && p2.r.w > 0.5) { const want = ink.w / p2.r.w; sx = sameLen ? Math.max(0.6, Math.min(1.6, want)) : (want < 0.9 ? Math.max(0.6, want * 1.05) : 1); }
        // 3) 위치: 글자 범위의 왼쪽·아래에 맞춘다
        const dy = p2.r ? ink.y + ink.h - (p2.r.y + p2.r.h) : 0, dx = p2.r ? ink.x - p2.r.x : 0;
        this.P.FPDFPageObj_Destroy(p2.t);
        t = make(size, sx, ink.x + dx * sx, oy + dy).t;
      } else {
        t = make(size, 1, r.x, oy).t;
        const b = this.objBounds(t);
        if (b) { const rr = this.toDisp(pc, b[0], b[1], b[2], b[3]); if (rr.w > r.w * 1.12 && rr.w > 1) this.setMatrix(t, this.uprightMatrix(pc, r.x, oy, Math.max(0.6, r.w * 1.05 / rr.w))); }
      }
      const [R, G, B] = fromHex(o.color);
      this.P.FPDFPageObj_SetFillColor(t, R, G, B, 255);
      if (o.bold) this.fakeBold(t, [R, G, B, 255], size);
      this.P.FPDFPage_InsertObject(pc.page, t);
      added.push({ h: t, idx: this.P.FPDFPage_CountObjects(pc.page) - 1 });
    }
    this.touch(pc);
    return { key, gen: this.gen(d, key), removed, added, substituted: true, also };
  }
  hasText(docId: number, index: number) { const pc = this.page(this.D(docId), index); return this.P.FPDFText_CountChars(this.textPage(pc)) > 0; }

  /* ───────────── 페이지 다루기 ───────────── */
  rotatePage(docId: number, key: number, delta: number) {
    const d = this.D(docId); const pc = this.pageByKey(d, key);
    const r = ((this.P.FPDFPage_GetRotation(pc.page) + delta) % 4 + 4) % 4;
    this.P.FPDFPage_SetRotation(pc.page, r);
    this.touch(pc);
  }
  insertBlank(docId: number, at: number, w: number, h: number, reuseKey?: number) {
    const d = this.D(docId);
    const page = this.P.FPDFPage_New(d.doc, at, w, h);
    const key = reuseKey ?? d.nextKey++;
    if (reuseKey) d.gen.set(key, this.gen(d, key) + 1);
    d.keys.splice(at, 0, key);
    const pc: PageCtx = { key, page, text: 0, dirty: true, used: performance.now(), ...this.geometry(page) };
    d.pages.set(key, pc);
    this.P.FPDFPage_GenerateContent(page);
    return key;
  }
  /** 페이지 삭제. 되살리기용으로 임시 문서에 복사본을 남긴다 */
  deletePage(docId: number, key: number) {
    const d = this.D(docId);
    const index = d.keys.indexOf(key);
    const pc = d.pages.get(key);
    if (pc) { this.P.FPDFPage_GenerateContent(pc.page); }
    const tmp = this.P.FPDF_CreateNewDocument();
    const ip = this.malloc(4); this.M.HEAP32[ip >> 2] = index;
    this.P.FPDF_ImportPagesByIndex(tmp, d.doc, ip, 1, 0); this.free(ip);
    if (pc) { this.closePage(pc); d.pages.delete(key); }
    this.P.FPDFPage_Delete(d.doc, index);
    d.keys.splice(index, 1);
    return tmp;
  }
  restorePage(docId: number, key: number, at: number, tmp: number) {
    const d = this.D(docId);
    const ip = this.malloc(4); this.M.HEAP32[ip >> 2] = 0;
    const okImp = this.P.FPDF_ImportPagesByIndex(d.doc, tmp, ip, 1, at); this.free(ip);
    if (!okImp) throw new Error('페이지를 복원할 수 없습니다');
    this.P.FPDF_CloseDocument(tmp); // 다시 지우면 새 임시 문서를 만든다
    d.keys.splice(at, 0, key);
    d.gen.set(key, this.gen(d, key) + 1);
    this.pageByKey(d, key).dirty = true;
  }
  movePage(docId: number, key: number, to: number) {
    const d = this.D(docId);
    const from = d.keys.indexOf(key);
    if (from === to) return;
    for (const pc of d.pages.values()) this.P.FPDFPage_GenerateContent(pc.page);
    const ip = this.malloc(4); this.M.HEAP32[ip >> 2] = from;
    this.P.FPDF_MovePages(d.doc, ip, 1, to); this.free(ip);
    d.keys.splice(from, 1); d.keys.splice(to, 0, key);
  }
  /** 다른 PDF의 페이지를 끼워 넣는다 */
  importPdf(docId: number, bytes: Uint8Array, password: string, at: number): { keys?: number[]; error?: string } {
    const d = this.D(docId);
    const buf = this.put(bytes);
    const src = this.P.FPDF_LoadMemDocument64(buf, bytes.length, password);
    if (!src) { const e = this.P.FPDF_GetLastError(); this.free(buf); return { error: e === 4 ? 'password' : 'format' }; }
    const n = this.P.FPDF_GetPageCount(src);
    const before = this.P.FPDF_GetPageCount(d.doc);
    const okImp = this.P.FPDF_ImportPagesByIndex(d.doc, src, 0, 0, at);
    this.P.FPDF_CloseDocument(src); this.free(buf);
    if (!okImp || this.P.FPDF_GetPageCount(d.doc) !== before + n) return { error: 'format' };
    const keys = Array.from({ length: n }, () => d.nextKey++);
    d.keys.splice(at, 0, ...keys);
    return { keys };
  }
  removePages(docId: number, keys: number[]) {
    const d = this.D(docId);
    for (const key of keys) {
      const i = d.keys.indexOf(key); if (i < 0) continue;
      const pc = d.pages.get(key); if (pc) { this.closePage(pc); d.pages.delete(key); }
      this.P.FPDFPage_Delete(d.doc, i); d.keys.splice(i, 1);
    }
  }
  /** 선택한 페이지만 새 PDF로 */
  extract(docId: number, indices: number[]) {
    const d = this.D(docId);
    for (const pc of d.pages.values()) this.P.FPDFPage_GenerateContent(pc.page);
    const out = this.P.FPDF_CreateNewDocument();
    const ip = this.malloc(indices.length * 4); this.M.HEAP32.set(indices, ip >> 2);
    this.P.FPDF_ImportPagesByIndex(out, d.doc, ip, indices.length, 0); this.free(ip);
    if (d.password) this.P.EPDF_SetEncryption(out, d.password, d.password, -1); // 암호로 보호된 문서에서 뽑은 페이지도 같은 암호로 보호한다
    const bytes = this.saveDoc(out);
    this.P.FPDF_CloseDocument(out);
    return bytes;
  }

  /* ───────────── 이미지 → 페이지 ───────────── */
  /** 이미지 한 장을 새 페이지로. mode 'a4': A4 안에 여백 두고 맞춤 / 'image': 이미지 크기 그대로(150dpi 기준) */
  addImagePage(docId: number, at: number, spec: { bytes: Uint8Array; kind: 'jpg' | 'png'; w: number; h: number }, mode: 'a4' | 'image' | 'fit' = 'a4') {
    const d = this.D(docId);
    let pw: number, ph: number, iw: number, ih: number;
    if (mode === 'image') { pw = iw = Math.max(72, spec.w * 72 / 150); ph = ih = Math.max(72, spec.h * 72 / 150); }
    else if (mode === 'fit') { const k = 841.89 / Math.max(spec.w, spec.h); pw = iw = spec.w * k; ph = ih = spec.h * k; } // 그림이 곧 페이지 (긴 변 A4, 여백 없음)
    else {
      [pw, ph] = spec.w > spec.h ? [841.89, 595.28] : [595.28, 841.89];
      const k = Math.min((pw - 48) / spec.w, (ph - 48) / spec.h);
      iw = spec.w * k; ih = spec.h * k;
    }
    at = Math.max(0, Math.min(at, d.keys.length));
    const page = this.P.FPDFPage_New(d.doc, at, pw, ph);
    const o = this.P.FPDFPageObj_NewImageObj(d.doc);
    const p = this.put(spec.bytes);
    const ok = spec.kind === 'jpg' ? this.P.EPDFImageObj_SetJpeg(page, 0, o, p, spec.bytes.length) : this.P.EPDFImageObj_SetPng(page, 0, o, p, spec.bytes.length);
    this.free(p);
    if (!ok) { this.P.FPDFPageObj_Destroy(o); this.P.FPDF_ClosePage(page); this.P.FPDFPage_Delete(d.doc, at); throw new Error('이미지를 읽을 수 없습니다'); }
    this.setMatrix(o, [iw, 0, 0, ih, (pw - iw) / 2, (ph - ih) / 2]);
    this.P.FPDFPage_InsertObject(page, o);
    this.P.FPDFPage_GenerateContent(page);
    const key = d.nextKey++;
    d.keys.splice(at, 0, key);
    const pc: PageCtx = { key, page, text: 0, dirty: true, used: performance.now(), ...this.geometry(page) };
    if (d.form) { this.P.FORM_OnAfterLoadPage(page, d.form.handle); pc.form = d.form.handle; }
    d.pages.set(key, pc);
    return key;
  }

  /* ───────────── 용량 줄이기 ───────────── */
  /**
   * 사본을 만들어 그 안의 큰 그림을 낮은 해상도 JPEG로 바꾼 뒤 그 바이트를 돌려준다. 원본 문서는 건드리지 않는다.
   * encode: RGBA → JPEG (워커의 OffscreenCanvas 등)
   */
  async compressCopy(docId: number, opts: { dpi: number; quality: number }, encode: (rgba: Uint8ClampedArray, w: number, h: number, ow: number, oh: number, q: number) => Promise<Uint8Array>, progress?: (done: number, total: number) => void) {
    const src = this.D(docId);
    const bytes = this.save(docId);
    const r = this.open(bytes, src.password); if (!r.docId) throw new Error('사본을 생성할 수 없습니다');
    const id = r.docId, d = this.D(id);
    try {
      const sp = this.malloc(8);
      const sigOf = (o: number) => {
        const raw = this.P.FPDFImageObj_GetImageDataRaw(o, 0, 0);
        this.P.FPDFImageObj_GetImagePixelSize(o, sp, sp + 4);
        const [pw, ph] = this.u32(sp, 2);
        return { raw, pw, ph, sig: `${raw}:${pw}x${ph}` };
      };
      // 한 쪽씩 열고 바로 닫아 메모리를 아낀다. 큰 그림이 많은 문서(스캔본)에서 전부 올려 두면
      // WASM 메모리가 바닥나 PDFium이 멈추므로(“table index is out of bounds”), 쪽마다 처리하고 닫는다.
      const releasePage = (key: number) => { const pc = d.pages.get(key); if (pc) { this.closePage(pc); d.pages.delete(key); } };
      // 1차: 여러 쪽이 함께 쓰는 그림(로고 등)은 건드리지 않으려고 서명만 센다
      const count = new Map<string, number>(); let totalImgs = 0;
      for (const key of d.keys) {
        const pc = this.pageByKey(d, key);
        this.walk(pc, (o, t, fm) => { if (t !== OBJ_IMAGE || fm) return; totalImgs++; const { sig } = sigOf(o); count.set(sig, (count.get(sig) || 0) + 1); });
        releasePage(key);
      }
      // 2차: 쪽마다 큰 그림을 낮은 해상도 JPEG로 다시 저장
      let changed = 0, done = 0;
      for (const key of d.keys) {
        const pc = this.pageByKey(d, key);
        const imgs: number[] = [];
        this.walk(pc, (o, t, fm) => { if (t === OBJ_IMAGE && !fm) imgs.push(o); });
        let pageChanged = false;
        for (const o of imgs) {
          progress?.(++done, totalImgs);
          const { raw, pw, ph, sig } = sigOf(o);
          if (count.get(sig)! > 1 || raw < 24 * 1024) continue; // 여러 번 쓰인 그림과 작은 그림은 그대로
          const b = this.objBounds(o); if (!b) continue;
          const wpt = b[2] - b[0], hpt = b[3] - b[1];
          if (!pw || !ph || wpt <= 0 || hpt <= 0) continue;
          const filters = Array.from({ length: this.P.FPDFImageObj_GetImageFilterCount(o) }, (_, i) => { const n = this.P.FPDFImageObj_GetImageFilter(o, i, 0, 0); const bf = this.malloc(n); this.P.FPDFImageObj_GetImageFilter(o, i, bf, n); const s = this.M.UTF8ToString(bf); this.free(bf); return s; });
          if (filters.some(f => /JBIG2|CCITT/.test(f))) continue; // 흑백 스캔 압축은 이미 작다
          if (this.P.FPDFPageObj_HasTransparency(o)) continue;
          const dpi = Math.max(pw / (wpt / 72), ph / (hpt / 72));
          const k = Math.min(1, opts.dpi / dpi);
          if (k > 0.92 && filters.includes('DCTDecode') && opts.quality >= 0.8) continue;
          const bm = this.P.FPDFImageObj_GetBitmap(o); if (!bm) continue;
          const fmt = this.P.FPDFBitmap_GetFormat(bm), w = this.P.FPDFBitmap_GetWidth(bm), h = this.P.FPDFBitmap_GetHeight(bm), stride = this.P.FPDFBitmap_GetStride(bm), ptr = this.P.FPDFBitmap_GetBuffer(bm);
          if (fmt === 1 && filters.length === 0 && w * h < 1) { this.P.FPDFBitmap_Destroy(bm); continue; }
          const rgba = new Uint8ClampedArray(w * h * 4), H8 = this.M.HEAPU8;
          for (let y = 0; y < h; y++) {
            const row = ptr + y * stride;
            for (let x = 0; x < w; x++) {
              const oi = (y * w + x) * 4;
              if (fmt === 1) { const g = H8[row + x]; rgba[oi] = rgba[oi + 1] = rgba[oi + 2] = g; }
              else { const bpp = fmt === 2 ? 3 : 4, s = row + x * bpp; rgba[oi] = H8[s + 2]; rgba[oi + 1] = H8[s + 1]; rgba[oi + 2] = H8[s]; }
              rgba[oi + 3] = 255;
            }
          }
          this.P.FPDFBitmap_Destroy(bm);
          const ow = Math.max(1, Math.round(w * k)), oh = Math.max(1, Math.round(h * k));
          const jpg = await encode(rgba, w, h, ow, oh, opts.quality);
          if (jpg.length > raw * 0.9) continue;
          const p = this.put(jpg);
          if (this.P.EPDFImageObj_SetJpeg(pc.page, 0, o, p, jpg.length)) { changed++; pageChanged = true; }
          this.free(p);
          await yieldNow();
        }
        if (pageChanged) this.P.FPDFPage_GenerateContent(pc.page);
        releasePage(key);
      }
      this.free(sp);
      const out = this.saveDoc(d.doc);
      return { bytes: out, before: bytes.length, after: out.length, images: changed, total: totalImgs };
    } finally { this.close(id); }
  }

  /* ───────────── 보안 / 저장 ───────────── */
  setPassword(docId: number, user: string, owner: string) {
    const d = this.D(docId);
    const ok = this.P.EPDF_SetEncryption(d.doc, user, owner || user, -1);
    if (ok) d.password = user; // 사본을 다시 열 때(용량 줄이기 등) 새 암호로 연다
    return ok;
  }
  /** 문서를 연 암호 (뽑아낸 페이지를 같은 암호로 새 탭에 열 때) */
  docPassword(docId: number) { return this.D(docId).password; }
  removePassword(docId: number) { const d = this.D(docId); const ok = this.P.EPDF_RemoveEncryption(d.doc); if (ok) d.password = ''; return ok; }
  save(docId: number): Uint8Array {
    const d = this.D(docId);
    for (const [key, ids] of d.removedAnnots) {
      if (!ids.size || !d.keys.includes(key)) continue;
      const pc = this.pageByKey(d, key);
      for (const id of ids) this.P.EPDFPage_RemoveAnnotByObjectNumber(pc.page, id);
      ids.clear(); pc.dirty = true;
    }
    for (const pc of d.pages.values()) if (pc.dirty) this.P.FPDFPage_GenerateContent(pc.page);
    return this.saveDoc(d.doc);
  }
  private saveDoc(doc: number) {
    const w = this.P.PDFiumExt_OpenFileWriter();
    this.P.PDFiumExt_SaveAsCopy(doc, w);
    const n = this.P.PDFiumExt_GetFileWriterSize(w);
    const p = this.malloc(n);
    this.P.PDFiumExt_GetFileWriterData(w, p, n);
    const out = this.M.HEAPU8.slice(p, p + n);
    this.free(p); this.P.PDFiumExt_CloseFileWriter(w);
    return out as Uint8Array;
  }
}

export interface AnnotSpec {
  subtype: number;
  color?: string; fill?: string; width?: number; opacity?: number; contents?: string; author?: string;
  quads?: Rect[]; ink?: [number, number][][]; rect?: Rect; point?: { x: number; y: number };
}
export interface TableSpec {
  x: number; y: number; cols: number[]; rows: number[]; cells: string[][];
  fontSize: number; color: string; border: string; borderWidth: number; padding: number;
  headerFill?: string; headerBold?: boolean; align?: ('left' | 'center' | 'right')[]; font?: string;
}
export interface FieldInfo {
  id: number; page: number; type: 'text' | 'checkbox' | 'radio' | 'combo' | 'list'; name: string; value: string; rect: Rect;
  readOnly: boolean; required: boolean; multiline: boolean; password: boolean; multiSelect: boolean; editable: boolean;
  checked: boolean; exportValue: string; options: { label: string; selected: boolean }[]; fontSize: number;
}
export interface TextBoxSpec {
  x: number; y: number; w: number; minH?: number; text: string; font?: string; size: number; color: string; bold?: boolean;
  align?: 'left' | 'center' | 'right'; valign?: 'top' | 'middle'; border?: string; bw?: number; fill?: string; pad: number; lh?: number; g?: string;
}
export interface ObjChange { key: number; gen: number; removed: { h: number; idx: number }[]; added: { h: number; idx: number }[]; substituted: boolean; also?: number[]; /** 다시 그릴 화면 영역 (워커가 채움, 모르면 null) */ bounds?: Rect | null }
