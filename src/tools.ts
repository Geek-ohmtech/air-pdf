/** 문서 도구: 이미지 → PDF, PDF → 이미지, 용량 줄이기 (보기·편집 모드 모두에서 메뉴로 쓴다) */
import type { App } from './app.ts';
import type { OpenedFile } from './platform/types.ts';
import { busy, dialog, h, icon, promptBox, toast } from './ui/dom.ts';
import { makeZip } from './ui/zip.ts';

export interface ImageSpec { bytes: Uint8Array; kind: 'jpg' | 'png'; w: number; h: number; name: string }

/** JPEG의 EXIF 방향값 (1 = 그대로) */
function exifOrientation(b: Uint8Array): number {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 0;
  let p = 2;
  while (p + 4 < b.length) {
    if (b[p] !== 0xff) return 0;
    const mk = b[p + 1], len = (b[p + 2] << 8) | b[p + 3];
    if (mk === 0xe1 && b[p + 4] === 0x45 && b[p + 5] === 0x78 && b[p + 6] === 0x69 && b[p + 7] === 0x66) {
      const t = p + 10, le = b[t] === 0x49;
      const u16 = (o: number) => le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
      const u32 = (o: number) => le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
      const ifd = t + u32(t + 4), n = u16(ifd);
      for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; if (u16(e) === 0x0112) return u16(e + 8); }
      return 1;
    }
    if (mk === 0xda) return 1;
    p += 2 + len;
  }
  return 1;
}
/** 이미지 파일 → PDF에 넣을 자료. 원본 JPEG/PNG는 다시 압축하지 않고 그대로 넣는다 */
export async function loadImage(file: Blob, name = '이미지'): Promise<ImageSpec> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const jpg = bytes[0] === 0xff && bytes[1] === 0xd8, png = bytes[0] === 0x89 && bytes[1] === 0x50;
  const bmp = await createImageBitmap(new Blob([bytes as BlobPart]));
  const w = bmp.width, hgt = bmp.height;
  if ((jpg && exifOrientation(bytes) <= 1) || png) { bmp.close(); return { bytes, kind: jpg ? 'jpg' : 'png', w, h: hgt, name }; }
  const c = document.createElement('canvas'); c.width = w; c.height = hgt;
  c.getContext('2d')!.drawImage(bmp, 0, 0); bmp.close();
  const type = jpg ? 'image/jpeg' : 'image/png';
  const out: Blob = await new Promise(r => c.toBlob(b => r(b!), type, 0.92));
  return { bytes: new Uint8Array(await out.arrayBuffer()), kind: jpg ? 'jpg' : 'png', w, h: hgt, name };
}

type ImgPdfOpts = { mode: 'fit' | 'a4' | 'image'; correct: boolean; ocr: boolean };
/**
 * 이미지 → PDF 설정. 사진으로 찍은 문서라면 보정·글자 인식(OCR)을 함께 하자고 제안한다.
 * "다시 묻지 않기"를 선택하면 그 선택을 기억하고, 설정에서 다시 켤 수 있다.
 */
async function askImagePdf(app: App, count: number, o: { ocr?: boolean; title?: string; ok?: string } = {}): Promise<ImgPdfOpts | null> {
  const P = app.prefs, def = P.scanDefault || { correct: true, ocr: true }, ask = P.scanSuggest !== false;
  const sel = h('select', { class: 'field' }, h('option', { value: 'fit' }, '이미지가 곧 페이지 (A4 크기, 여백 없음)'), h('option', { value: 'a4' }, 'A4 종이에 얹기 (여백 있음)'), h('option', { value: 'image' }, '이미지 픽셀 크기 그대로'));
  const cb = (on: boolean) => h('input', { type: 'checkbox', checked: on ? '' : undefined }) as HTMLInputElement;
  const corr = cb(def.correct), ocr = cb(o.ocr !== false && def.ocr), never = cb(false);
  const box = ask ? h('div', { class: 'suggest' },
    h('div', { class: 'suggest-h' }, '휴대폰으로 찍은 문서인가요?'),
    h('label', { class: 'chk' }, corr, h('span', {}, '문서 보정', h('small', {}, '종이 모서리에 맞춰 반듯하게 펴고, 기울기·그늘·대비를 바로잡습니다'))),
    o.ocr !== false ? h('label', { class: 'chk' }, ocr, h('span', {}, '글자 인식 (OCR)', h('small', {}, '찾기·복사·선택이 되도록 보이지 않는 글자를 얹습니다 (이 컴퓨터 안에서 처리)'))) : null,
    h('label', { class: 'chk never' }, never, h('span', {}, '다시 묻지 않기', h('small', {}, '지금 선택을 기억합니다. 설정에서 다시 켤 수 있습니다'))))
    : h('p', { class: 'hint' }, `문서 보정 ${def.correct ? '켬' : '끔'}${o.ocr !== false ? ` · 글자 인식 ${def.ocr ? '켬' : '끔'}` : ''} — 메뉴 ⋯ → 설정에서 바꿀 수 있습니다.`);
  const r = await dialog({ title: o.title || `이미지 ${count}장으로 PDF 만들기`, body: h('div', { class: 'form' }, h('label', { class: 'lbl' }, '페이지 크기'), sel, box, h('p', { class: 'hint' }, '이미지마다 한 페이지가 됩니다. 보정하지 않은 사진(JPEG)은 다시 압축하지 않아 화질이 그대로입니다.')),
    buttons: [{ label: '취소', value: false }, { label: o.ok || '만들기', value: true, primary: true }],
    collect: () => ({ mode: sel.value, correct: ask ? corr.checked : def.correct, ocr: o.ocr === false ? false : ask ? ocr.checked : def.ocr }) });
  if (!r?.value) return null;
  const v = r.data as ImgPdfOpts;
  if (ask && never.checked) { P.scanSuggest = false; P.scanDefault = { correct: v.correct, ocr: o.ocr === false ? def.ocr : v.ocr }; app.savePrefs(); }
  return v;
}
/** 보정을 선택하면 보정 화면을 거쳐 파일을 바꾼다 (취소하면 null) */
async function maybeCorrect(files: File[], correct: boolean): Promise<File[] | null> {
  if (!correct) return files;
  const { scanDialog, fileToCanvas } = await import('./scan/ui.ts');
  const b = busy('사진을 불러오는 중…');
  const srcs: { name: string; canvas: HTMLCanvasElement }[] = [];
  try { for (const f of files) { try { srcs.push({ name: f.name, canvas: await fileToCanvas(f) }); } catch { toast(`“${f.name}”은 읽을 수 없는 이미지라 건너뜁니다.`); } } }
  finally { b.done(); }
  if (!srcs.length) return null;
  const out = await scanDialog(srcs);
  if (!out) return null;
  const { toBlob } = await import('./scan/scan.ts');
  const b2 = busy('보정한 그림을 저장하는 중…');
  try {
    return await Promise.all(out.map(async (c, i) => { const bl = await toBlob(c, 'color'); return new File([bl], srcs[i].name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }); }));
  } finally { b2.done(); }
}

/** 이미지 여러 장 → 새 PDF(새 탭). 사진이면 보정·OCR까지 */
export async function imagesToPdf(app: App, files?: File[]) {
  if (!files) files = await app.platform.pickImages();
  if (!files.length) return;
  const opt = await askImagePdf(app, files.length); if (!opt) return;
  const fixed = await maybeCorrect(files, opt.correct); if (!fixed) return;
  const b = busy('PDF를 만드는 중…');
  try {
    const docId = await app.engine.call<number>('createDoc');
    let n = 0;
    for (const f of fixed) {
      b.set(`이미지 넣는 중… ${++n}/${fixed.length}`);
      try { const s = await loadImage(f, f.name); await app.engine.call('addImagePage', [docId, n - 1, s, opt.mode]); }
      catch { toast(`“${f.name}”은 읽을 수 없는 이미지라 건너뛰었습니다.`); n--; }
    }
    if (!n) { b.done(); app.engine.call('close', [docId]); return; }
    let ocrMsg = '';
    if (opt.ocr) {
      const { ocrPages } = await import('./editor/ocr.ts');
      const keys = await app.engine.call<number[]>('keys', [docId]);
      const r = await ocrPages(app.engine, docId, keys.map((key, index) => ({ index, key })), { progress: m => b.set(m) });
      ocrMsg = r.words ? ` 글자 ${r.words}낱말을 인식해 찾기(Ctrl+F)가 됩니다.` : ' 인식한 글자가 없습니다.';
    }
    b.done();
    const base = files.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') : `이미지 ${n}장`;
    await app.addTab(docId, base + '.pdf', true);
    toast(`${n}페이지 PDF를 만들었습니다.${ocrMsg} Ctrl+S로 저장하세요.`, 5000);
  } catch (e: any) { b.done(); toast('PDF를 만들지 못했습니다: ' + e.message); }
}

/** 이미지를 페이지로 넣기 전에: 페이지 크기·보정을 묻고 (보정하면) 보정한 파일을 돌려준다 */
export async function prepareImagePages(app: App, files: File[], at: number) {
  const opt = await askImagePdf(app, files.length, { ocr: false, title: `이미지 ${files.length}장을 ${at + 1}페이지 자리에 삽입`, ok: '삽입' }); if (!opt) return null;
  const fixed = await maybeCorrect(files, opt.correct); if (!fixed) return null;
  return { mode: opt.mode, files: fixed };
}
/** 편집 모드: 이미지를 페이지로 끼워 넣는다 (되돌리기 지원은 편집기에서) */
export async function insertImagePages(app: App, at: number, files: File[]) {
  const opt = await askImagePdf(app, files.length, { ocr: false, title: `이미지 ${files.length}장을 페이지로 삽입`, ok: '삽입' }); if (!opt) return [];
  const fixed = await maybeCorrect(files, opt.correct); if (!fixed) return [];
  const keys: number[] = [];
  const b = busy('페이지를 넣는 중…');
  try {
    for (const f of fixed) { const s = await loadImage(f, f.name); keys.push(await app.engine.call<number>('addImagePage', [app.doc!.id, at + keys.length, s, opt.mode])); }
  } catch (e: any) { toast('이미지를 넣지 못했습니다: ' + e.message); }
  finally { b.done(); }
  return keys;
}

/** "1-3, 5, 8-" → 묶음 목록 (0부터). 끝을 비우면 마지막 페이지까지 */
export function parseRanges(text: string, n: number): number[][] | null {
  const out: number[][] = [];
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d*)(?:(-|~)(\d*))?$/.exec(part); if (!m || (!m[1] && !m[3])) return null;
    const a = m[1] ? +m[1] : 1, z = m[2] ? (m[3] ? +m[3] : n) : a;
    const g: number[] = [];
    for (let i = Math.min(a, z); i <= Math.max(a, z); i++) if (i >= 1 && i <= n) g.push(i - 1);
    if (g.length) out.push(g);
  }
  return out.length ? out : null;
}
const stem = (name: string) => name.replace(/\.[^.]+$/, '');
const pad = (i: number, n: number) => String(i).padStart(String(n).length, '0');

/* ───────────── 파일 이름 규칙 (페이지 추출·PDF 나누기) ───────────── */
export type NameRule = { pattern: string; pad: boolean; start: number };
export const DEFAULT_RULE: NameRule = { pattern: '{이름}_{쪽}페이지', pad: true, start: 1 };
const TOKENS: [string, string][] = [['{이름}', '원래 파일 이름'], ['{쪽}', '페이지 번호 (여러 장이면 3-5)'], ['{번호}', '몇 번째 파일인지 (시작 번호부터)'], ['{전체}', '전체 페이지 수'], ['{날짜}', '오늘 날짜']];
/** 파일 이름에 쓸 수 없는 글자를 _로 */
const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim() || '페이지';
const today = () => { const d = new Date(), z = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };
/** 규칙대로 이름 하나 (확장자 없이). pages는 0부터 */
export function applyRule(rule: NameRule, c: { name: string; pages: number[]; index: number; count: number; total: number }): string {
  const fit = (v: number, max: number) => rule.pad ? String(v).padStart(String(max).length, '0') : String(v);
  const pg = c.pages.map(i => fit(i + 1, c.total));
  const run = c.pages.every((v, i) => !i || v === c.pages[i - 1] + 1);
  const page = pg.length === 1 ? pg[0] : run ? `${pg[0]}-${pg[pg.length - 1]}` : pg.length <= 5 ? pg.join(',') : `${pg[0]}외${pg.length - 1}장`;
  const start = Number.isFinite(rule.start) ? rule.start : 1;
  const vals: Record<string, string> = { '{이름}': stem(c.name), '{쪽}': page, '{번호}': fit(start + c.index, start + c.count - 1), '{전체}': String(c.total), '{날짜}': today() };
  return safeName((rule.pattern.trim() || DEFAULT_RULE.pattern).replace(/\{(이름|쪽|번호|전체|날짜)\}/g, m => vals[m]));
}
/** 같은 이름이 겹치면 뒤에 (2), (3) */
export function dedupe(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map(n => { const k = n.toLowerCase(), c = (seen.get(k) || 0) + 1; seen.set(k, c); return c === 1 ? n : `${n} (${c})`; });
}
/** 이름 규칙 입력칸 + 미리 보기. preview(rule)는 예시 이름들(확장자 포함)과 전체 개수를 돌려준다 */
function nameRuleBox(app: App, preview: (rule: NameRule) => { names: string[]; count: number }) {
  const saved: NameRule = { ...DEFAULT_RULE, ...(app.prefs.nameRule || {}) };
  const pat = h('input', { class: 'field', value: saved.pattern, spellcheck: 'false', 'aria-label': '파일 이름 규칙' }) as HTMLInputElement;
  const padCb = h('input', { type: 'checkbox', checked: saved.pad ? '' : undefined }) as HTMLInputElement;
  const start = h('input', { class: 'field sm', type: 'number', value: String(saved.start), style: { width: '72px' }, 'aria-label': '시작 번호' }) as HTMLInputElement;
  const out = h('div', { class: 'name-preview', 'aria-live': 'polite' });
  const get = (): NameRule => ({ pattern: pat.value.trim() || DEFAULT_RULE.pattern, pad: padCb.checked, start: Number.isFinite(parseInt(start.value)) ? parseInt(start.value) : 1 });
  const refresh = () => {
    const { names, count } = preview(get());
    out.innerHTML = '';
    out.append(h('span', { class: 'lbl' }, count > 1 ? `미리 보기 · 파일 ${count}개` : '미리 보기'), ...names.slice(0, 3).map(n => h('code', {}, n)));
    if (count > 3 || (!count && names.length > 3)) out.append(h('span', { class: 'lbl' }, '…'));
    if (!names.length) out.append(h('span', { class: 'lbl' }, '— 범위를 확인하세요'));
    const r = get(); const same = count > 1 && !/\{(쪽|번호)\}/.test(r.pattern);
    if (same) out.append(h('span', { class: 'warn' }, '{쪽}이나 {번호}가 없으면 이름이 겹쳐 뒤에 (2), (3)이 붙습니다'));
  };
  const chips = h('div', { class: 'chips' }, ...TOKENS.map(([t, tip]) => h('button', { class: 'chip', type: 'button', title: tip, onclick: () => {
    const a = pat.selectionStart ?? pat.value.length, b = pat.selectionEnd ?? a;
    pat.value = pat.value.slice(0, a) + t + pat.value.slice(b); pat.focus(); pat.setSelectionRange(a + t.length, a + t.length); refresh();
  } }, t)), h('button', { class: 'chip ghost', type: 'button', title: '처음 규칙으로', onclick: () => { pat.value = DEFAULT_RULE.pattern; padCb.checked = DEFAULT_RULE.pad; start.value = '1'; refresh(); } }, '기본값'));
  for (const el of [pat, start]) el.addEventListener('input', refresh);
  padCb.addEventListener('change', refresh);
  const node = h('div', { class: 'name-rule' },
    h('label', { class: 'lbl' }, '파일 이름 규칙'), pat, chips,
    h('div', { class: 'name-opts' }, h('label', { class: 'chk' }, padCb, h('span', {}, '자릿수 맞추기 (01, 02 …)')), h('label', { class: 'chk' }, h('span', {}, '{번호} 시작'), start)),
    out);
  return { node, get, refresh, remember: () => { app.prefs.nameRule = get(); app.savePrefs(); } };
}

/** 파일 여러 개 저장: 데스크톱은 폴더를 선택해 그 안에, 웹은 ZIP 하나로 */
export async function saveMany(app: App, files: { name: string; data: Uint8Array }[], zipName: string, kind: 'pdf' | 'png' | 'jpg') {
  if (!files.length) return;
  if (files.length === 1) { const t = await app.platform.saveAs(files[0].name, files[0].data, kind); if (t) toast(`“${t.name}”로 저장했습니다.`); return; }
  const P = app.platform;
  if (P.pickFolder && P.writeInFolder) {
    const dir = await P.pickFolder(); if (!dir) return;
    const b = busy('저장하는 중…'); let last = '';
    try { for (const [i, f] of files.entries()) { b.set(`저장하는 중… ${i + 1}/${files.length}`); last = await P.writeInFolder(dir, f.name, f.data); } }
    catch (e: any) { toast('저장하지 못했습니다: ' + e.message); return; }
    finally { b.done(); }
    toast(`${files.length}개 파일을 폴더에 저장했습니다.`, 4000, P.reveal ? { label: '폴더 열기', run: () => P.reveal!(last) } : undefined);
    return;
  }
  const t = await P.saveAs(zipName, makeZip(files), 'zip');
  if (t) toast(`${files.length}개 파일을 “${t.name}”로 묶어 저장했습니다.`);
}

/** 엔진에 잠깐 여는 PDF (암호가 있으면 묻는다). 다 쓰면 close */
async function openTemp(app: App, f: OpenedFile): Promise<number | null> {
  let pw = '', tried = false;
  for (;;) {
    const r = await app.engine.call<{ docId?: number; error?: string }>('open', [f.bytes, pw]);
    if (r.docId) return r.docId;
    if (r.error !== 'password') { toast(`“${f.name}”은 PDF가 아니거나 손상된 파일이라 건너뜁니다.`); return null; }
    const v = await promptBox('암호가 걸린 문서', `“${f.name}”의 암호를 입력하세요.`, '', { type: 'password', ok: '확인', error: tried ? '암호가 맞지 않습니다.' : undefined });
    if (v === null) return null;
    pw = v; tried = true;
  }
}

async function renderImage(app: App, docId: number, i: number, dpi: number, fmt: string) {
  const res: any = await app.engine.call('render', [docId, i, dpi / 72, undefined, true, false]);
  const c = document.createElement('canvas'); c.width = res.width; c.height = res.height;
  const g = c.getContext('2d')!;
  if (fmt === 'jpg') { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); }
  if (res.bitmap) { g.drawImage(res.bitmap, 0, 0); res.bitmap.close(); } else g.putImageData(new ImageData(res.data, res.width, res.height), 0, 0);
  const blob: Blob = await new Promise(rr => c.toBlob(bb => rr(bb!), fmt === 'png' ? 'image/png' : 'image/jpeg', 0.9));
  return new Uint8Array(await blob.arrayBuffer());
}
const fmtDpi = () => {
  const fmt = h('select', { class: 'field' }, h('option', { value: 'png' }, 'PNG (글자가 선명)'), h('option', { value: 'jpg' }, 'JPG (용량이 작음)'));
  const dpi = h('select', { class: 'field' }, h('option', { value: '96' }, '96 dpi (화면용)'), h('option', { value: '150', selected: '' }, '150 dpi (보통)'), h('option', { value: '300' }, '300 dpi (인쇄용)'));
  return { fmt, dpi, nodes: [h('label', { class: 'lbl' }, '형식'), fmt, h('label', { class: 'lbl' }, '해상도'), dpi] };
};
const manyHint = (app: App) => app.platform.pickFolder ? '여러 파일은 선택한 폴더에 저장합니다.' : '여러 파일은 ZIP 파일 하나로 묶습니다.';

/** PDF 페이지 → PNG/JPG */
export async function exportImages(app: App) {
  const d = app.doc; if (!d) return;
  const n = d.info.pageCount, cur = app.view.current;
  const picked = app.sidebar.selected.size > 1 ? app.sidebar.selected.size : 0;
  const range = h('select', { class: 'field' }, h('option', { value: 'cur' }, `현재 페이지 (${cur + 1}페이지)`), h('option', { value: 'all' }, `모든 페이지 (${n}페이지)`), picked ? h('option', { value: 'picked' }, `선택한 페이지 (${picked}페이지)`) : null, h('option', { value: 'custom' }, '페이지 번호 지정'));
  const custom = h('input', { class: 'field', placeholder: '예: 1-3, 5, 8', hidden: true });
  range.addEventListener('change', () => { custom.hidden = range.value !== 'custom'; if (!custom.hidden) custom.focus(); });
  const fd = fmtDpi();
  const r = await dialog({ title: '이미지로 내보내기', body: h('div', { class: 'form' }, h('label', { class: 'lbl' }, '범위'), range, custom, ...fd.nodes, h('p', { class: 'hint' }, manyHint(app))), buttons: [{ label: '취소', value: false }, { label: '내보내기', value: true, primary: true }], collect: () => ({ range: range.value, custom: custom.value, fmt: fd.fmt.value, dpi: +fd.dpi.value }) });
  if (!r?.value) return;
  const o = r.data;
  let pages: number[] = [];
  if (o.range === 'cur') pages = [cur];
  else if (o.range === 'all') pages = [...Array(n).keys()];
  else if (o.range === 'picked') pages = app.view.pages.map((p, i) => app.sidebar.selected.has(p.key) ? i : -1).filter(i => i >= 0);
  else {
    const g = parseRanges(String(o.custom), n);
    if (!g) { toast('페이지 번호를 알아볼 수 없습니다. 예: 1-3, 5'); return; }
    pages = [...new Set(g.flat())];
  }
  const b = busy('그림으로 바꾸는 중…');
  const files: { name: string; data: Uint8Array }[] = [];
  const base = stem(d.name);
  try {
    for (const i of pages) {
      b.set(`그림으로 바꾸는 중… ${files.length + 1}/${pages.length}`);
      files.push({ name: `${base}_${pad(i + 1, n)}페이지.${o.fmt}`, data: await renderImage(app, d.id, i, o.dpi, o.fmt) });
    }
  } catch (e: any) { toast('내보내지 못했습니다: ' + e.message); return; }
  finally { b.done(); }
  await saveMany(app, files, `${base}_그림${files.length}장.zip`, o.fmt);
}

/** 페이지 추출: 고른 페이지를 한 장씩 따로(또는 한 파일로) 새 PDF로. 파일 이름은 규칙대로 */
export async function extractPages(app: App) {
  const d = app.doc; if (!d) return;
  const n = d.info.pageCount;
  const keys = app.sidebar.targetPages();
  const sel = app.view.pages.map((p, i) => keys.includes(p.key) ? i : -1).filter(i => i >= 0);
  const selLabel = sel.length === 1 ? `지금 페이지 (${sel[0] + 1}페이지)` : `선택한 페이지 (${sel.length}페이지)`;
  const range = h('select', { class: 'field' }, h('option', { value: 'sel' }, selLabel), h('option', { value: 'all', selected: sel.length === 1 && n > 1 ? '' : undefined }, `모든 페이지 (${n}페이지)`), h('option', { value: 'custom' }, '페이지 번호 지정'));
  const custom = h('input', { class: 'field', placeholder: '예: 1-3, 5, 8-', hidden: true }) as HTMLInputElement;
  const mode = h('select', { class: 'field' }, h('option', { value: 'each' }, '한 페이지씩 — 페이지마다 파일 하나'), h('option', { value: 'one' }, '한 파일로 묶기'));
  const pagesOf = (): number[] | null => {
    if (range.value === 'sel') return sel;
    if (range.value === 'all') return [...Array(n).keys()];
    const g = parseRanges(custom.value, n); return g ? [...new Set(g.flat())].sort((a, b) => a - b) : null;
  };
  const groupsOf = (p: number[]) => mode.value === 'one' ? [p] : p.map(i => [i]);
  const rule = nameRuleBox(app, r => {
    const p = pagesOf();
    if (!p || !p.length) return { names: [], count: 0 };
    const g = groupsOf(p);
    return { names: dedupe(g.slice(0, 4).map((pg, i) => applyRule(r, { name: d.name, pages: pg, index: i, count: g.length, total: n }))).map(x => x + '.pdf'), count: g.length };
  });
  range.addEventListener('change', () => { custom.hidden = range.value !== 'custom'; if (!custom.hidden) custom.focus(); rule.refresh(); });
  custom.addEventListener('input', rule.refresh);
  mode.addEventListener('change', rule.refresh);
  rule.refresh();
  const r = await dialog({ title: '페이지 추출', wide: true, body: h('div', { class: 'form' },
    h('p', {}, `“${d.name}” (${n}페이지)`),
    h('label', { class: 'lbl' }, '범위'), range, custom,
    h('label', { class: 'lbl' }, '만드는 방법'), mode,
    rule.node,
    h('p', { class: 'hint' }, '원본은 그대로 두고 새 PDF를 만듭니다. ' + manyHint(app))),
    buttons: [{ label: '취소', value: false }, { label: '추출', value: true, primary: true }] });
  if (!r?.value) return;
  const pages = pagesOf();
  if (!pages || !pages.length) { toast('페이지 번호를 알아볼 수 없습니다. 예: 1-3, 5, 8-'); return; }
  rule.remember();
  const groups = groupsOf(pages), R = rule.get();
  const names = dedupe(groups.map((g, i) => applyRule(R, { name: d.name, pages: g, index: i, count: groups.length, total: n })));
  const files: { name: string; data: Uint8Array }[] = [];
  const b = busy('추출하는 중…');
  try {
    for (const [i, g] of groups.entries()) {
      b.set(`추출하는 중… ${i + 1}/${groups.length}`);
      files.push({ name: names[i] + '.pdf', data: await app.engine.call<Uint8Array>('extract', [d.id, g]) });
    }
  } catch (e: any) { toast('추출하지 못했습니다: ' + e.message); return; }
  finally { b.done(); }
  await saveMany(app, files, `${stem(d.name)}_추출${files.length}개.zip`, 'pdf');
}

/** 탐색기 메뉴: PDF 여러 개의 모든 페이지를 그림으로 */
export async function pdfsToImages(app: App, src: OpenedFile[]) {
  const fd = fmtDpi();
  const r = await dialog({ title: `PDF ${src.length}개 → 이미지`, body: h('div', { class: 'form' }, h('p', {}, src.map(f => f.name).join(', ')), ...fd.nodes, h('p', { class: 'hint' }, '모든 페이지를 한 페이지에 한 장씩 그림으로 만듭니다. ' + manyHint(app))), buttons: [{ label: '취소', value: false }, { label: '만들기', value: true, primary: true }], collect: () => ({ fmt: fd.fmt.value, dpi: +fd.dpi.value }) });
  if (!r?.value) return;
  const files: { name: string; data: Uint8Array }[] = [];
  for (const f of src) {
    const id = await openTemp(app, f); if (!id) continue;
    const b = busy('그림으로 바꾸는 중…');
    try {
      const n = (await app.engine.call<any>('info', [id])).pageCount;
      for (let i = 0; i < n; i++) { b.set(`“${f.name}” ${i + 1}/${n}페이지`); files.push({ name: `${stem(f.name)}_${pad(i + 1, n)}페이지.${r.data.fmt}`, data: await renderImage(app, id, i, r.data.dpi, r.data.fmt) }); }
    } catch (e: any) { toast(`“${f.name}”을 바꾸지 못했습니다: ` + e.message); }
    finally { b.done(); app.engine.call('close', [id]); }
  }
  await saveMany(app, files, `그림${files.length}장.zip`, r.data.fmt);
}

/** PDF 나누기: 지금 문서(src 없음) 또는 탐색기에서 선택한 파일들 */
export async function splitPdf(app: App, src?: OpenedFile[]) {
  const d = app.doc;
  if (!src && !d) return;
  const picked = !src && app.sidebar.selected.size > 0 ? app.sidebar.selected.size : 0;
  const how = h('select', { class: 'field' },
    h('option', { value: 'each' }, '한 페이지씩 — 페이지마다 파일 하나'),
    h('option', { value: 'every' }, '정한 페이지 수마다'),
    h('option', { value: 'ranges' }, '페이지 번호로 나누기'),
    picked ? h('option', { value: 'picked' }, `선택한 페이지만 빼내기 (${picked}페이지)`) : null) as HTMLSelectElement;
  const every = h('input', { class: 'field', type: 'number', min: '1', value: '2', hidden: true }) as HTMLInputElement;
  const ranges = h('input', { class: 'field', placeholder: '예: 1-3, 4-10, 11-  (쉼표마다 파일 하나)', hidden: true }) as HTMLInputElement;
  const pickedKeys = [...app.sidebar.selected];
  const groupsFor = (n: number, how: string, every: number, rangeText: string): number[][] | null => {
    if (how === 'each') return [...Array(n).keys()].map(i => [i]);
    if (how === 'every') { const g: number[][] = []; for (let i = 0; i < n; i += every) g.push([...Array(Math.min(every, n - i)).keys()].map(k => i + k)); return g; }
    if (how === 'picked') return [app.view.pages.map((p, i) => pickedKeys.includes(p.key) ? i : -1).filter(i => i >= 0)];
    return parseRanges(rangeText, n);
  };
  const live = () => ({ how: how.value, every: Math.max(1, parseInt(every.value) || 1), ranges: ranges.value });
  // 미리 보기: 지금 문서면 그 문서로, 탐색기에서 고른 파일이면 첫 파일을 12페이지라고 치고
  const sample = src ? { name: src[0].name, n: 12 } : { name: d!.name, n: d!.info.pageCount };
  const rule = nameRuleBox(app, r => {
    const o = live(), g = groupsFor(sample.n, o.how, o.every, o.ranges);
    if (!g || !g.length) return { names: [], count: 0 };
    return { names: dedupe(g.slice(0, 4).map((pg, i) => applyRule(r, { name: sample.name, pages: pg, index: i, count: g.length, total: sample.n }))).map(x => x + '.pdf'), count: src ? 0 : g.length };
  });
  const sync = () => { every.hidden = how.value !== 'every'; ranges.hidden = how.value !== 'ranges'; rule.refresh(); };
  how.addEventListener('change', () => { sync(); if (!every.hidden) every.focus(); else if (!ranges.hidden) ranges.focus(); });
  for (const el of [every, ranges]) el.addEventListener('input', rule.refresh);
  rule.refresh();
  const what = src ? `${src.length === 1 ? '“' + src[0].name + '”' : `PDF ${src.length}개`}` : `“${d!.name}” (${d!.info.pageCount}페이지)`;
  const r = await dialog({ title: 'PDF 나누기', wide: true, body: h('div', { class: 'form' }, h('p', {}, what), h('label', { class: 'lbl' }, '나누는 방법'), how, every, ranges, rule.node, h('p', { class: 'hint' }, '원본은 그대로 두고 나눈 파일을 새로 만듭니다. ' + manyHint(app))), buttons: [{ label: '취소', value: false }, { label: '나누기', value: true, primary: true }], collect: live });
  if (!r?.value) return;
  const o = r.data, R = rule.get();
  rule.remember();
  const out: { name: string; data: Uint8Array }[] = [];
  const cut = async (id: number, name: string, n: number) => {
    const groups = groupsFor(n, o.how, o.every, o.ranges);
    if (!groups) { toast('페이지 번호를 알아볼 수 없습니다. 예: 1-3, 4-10, 11-'); return false; }
    const names = dedupe(groups.map((g, i) => applyRule(R, { name, pages: g, index: i, count: groups.length, total: n })));
    const b = busy('나누는 중…');
    try {
      for (const [gi, g] of groups.entries()) {
        b.set(`나누는 중… ${gi + 1}/${groups.length}`);
        out.push({ name: names[gi] + '.pdf', data: await app.engine.call<Uint8Array>('extract', [id, g]) });
      }
    } finally { b.done(); }
    return true;
  };
  if (!src) { if (!await cut(d!.id, d!.name, d!.info.pageCount)) return; }
  else for (const f of src) {
    const id = await openTemp(app, f); if (!id) continue;
    try { if (!await cut(id, f.name, (await app.engine.call<any>('info', [id])).pageCount)) return; }
    finally { app.engine.call('close', [id]); }
  }
  if (out.length === 1 && !src) { // 한 파일이면 바로 새 탭으로 보여 준다
    await app.openFiles([{ name: out[0].name, bytes: out[0].data }], true);
    toast('빼낸 페이지를 새 탭으로 열었습니다. Ctrl+S로 저장하세요.'); return;
  }
  // 여러 PDF를 한꺼번에 나누면 이름이 겹칠 수 있다
  const finalNames = dedupe(out.map(f => f.name.replace(/\.pdf$/, '')));
  out.forEach((f, i) => { f.name = finalNames[i] + '.pdf'; });
  await saveMany(app, out, `${src?.length === 1 ? stem(src[0].name) : d && !src ? stem(d.name) : 'PDF'}_나눔${out.length}개.zip`, 'pdf');
}

/** PDF 여러 개 합치기 → 새 탭. 순서를 바꿀 수 있다 */
export async function mergeFiles(app: App, src?: OpenedFile[]) {
  if (!src) src = await app.platform.pickPdfs(true);
  if (!src.length) return;
  if (src.length < 2) { toast('합치려면 PDF를 두 개 이상 선택하세요.'); return; }
  const list = [...src];
  const ul = h('ol', { class: 'merge-list' });
  const draw = () => {
    ul.innerHTML = '';
    list.forEach((f, i) => ul.append(h('li', {}, h('span', { class: 'merge-name', title: f.path || f.name }, f.name),
      h('button', { class: 'tb sm', type: 'button', title: '위로', disabled: i === 0 ? '' : undefined, onclick: () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; draw(); } }, '↑'),
      h('button', { class: 'tb sm', type: 'button', title: '아래로', disabled: i === list.length - 1 ? '' : undefined, onclick: () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; draw(); } }, '↓'),
      h('button', { class: 'tb sm', type: 'button', title: '빼기', onclick: () => { list.splice(i, 1); draw(); } }, icon('close')))));
  };
  draw();
  const sortBtn = h('button', { class: 'btn sm', type: 'button', onclick: () => { list.sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true })); draw(); } }, '이름순 정렬');
  const r = await dialog({ title: 'PDF 합치기', body: h('div', { class: 'form' }, h('p', { class: 'hint' }, '이 순서대로 이어 붙입니다.'), ul, sortBtn), buttons: [{ label: '취소', value: false }, { label: '합치기', value: true, primary: true }] });
  if (!r?.value || list.length < 1) return;
  const docId = await app.engine.call<number>('createDoc');
  const b = busy('합치는 중…');
  let at = 0, used = 0;
  try {
    for (const [i, f] of list.entries()) {
      b.set(`합치는 중… ${i + 1}/${list.length}`);
      let pw = '', res: { keys?: number[]; error?: string };
      for (;;) {
        res = await app.engine.call('importPdf', [docId, f.bytes, pw, at]);
        if (res.error !== 'password') break;
        b.done();
        const v = await promptBox('암호가 걸린 문서', `“${f.name}”의 암호를 입력하세요.`, '', { type: 'password', ok: '확인', error: pw ? '암호가 맞지 않습니다.' : undefined });
        b.show('합치는 중…');
        if (v === null) break; pw = v;
      }
      if (res.keys) { at += res.keys.length; used++; } else if (res.error !== 'password') toast(`“${f.name}”은 읽을 수 없어 건너뛰었습니다.`);
    }
  } finally { b.done(); }
  if (!at) { app.engine.call('close', [docId]); return; }
  await app.addTab(docId, `${stem(list[0].name)} 외 ${used - 1}개 합침.pdf`, true);
  toast(`${used}개 문서, ${at}페이지를 합쳤습니다. Ctrl+S로 저장하세요.`);
}

type CompressRes = { bytes: Uint8Array; before: number; after: number; images: number; total: number };
const mbStr = (n: number) => n < 1048576 ? Math.max(1, Math.round(n / 1024)) + 'KB' : (n / 1048576).toFixed(2) + 'MB';
/** 목표 용량에 맞출 때 쓰는 단계(해상도·화질). 위에서부터(화질 좋은 쪽) 시도하며, 목표보다 크면 아래로 내려간다 */
const COMPRESS_LADDER: [number, number][] = [[220, 0.82], [180, 0.78], [150, 0.72], [120, 0.66], [96, 0.6], [72, 0.52], [55, 0.45]];

/** 용량 줄이기: 사본을 만들어 큰 그림만 낮은 해상도로. 원본은 그대로 둔다 */
export async function compressPdf(app: App) {
  const d = app.doc; if (!d) return;
  // 방식: 정도로 고르기 ↔ 목표 용량에 맞추기
  const lvl = h('select', { class: 'field' },
    h('option', { value: '96,0.6' }, '많이 줄이기 — 화면·메일용 (96dpi)'),
    h('option', { value: '150,0.72', selected: '' }, '보통 — 대부분 이걸로 충분 (150dpi)'),
    h('option', { value: '220,0.82' }, '조금만 — 인쇄용 (220dpi)')) as HTMLSelectElement;
  const target = h('input', { class: 'field num', type: 'number', min: '0.2', step: '0.5', value: '20', style: { width: '90px' } }) as HTMLInputElement;
  const byTarget = h('input', { type: 'radio', name: 'cmp-mode', value: 'target' }) as HTMLInputElement;
  const byLevel = h('input', { type: 'radio', name: 'cmp-mode', value: 'level', checked: '' }) as HTMLInputElement;
  const row = (radio: HTMLElement, label: string, ctl: HTMLElement) => h('label', { class: 'chk cmp-row' }, radio, ' ', h('span', {}, label), ctl);
  const body = h('div', { class: 'form' },
    row(byLevel, '정도로 고르기', lvl),
    row(byTarget, '목표 용량', h('span', { class: 'cmp-target' }, target, ' MB 이하')),
    h('p', { class: 'hint' }, `지금 용량 ${mbStr(d.size || 0)}. 사진·스캔 그림의 해상도를 낮춰 JPEG로 다시 저장합니다. 글자·선·표는 그대로 벡터로 남아 흐려지지 않습니다. 지금 문서는 바꾸지 않고 줄인 사본을 만듭니다.`));
  const sync = () => { lvl.disabled = !byLevel.checked; target.disabled = !byTarget.checked; };
  byLevel.addEventListener('change', sync); byTarget.addEventListener('change', sync);
  target.addEventListener('focus', () => { byTarget.checked = true; sync(); });
  lvl.addEventListener('focus', () => { byLevel.checked = true; sync(); });
  sync();
  const r = await dialog({ title: 'PDF 용량 줄이기', body, buttons: [{ label: '취소', value: false }, { label: '줄이기', value: true, primary: true }], collect: () => byTarget.checked ? { mode: 'target', mb: parseFloat(target.value) } : { mode: 'level', lvl: lvl.value } });
  if (!r?.value) return;
  const opt = r.data as { mode: 'target'; mb: number } | { mode: 'level'; lvl: string };

  const b = busy('그림을 줄이는 중…');
  const run = (dpi: number, q: number, tag = '') => app.engine.call<CompressRes>('compressCopy', [d.id, { dpi, quality: q }], { progress: (p: any) => b.set(`그림을 줄이는 중…${tag} ${p.done}/${p.total}`) });
  let res: CompressRes;
  let targetNote = '';
  try {
    if (opt.mode === 'level') {
      const [dpi, q] = opt.lvl.split(',').map(Number);
      res = await run(dpi, q);
    } else {
      // 목표 용량: 단계를 위에서부터 내려가며 목표 이하가 되면 멈춘다 (가장 화질 좋은 결과 선택)
      const limit = Math.max(0.2, opt.mb || 20) * 1048576;
      res = null as any;
      for (let i = 0; i < COMPRESS_LADDER.length; i++) {
        const [dpi, q] = COMPRESS_LADDER[i];
        const cur = await run(dpi, q, ` (${i + 1}/${COMPRESS_LADDER.length}단계)`);
        if (!res || cur.after < res.after) res = cur;
        if (cur.after <= limit) { res = cur; break; }
      }
      if (res.after > limit) targetNote = `목표 ${opt.mb}MB까지는 못 줄였습니다. 가장 많이 줄인 결과입니다. (글자 위주 쪽이 많으면 그림만으로는 더 줄지 않습니다)`;
    }
  } catch (e: any) { b.done(); toast('용량을 줄이지 못했습니다: ' + e.message); return; }
  b.done();

  const mb = mbStr, pct = Math.round((1 - res.after / res.before) * 100);
  if (res.after >= res.before * 0.97 && !targetNote) {
    await dialog({ title: 'PDF 용량 줄이기', body: `더 줄일 그림이 없습니다 (${mb(res.before)}). 그림이 이미 작거나 글자 위주인 문서입니다.`, buttons: [{ label: '확인', value: true, primary: true }] });
    return;
  }
  const choice = await dialog({ title: 'PDF 용량 줄이기', body: h('div', { class: 'form' }, h('p', { class: 'big-num' }, `${mb(res.before)} → ${mb(res.after)}`), h('p', {}, `${pct}% 줄었습니다. 그림 ${res.images}개를 다시 저장했습니다.`), targetNote ? h('p', { class: 'hint' }, targetNote) : null), buttons: [{ label: '닫기', value: 'close' }, { label: '새 탭으로 열어 보기', value: 'tab' }, { label: '줄인 파일 저장…', value: 'save', primary: true }] });
  if (!choice || choice.value === 'close') return;
  const name = d.name.replace(/\.pdf$/i, '') + '_압축.pdf';
  if (choice.value === 'save') { const t = await app.platform.saveAs(name, res.bytes, 'pdf'); if (t) toast(`“${t.name}”로 저장했습니다 (${mb(res.after)}).`); }
  else await app.openFiles([{ name, bytes: res.bytes }], true);
}

/**
 * 여러 파일 한꺼번에 처리: 문서 보정(그림 페이지만) · 방향 바로 세우기 · 글자 인식 · 용량 줄이기를 차례로.
 * 설치판은 원본 옆이나 고른 폴더에, 웹은 ZIP 하나로 저장한다.
 */
export async function batchProcess(app: App, src?: OpenedFile[]) {
  const list: OpenedFile[] = [...(src || [])];
  if (!list.length) { const more = await app.platform.pickPdfs(true); if (!more.length) return; list.push(...more); }
  const ul = h('ul', { class: 'batch-list' });
  const draw = () => { ul.innerHTML = ''; list.forEach((f, i) => ul.append(h('li', {}, h('span', { class: 'merge-name', title: f.path || f.name }, f.name), h('button', { class: 'tb sm', type: 'button', title: '빼기', onclick: () => { list.splice(i, 1); draw(); } }, icon('close'))))); count.textContent = `${list.length}개 파일`; };
  const count = h('span', { class: 'hint' });
  const addBtn = h('button', { class: 'btn sm', type: 'button', onclick: async () => { const more = await app.platform.pickPdfs(true); for (const f of more) if (!list.some(x => x.path && x.path === f.path)) list.push(f); draw(); } }, icon('open'), 'PDF 추가…');
  const cb = (on: boolean) => h('input', { type: 'checkbox', checked: on ? '' : undefined }) as HTMLInputElement;
  const oCorrect = cb(true), oOrient = cb(true), oOcr = cb(true), oCompress = cb(false), oBlank = cb(false), oPw = cb(false);
  const blankLv = h('select', { class: 'field sm' }, ...BLANK_LEVELS.map(l => h('option', { value: l.id, selected: l.id === 'normal' ? '' : undefined }, l.label.split(' — ')[0])));
  const pwMode = h('select', { class: 'field sm' }, h('option', { value: 'set' }, '걸기'), h('option', { value: 'remove' }, '없애기')) as HTMLSelectElement;
  const pw = h('input', { class: 'field sm', type: 'password', placeholder: '새 암호', autocomplete: 'new-password', 'aria-label': '새 암호' }) as HTMLInputElement;
  pwMode.addEventListener('change', () => { pw.hidden = pwMode.value !== 'set'; });
  const mode = h('select', { class: 'field sm' }, h('option', { value: 'auto' }, '자동 (흑백 문서는 회색조)'), h('option', { value: 'color' }, '선명한 컬러'), h('option', { value: 'gray' }, '회색조'), h('option', { value: 'bw' }, '흑백 문서'));
  const level = h('select', { class: 'field sm' }, h('option', { value: '96,0.6' }, '많이'), h('option', { value: '150,0.72', selected: '' }, '보통'), h('option', { value: '220,0.82' }, '조금'));
  const P = app.platform, canFolder = !!(P.pickFolder && P.writeInFolder);
  const where = h('select', { class: 'field' }, ...(canFolder ? [h('option', { value: 'beside' }, '원본 옆에 (이름_처리.pdf)'), h('option', { value: 'folder' }, '폴더를 골라서')] : [h('option', { value: 'zip' }, 'ZIP 파일 하나로')]));
  const op = (box: HTMLInputElement, title: string, sub: string, extra?: Node) => h('label', { class: 'chk' }, box, h('span', {}, title, h('small', {}, sub)), extra || null);
  draw();
  const r = await dialog({ title: '여러 파일 한꺼번에 처리', wide: true, body: h('div', { class: 'form' },
    h('div', { class: 'batch-files' }, ul, h('div', { class: 'batch-files-bar' }, count, addBtn)),
    h('div', { class: 'suggest' },
      op(oCorrect, '문서 보정', '스캔·사진 페이지만: 반듯하게 펴기, 기울기·그늘·대비, 흐린 무늬·스캔 앱 표시 지우기', mode),
      op(oOrient, '방향 바로 세우기', '옆으로 눕거나 거꾸로 된 페이지를 글자를 읽어 보고 바로 세웁니다'),
      op(oOcr, '글자 인식 (OCR)', '글자가 없는 페이지에 찾기·복사가 되는 글자층을 얹습니다'),
      op(oCompress, '용량 줄이기', '사진·스캔 그림의 해상도를 낮춰 다시 저장합니다', level),
      op(oBlank, '빈 페이지 지우기', '아무것도 없는 페이지(스캔한 빈 뒷면 등)를 뺍니다', blankLv),
      op(oPw, '열기 암호', '모든 파일에 같은 암호를 걸거나, 걸린 암호를 없앱니다', h('span', { class: 'pw-opts' }, pwMode, pw))),
    h('label', { class: 'lbl' }, '저장할 곳'), where,
    h('p', { class: 'hint' }, '원본 파일은 바꾸지 않습니다. 글자로 된 페이지는 보정하지 않고 그대로 둡니다.')),
    buttons: [{ label: '취소', value: false }, { label: '시작', value: true, primary: true }] });
  if (!r?.value || !list.length) return;
  const opts = { blank: oBlank.checked ? blankLv.value : '', pw: oPw.checked ? pwMode.value : '', password: pw.value, correct: oCorrect.checked, orient: oOrient.checked, ocr: oOcr.checked, compress: oCompress.checked, mode: mode.value as 'auto' | 'color' | 'gray' | 'bw', level: level.value.split(',').map(Number), where: where.value };
  if (opts.pw === 'set' && !opts.password) { toast('걸 암호를 입력하세요.'); return; }
  if (!opts.correct && !opts.orient && !opts.ocr && !opts.compress && !opts.blank && !opts.pw) { toast('할 일을 하나 이상 고르세요.'); return; }
  let dir: string | null = null;
  if (opts.where === 'folder') { dir = await P.pickFolder!(); if (!dir) return; }
  const sc = await import('./scan/scan.ts'), ocr = await import('./editor/ocr.ts');
  const b = busy('준비하는 중…');
  let cancelled = false;
  document.querySelector('.busy-card')?.append(h('button', { class: 'btn sm', type: 'button', onclick: () => { cancelled = true; b.set('이 파일까지 하고 멈춥니다…'); } }, '그만'));
  const outs: { name: string; data: Uint8Array }[] = [], fails: string[] = [];
  let saved = 0, lastPath = '';
  try {
    for (const [fi, f] of list.entries()) {
      if (cancelled) break;
      const tag = `(${fi + 1}/${list.length}) ${f.name}`;
      b.set(`${tag} 여는 중…`);
      const id = await openTemp(app, f); if (!id) { fails.push(f.name); continue; }
      try {
        const keys = await app.engine.call<number[]>('keys', [id]);
        const scanned: { index: number; key: number }[] = [];
        for (const [i, key] of keys.entries()) {
          if (cancelled) break;
          const pg = `${tag} · ${i + 1}/${keys.length}페이지`;
          const raw = opts.correct || opts.orient ? await app.engine.call<{ data: Uint8ClampedArray; width: number; height: number } | null>('pageImage', [id, key]) : null;
          let c: HTMLCanvasElement | null = null;
          if (raw) { c = document.createElement('canvas'); c.width = raw.width; c.height = raw.height; c.getContext('2d')!.putImageData(new ImageData(raw.data as any, raw.width, raw.height), 0, 0); c = sc.toCanvas(c, 3000); }
          else if (opts.orient) { const rr: any = await app.engine.call('render', [id, i, 110 / 72, undefined, false, false]); c = document.createElement('canvas'); c.width = rr.width; c.height = rr.height; c.getContext('2d')!.drawImage(rr.bitmap, 0, 0); rr.bitmap.close(); }
          let deg: 0 | 90 | 180 | 270 = 0;
          if (opts.orient && c) { b.set(`${pg} 방향 확인 중…`); deg = await ocr.detectOrientation(c); }
          if (opts.correct && raw && c) {
            b.set(`${pg} 보정 중…`);
            const big = sc.upscale(c);
            const m = opts.mode === 'auto' ? (sc.mostlyGray(big) ? 'gray' : 'color') : opts.mode;
            const out = sc.process(big, { quad: sc.detectQuad(big), mode: m, deskew: true, turn: deg, clean: true, mark: true });
            const bytes = new Uint8Array(await (await sc.toBlob(out, 'color')).arrayBuffer());
            await app.engine.call('replaceWithImage', [id, key, { bytes, kind: 'jpg', iw: out.width, ih: out.height }]);
          } else if (deg) await app.engine.call('rotatePage', [id, key, deg / 90]);
          if (opts.ocr && !(await app.engine.call<boolean>('hasText', [id, i]))) scanned.push({ index: i, key });
        }
        if (opts.ocr && scanned.length && !cancelled) await ocr.ocrPages(app.engine, id, scanned, { progress: m => b.set(`${tag} · ${m}`), cancelled: () => cancelled });
        if (opts.blank && !cancelled) { b.set(`${tag} 빈 페이지 찾는 중…`); await dropBlankPages(app, id, opts.blank); }
        if (opts.pw === 'set') await app.engine.call('setPassword', [id, opts.password, '']);
        else if (opts.pw === 'remove') await app.engine.call('removePassword', [id]);
        b.set(`${tag} 저장하는 중…`);
        let data: Uint8Array;
        if (opts.compress) data = (await app.engine.call<{ bytes: Uint8Array }>('compressCopy', [id, { dpi: opts.level[0], quality: opts.level[1] }], { progress: (p: any) => b.set(`${tag} 용량 줄이는 중… ${p.done}/${p.total}`) })).bytes;
        else data = await app.engine.call<Uint8Array>('save', [id]);
        const name = f.name.replace(/\.pdf$/i, '') + '_처리.pdf';
        if (opts.where === 'zip') outs.push({ name, data });
        else {
          const target = opts.where === 'folder' ? dir! : (f.path ? f.path.replace(/[\\/][^\\/]*$/, '') : '');
          if (!target) { outs.push({ name, data }); continue; }
          lastPath = await P.writeInFolder!(target, name, data); saved++;
        }
      } catch (e: any) { fails.push(`${f.name} (${e?.message || e})`); }
      finally { app.engine.call('close', [id]).catch(() => {}); }
    }
  } finally { b.done(); }
  if (outs.length) await saveMany(app, outs, `처리한 PDF ${outs.length}개.zip`, 'pdf');
  const msg = `${saved + outs.length}개 파일을 처리했습니다${cancelled ? ' (도중에 멈춤)' : ''}.${fails.length ? ` 처리하지 못한 파일: ${fails.join(', ')}` : ''}`;
  toast(msg, 6000, lastPath && P.reveal ? { label: '폴더 열기', run: () => P.reveal!(lastPath) } : undefined);
}

/* ───────────── 빈 페이지 찾기 ───────────── */
/** 빈 페이지로 볼 기준: 가장자리(4%)를 뺀 곳에서 바탕보다 뚜렷이 어두운 점의 비율 */
export const BLANK_LEVELS: { id: string; label: string; max: number }[] = [
  { id: 'strict', label: '엄격 — 거의 아무것도 없는 페이지만', max: 0.0002 },
  { id: 'normal', label: '보통 — 먼지·얼룩·쪽 번호 정도는 무시', max: 0.0012 },
  { id: 'loose', label: '느슨 — 짧은 글 한 줄까지 무시', max: 0.004 },
];
/** 그림 한 장의 '잉크' 비율 (0~1). 스캔 바탕이 누렇거나 회색이어도 바탕 밝기를 기준으로 잰다 */
export function inkRatio(d: Uint8ClampedArray, W: number, H: number): number {
  const mx = Math.round(W * 0.04), my = Math.round(H * 0.04);
  const hist = new Uint32Array(256); let total = 0;
  const lum = (o: number) => (d[o] * 77 + d[o + 1] * 150 + d[o + 2] * 29) >> 8;
  for (let y = my; y < H - my; y++) for (let x = mx; x < W - mx; x++) { hist[lum((y * W + x) * 4)]++; total++; }
  if (!total) return 0;
  // 바탕 = 밝은 쪽에서 30% 지점
  let acc = 0, bg = 255; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= total * 0.3) { bg = v; break; } }
  const cut = bg - Math.max(40, bg * 0.25);
  let dark = 0; for (let v = 0; v < cut; v++) dark += hist[v];
  return dark / total;
}
/** 문서의 각 페이지 잉크 비율과, 빈 페이지 후보의 작은 그림 */
async function measurePages(app: App, docId: number, n: number, onProgress: (i: number) => void, cancelled: () => boolean) {
  const out: { ratio: number; thumb?: string }[] = [];
  const loosest = Math.max(...BLANK_LEVELS.map(l => l.max));
  for (let i = 0; i < n; i++) {
    if (cancelled()) break;
    onProgress(i);
    const res: any = await app.engine.call('render', [docId, i, 50 / 72, undefined, false, false]);
    const c = document.createElement('canvas'); c.width = res.width; c.height = res.height;
    const g = c.getContext('2d', { willReadFrequently: true })!;
    if (res.bitmap) { g.drawImage(res.bitmap, 0, 0); res.bitmap.close(); } else g.putImageData(new ImageData(res.data, res.width, res.height), 0, 0);
    const ratio = inkRatio(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height);
    out.push({ ratio, thumb: ratio <= loosest ? c.toDataURL('image/png') : undefined });
  }
  return out;
}
/** 빈 페이지를 찾아 골라 지운다 (Ctrl+Z로 되돌릴 수 있다) */
export async function removeBlankPages(app: App) {
  const d = app.doc; if (!d) return;
  const n = app.view.pages.length;
  const b = busy('빈 페이지를 찾는 중…');
  let stop = false;
  document.querySelector('.busy-card')?.append(h('button', { class: 'btn sm', type: 'button', onclick: () => { stop = true; } }, '그만'));
  let m: { ratio: number; thumb?: string }[];
  try { m = await measurePages(app, d.id, n, i => b.set(`빈 페이지를 찾는 중… ${i + 1}/${n}`), () => stop); }
  finally { b.done(); }
  if (stop) return;
  let level = localStorage.getItem('airpdf.blankLevel') || 'normal';
  if (!BLANK_LEVELS.some(l => l.id === level)) level = 'normal';
  const keys = app.view.pages.map(p => p.key);
  const off = new Set<number>(); // 사용자가 뺀 페이지
  const grid = h('div', { class: 'blank-grid' });
  const info = h('p', { class: 'hint' });
  const sel = h('select', { class: 'field' }, ...BLANK_LEVELS.map(l => h('option', { value: l.id, selected: l.id === level ? '' : undefined }, l.label))) as HTMLSelectElement;
  const found = () => { const max = BLANK_LEVELS.find(l => l.id === sel.value)!.max; return m.map((x, i) => x.ratio <= max ? i : -1).filter(i => i >= 0); };
  const chosen = () => found().filter(i => !off.has(i));
  const draw = () => {
    const f = found(); grid.innerHTML = '';
    for (const i of f) {
      const cb = h('input', { type: 'checkbox', checked: off.has(i) ? undefined : '', 'aria-label': `${i + 1}페이지 지우기` }) as HTMLInputElement;
      cb.addEventListener('change', () => { if (cb.checked) off.delete(i); else off.add(i); count(); });
      grid.append(h('label', { class: 'blank-item' }, h('img', { src: m[i].thumb || '', alt: `${i + 1}페이지` }), h('span', {}, cb, ` ${i + 1}페이지`)));
    }
    count();
  };
  const count = () => {
    const f = found(), c = chosen().length;
    info.textContent = !f.length ? '이 기준으로는 빈 페이지가 없습니다.' : c >= n ? '모든 페이지를 지울 수는 없습니다. 몇 개를 빼세요.' : `${f.length}페이지를 찾았습니다. 체크한 ${c}페이지를 지웁니다.`;
  };
  sel.addEventListener('change', () => { localStorage.setItem('airpdf.blankLevel', sel.value); draw(); });
  draw();
  const r = await dialog({ title: '빈 페이지 지우기', wide: true, body: h('div', { class: 'form' },
    h('label', { class: 'lbl' }, '기준'), sel, info, grid,
    h('p', { class: 'hint' }, '지운 뒤에도 Ctrl+Z로 되돌릴 수 있습니다.')),
    buttons: [{ label: '취소', value: false }, { label: '지우기', value: true, primary: true }] });
  if (!r?.value) return;
  const pick = chosen();
  if (!pick.length) { toast('지울 페이지가 없습니다.'); return; }
  if (pick.length >= n) { toast('모든 페이지를 지울 수는 없습니다.'); return; }
  const ed = await app.pageEditor();
  await ed.deletePages(pick.map(i => keys[i]));
}
/** 여러 파일 처리용: 열린 임시 문서에서 빈 페이지를 지우고 지운 수를 돌려준다 */
export async function dropBlankPages(app: App, docId: number, level = 'normal'): Promise<number> {
  const keys = await app.engine.call<number[]>('keys', [docId]);
  const max = (BLANK_LEVELS.find(l => l.id === level) || BLANK_LEVELS[1]).max;
  const m = await measurePages(app, docId, keys.length, () => {}, () => false);
  const drop = keys.filter((_, i) => m[i].ratio <= max);
  if (!drop.length || drop.length >= keys.length) return 0;
  await app.engine.call('removePages', [docId, drop]);
  return drop.length;
}
