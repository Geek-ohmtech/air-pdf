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
  const sel = h('select', { class: 'field' }, h('option', { value: 'fit' }, '이미지를 페이지에 맞춤 (A4 크기, 여백 없음)'), h('option', { value: 'a4' }, 'A4 용지에 배치 (여백 있음)'), h('option', { value: 'image' }, '이미지 원본 크기'));
  const cb = (on: boolean) => h('input', { type: 'checkbox', checked: on ? '' : undefined }) as HTMLInputElement;
  const corr = cb(def.correct), ocr = cb(o.ocr !== false && def.ocr), never = cb(false);
  const box = ask ? h('div', { class: 'suggest' },
    h('div', { class: 'suggest-h' }, '촬영한 문서 처리 옵션'),
    h('label', { class: 'chk' }, corr, h('span', {}, '문서 보정', h('small', {}, '용지 모서리를 기준으로 원근을 보정하고, 기울기·그림자·대비를 보정합니다'))),
    o.ocr !== false ? h('label', { class: 'chk' }, ocr, h('span', {}, '텍스트 인식 (OCR)', h('small', {}, '검색·복사·선택이 가능하도록 보이지 않는 텍스트 레이어를 추가합니다 (이 컴퓨터에서 처리)'))) : null,
    h('label', { class: 'chk never' }, never, h('span', {}, '다시 표시 안 함', h('small', {}, '현재 선택을 기본값으로 저장합니다. 설정에서 다시 표시하도록 변경할 수 있습니다'))))
    : h('p', { class: 'hint' }, `문서 보정 ${def.correct ? '사용' : '사용 안 함'}${o.ocr !== false ? ` · 텍스트 인식 ${def.ocr ? '사용' : '사용 안 함'}` : ''} — 메뉴 ⋯ → 설정에서 변경할 수 있습니다.`);
  const r = await dialog({ title: o.title || `이미지 ${count}개를 PDF로 변환`, body: h('div', { class: 'form' }, h('label', { class: 'lbl' }, '페이지 크기'), sel, box, h('p', { class: 'hint' }, '이미지 1개당 1페이지로 변환됩니다. 보정하지 않은 사진(JPEG)은 재압축하지 않으므로 화질이 유지됩니다.')),
    buttons: [{ label: '취소', value: false }, { label: o.ok || '변환', value: true, primary: true }],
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
  const b = busy('이미지를 불러오는 중…');
  const srcs: { name: string; canvas: HTMLCanvasElement }[] = [];
  try { for (const f of files) { try { srcs.push({ name: f.name, canvas: await fileToCanvas(f) }); } catch { toast(`“${f.name}” 파일은 읽을 수 없는 이미지이므로 제외합니다.`); } } }
  finally { b.done(); }
  if (!srcs.length) return null;
  const out = await scanDialog(srcs);
  if (!out) return null;
  const { toBlob } = await import('./scan/scan.ts');
  const b2 = busy('보정한 이미지를 저장하는 중…');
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
  const b = busy('PDF를 생성하는 중…');
  try {
    const docId = await app.engine.call<number>('createDoc');
    let n = 0;
    for (const f of fixed) {
      b.set(`이미지를 삽입하는 중… ${++n}/${fixed.length}`);
      try { const s = await loadImage(f, f.name); await app.engine.call('addImagePage', [docId, n - 1, s, opt.mode]); }
      catch { toast(`“${f.name}” 파일은 읽을 수 없는 이미지이므로 제외했습니다.`); n--; }
    }
    if (!n) { b.done(); app.engine.call('close', [docId]); return; }
    let ocrMsg = '';
    if (opt.ocr) {
      const { ocrPages } = await import('./editor/ocr.ts');
      const keys = await app.engine.call<number[]>('keys', [docId]);
      try { // 텍스트 인식에 실패해도 만든 PDF는 그대로 연다
        const r = await ocrPages(app.engine, docId, keys.map((key, index) => ({ index, key })), { progress: m => b.set(m) });
        ocrMsg = r.words ? ` 단어 ${r.words}개를 인식했으며, 검색(Ctrl+F)할 수 있습니다.` : ' 인식된 텍스트가 없습니다.';
      } catch (e: any) { ocrMsg = ` (텍스트 인식에 실패했습니다: ${e?.message || e})`; }
    }
    b.done();
    const base = files.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') : `이미지 ${n}개`;
    await app.addTab(docId, base + '.pdf', true);
    toast(`${n}페이지 PDF를 생성했습니다.${ocrMsg} Ctrl+S로 저장하세요.`, 5000);
  } catch (e: any) { b.done(); toast('PDF 생성에 실패했습니다: ' + e.message); }
}

/** 이미지를 페이지로 넣기 전에: 페이지 크기·보정을 묻고 (보정하면) 보정한 파일을 돌려준다 */
export async function prepareImagePages(app: App, files: File[], at: number) {
  const opt = await askImagePdf(app, files.length, { ocr: false, title: `이미지 ${files.length}개를 ${at + 1}페이지 위치에 삽입`, ok: '삽입' }); if (!opt) return null;
  const fixed = await maybeCorrect(files, opt.correct); if (!fixed) return null;
  return { mode: opt.mode, files: fixed };
}
/** 편집 모드: 이미지를 페이지로 끼워 넣는다 (되돌리기 지원은 편집기에서) */
export async function insertImagePages(app: App, at: number, files: File[]) {
  const opt = await askImagePdf(app, files.length, { ocr: false, title: `이미지 ${files.length}개를 페이지로 삽입`, ok: '삽입' }); if (!opt) return [];
  const fixed = await maybeCorrect(files, opt.correct); if (!fixed) return [];
  const keys: number[] = [];
  const b = busy('페이지를 삽입하는 중…');
  try {
    for (const f of fixed) { const s = await loadImage(f, f.name); keys.push(await app.engine.call<number>('addImagePage', [app.doc!.id, at + keys.length, s, opt.mode])); }
  } catch (e: any) { toast('이미지를 삽입할 수 없습니다: ' + e.message); }
  finally { b.done(); }
  return keys;
}

/** 범위 글을 낱개 조각으로: 전각 숫자·여러 줄표·물결은 '-'로, "1 - 3"처럼 띄어 쓴 범위는 붙인다 */
function rangeParts(text: string) {
  return text.normalize('NFKC').replace(/[‐‑‒–—―~～]/g, '-').replace(/\s*-\s*/g, '-').split(/[,;\s]+/).filter(Boolean);
}
/** 형식만 맞는지 (페이지 수와 무관) */
export function rangeSyntaxOk(text: string) {
  const parts = rangeParts(text);
  return parts.length > 0 && parts.every(p => { const m = /^(\d*)(-)?(\d*)$/.exec(p); return !!m && !!(m[1] || m[3]); });
}
/** "1-3, 5, 8-" → 묶음 목록 (0부터). 끝을 비우면 마지막 페이지까지. 전체가 범위 밖인 조각은 skipped에 모은다 */
export function parseRanges(text: string, n: number, skipped?: string[]): number[][] | null {
  if (!rangeSyntaxOk(text)) return null;
  const out: number[][] = [];
  for (const part of rangeParts(text)) {
    const m = /^(\d*)(-)?(\d*)$/.exec(part)!;
    const a = m[1] ? +m[1] : 1, z = m[2] ? (m[3] ? +m[3] : n) : a;
    const lo = Math.max(1, Math.min(a, z)), hi = Math.min(n, Math.max(a, z)); // 페이지 수로 먼저 잘라 큰 수에도 멈추지 않게
    if (lo > hi || (m[2] && !m[3] && a > n)) { skipped?.push(part); continue; }
    const g: number[] = [];
    for (let i = lo; i <= hi; i++) g.push(i - 1);
    out.push(g);
  }
  return out.length ? out : null;
}
/** 범위 밖이라 뺀 조각 안내 */
const skippedNote = (skipped: string[], n: number) => skipped.length ? ` 범위를 벗어난 ${skipped.join(', ')}은(는) 제외했습니다 (전체 ${n}페이지).` : '';
const stem = (name: string) => name.replace(/\.[^.]+$/, '');
const pad = (i: number, n: number) => String(i).padStart(String(n).length, '0');

/* ───────────── 파일 이름 규칙 (페이지 추출·PDF 나누기) ───────────── */
export type NameRule = { pattern: string; pad: boolean; start: number };
export const DEFAULT_RULE: NameRule = { pattern: '{이름}_{쪽}페이지', pad: true, start: 1 };
const TOKENS: [string, string][] = [['{이름}', '원본 파일 이름'], ['{쪽}', '페이지 번호 (여러 페이지인 경우 3-5)'], ['{번호}', '파일 순번 (시작 번호부터)'], ['{전체}', '전체 페이지 수'], ['{날짜}', '오늘 날짜']];
/** 파일 이름에 쓸 수 없는 글자를 _로 */
const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim() || '페이지';
const today = () => { const d = new Date(), z = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };
/** 규칙대로 이름 하나 (확장자 없이). pages는 0부터 */
export function applyRule(rule: NameRule, c: { name: string; pages: number[]; index: number; count: number; total: number }): string {
  const fit = (v: number, max: number) => rule.pad ? String(v).padStart(String(max).length, '0') : String(v);
  const pg = c.pages.map(i => fit(i + 1, c.total));
  const run = c.pages.every((v, i) => !i || v === c.pages[i - 1] + 1);
  const page = pg.length === 1 ? pg[0] : run ? `${pg[0]}-${pg[pg.length - 1]}` : pg.length <= 5 ? pg.join(',') : `${pg[0]}외${pg.length - 1}페이지`;
  const start = Number.isFinite(rule.start) ? rule.start : 1;
  const vals: Record<string, string> = { '{이름}': stem(c.name), '{쪽}': page, '{번호}': fit(start + c.index, start + c.count - 1), '{전체}': String(c.total), '{날짜}': today() };
  return safeName((rule.pattern.trim() || DEFAULT_RULE.pattern).replace(/\{(이름|쪽|번호|전체|날짜)\}/g, m => vals[m]));
}
/** 같은 이름이 겹치면 뒤에 (2), (3) */
export function dedupe(names: string[]): string[] {
  const used = new Set<string>(), next = new Map<string, number>();
  return names.map(n => {
    let k = n.toLowerCase(), c = next.get(k) || 1, out = n;
    while (used.has(out.toLowerCase())) out = `${n} (${++c})`; // 만든 이름도 기억해 ['a','a','a (2)']가 겹치지 않게
    next.set(k, c); used.add(out.toLowerCase()); return out;
  });
}
/** 확장자가 붙은 파일 이름 목록에서 겹치는 이름에 (2), (3)… (확장자 앞에) */
export function dedupeFiles<T extends { name: string }>(files: T[]): T[] {
  const used = new Set<string>();
  return files.map(f => {
    const d = f.name.lastIndexOf('.'), base = d > 0 ? f.name.slice(0, d) : f.name, ext = d > 0 ? f.name.slice(d) : '';
    let name = f.name, c = 1;
    while (used.has(name.toLowerCase())) name = `${base} (${++c})${ext}`;
    used.add(name.toLowerCase());
    return name === f.name ? f : { ...f, name };
  });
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
    if (same) out.append(h('span', { class: 'warn' }, '{쪽} 또는 {번호}가 없으면 파일 이름이 중복되어 (2), (3)이 추가됩니다'));
  };
  const chips = h('div', { class: 'chips' }, ...TOKENS.map(([t, tip]) => h('button', { class: 'chip', type: 'button', title: tip, onclick: () => {
    const a = pat.selectionStart ?? pat.value.length, b = pat.selectionEnd ?? a;
    pat.value = pat.value.slice(0, a) + t + pat.value.slice(b); pat.focus(); pat.setSelectionRange(a + t.length, a + t.length); refresh();
  } }, t)), h('button', { class: 'chip ghost', type: 'button', title: '기본 규칙으로 복원', onclick: () => { pat.value = DEFAULT_RULE.pattern; padCb.checked = DEFAULT_RULE.pad; start.value = '1'; refresh(); } }, '기본값'));
  for (const el of [pat, start]) el.addEventListener('input', refresh);
  padCb.addEventListener('change', refresh);
  const node = h('div', { class: 'name-rule' },
    h('label', { class: 'lbl' }, '파일 이름 규칙'), pat, chips,
    h('div', { class: 'name-opts' }, h('label', { class: 'chk' }, padCb, h('span', {}, '자릿수 맞춤 (01, 02 …)')), h('label', { class: 'chk' }, h('span', {}, '{번호} 시작'), start)),
    out);
  return { node, get, refresh, remember: () => { app.prefs.nameRule = get(); app.savePrefs(); } };
}

/** 파일 여러 개 저장: 데스크톱은 폴더를 선택해 그 안에, 웹은 ZIP 하나로 */
export async function saveMany(app: App, files: { name: string; data: Uint8Array }[], zipName: string, kind: 'pdf' | 'png' | 'jpg', note = '') {
  if (!files.length) return;
  files = dedupeFiles(files);
  if (files.length === 1) { const t = await app.platform.saveAs(files[0].name, files[0].data, kind); if (t) toast(`“${t.name}” 파일로 저장했습니다.${note}`, note ? 5000 : undefined); return; }
  const P = app.platform;
  if (P.pickFolder && P.writeInFolder) {
    const dir = await P.pickFolder(); if (!dir) return;
    const b = busy('저장하는 중…'); let last = '';
    try { for (const [i, f] of files.entries()) { b.set(`저장하는 중… ${i + 1}/${files.length}`); last = await P.writeInFolder(dir, f.name, f.data); } }
    catch (e: any) { toast('저장에 실패했습니다: ' + e.message); return; }
    finally { b.done(); }
    toast(`${files.length}개 파일을 폴더에 저장했습니다.${note}`, note ? 5000 : 4000, P.reveal ? { label: '폴더 열기', run: () => P.reveal!(last) } : undefined);
    return;
  }
  const t = await P.saveAs(zipName, makeZip(files), 'zip');
  if (t) toast(`${files.length}개 파일을 “${t.name}” 파일로 압축하여 저장했습니다.${note}`, note ? 5000 : undefined);
}

/** 엔진에 잠깐 여는 PDF (암호가 있으면 묻는다). 다 쓰면 close */
async function openTemp(app: App, f: OpenedFile): Promise<number | null> {
  let pw = '', tried = false;
  for (;;) {
    const r = await app.engine.call<{ docId?: number; error?: string }>('open', [f.bytes, pw]);
    if (r.docId) return r.docId;
    if (r.error !== 'password') { toast(`“${f.name}” 파일은 PDF가 아니거나 손상되어 제외합니다.`); return null; }
    const v = await promptBox('암호로 보호된 문서', `“${f.name}” 문서의 암호를 입력하세요.`, '', { type: 'password', ok: '확인', error: tried ? '암호가 올바르지 않습니다.' : undefined });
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
  const fmt = h('select', { class: 'field' }, h('option', { value: 'png' }, 'PNG (텍스트 선명)'), h('option', { value: 'jpg' }, 'JPG (파일 크기 작음)'));
  const dpi = h('select', { class: 'field' }, h('option', { value: '96' }, '96 dpi (화면용)'), h('option', { value: '150', selected: '' }, '150 dpi (표준)'), h('option', { value: '300' }, '300 dpi (인쇄용)'));
  return { fmt, dpi, nodes: [h('label', { class: 'lbl' }, '형식'), fmt, h('label', { class: 'lbl' }, '해상도'), dpi] };
};
const manyHint = (app: App) => app.platform.pickFolder ? '여러 파일은 선택한 폴더에 저장합니다.' : '여러 파일은 ZIP 파일 하나로 압축합니다.';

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
  let pages: number[] = [], note = '';
  if (o.range === 'cur') pages = [cur];
  else if (o.range === 'all') pages = [...Array(n).keys()];
  else if (o.range === 'picked') pages = app.view.pages.map((p, i) => app.sidebar.selected.has(p.key) ? i : -1).filter(i => i >= 0);
  else {
    const skipped: string[] = []; const g = parseRanges(String(o.custom), n, skipped);
    if (!g) { toast(rangeSyntaxOk(String(o.custom)) ? `지정한 페이지가 문서에 없습니다 (전체 ${n}페이지).` : '페이지 번호 형식이 올바르지 않습니다. 예: 1-3, 5'); return; }
    note = skippedNote(skipped, n);
    pages = [...new Set(g.flat())];
  }
  const b = busy('이미지로 변환하는 중…');
  const files: { name: string; data: Uint8Array }[] = [];
  const base = stem(d.name);
  try {
    for (const i of pages) {
      b.set(`이미지로 변환하는 중… ${files.length + 1}/${pages.length}`);
      files.push({ name: `${base}_${pad(i + 1, n)}페이지.${o.fmt}`, data: await renderImage(app, d.id, i, o.dpi, o.fmt) });
    }
  } catch (e: any) { toast('내보내기에 실패했습니다: ' + e.message); return; }
  finally { b.done(); }
  await saveMany(app, files, `${base}_이미지${files.length}개.zip`, o.fmt, note);
}

/** 페이지 추출: 고른 페이지를 한 장씩 따로(또는 한 파일로) 새 PDF로. 파일 이름은 규칙대로 */
export async function extractPages(app: App) {
  const d = app.doc; if (!d) return;
  const n = d.info.pageCount;
  const keys = app.sidebar.targetPages();
  const sel = app.view.pages.map((p, i) => keys.includes(p.key) ? i : -1).filter(i => i >= 0);
  const selLabel = sel.length === 1 ? `현재 페이지 (${sel[0] + 1}페이지)` : `선택한 페이지 (${sel.length}페이지)`;
  const range = h('select', { class: 'field' }, h('option', { value: 'sel' }, selLabel), h('option', { value: 'all', selected: sel.length === 1 && n > 1 ? '' : undefined }, `모든 페이지 (${n}페이지)`), h('option', { value: 'custom' }, '페이지 번호 지정'));
  const custom = h('input', { class: 'field', placeholder: '예: 1-3, 5, 8-', hidden: true }) as HTMLInputElement;
  const mode = h('select', { class: 'field' }, h('option', { value: 'each' }, '페이지별 — 페이지마다 개별 파일'), h('option', { value: 'one' }, '하나의 파일로 저장'));
  const pagesOf = (skipped?: string[]): number[] | null => {
    if (range.value === 'sel') return sel;
    if (range.value === 'all') return [...Array(n).keys()];
    const g = parseRanges(custom.value, n, skipped); return g ? [...new Set(g.flat())].sort((a, b) => a - b) : null;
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
    h('label', { class: 'lbl' }, '저장 방식'), mode,
    rule.node,
    h('p', { class: 'hint' }, '원본은 유지하고 새 PDF를 생성합니다. ' + manyHint(app))),
    buttons: [{ label: '취소', value: false }, { label: '추출', value: true, primary: true }] });
  if (!r?.value) return;
  const skipped: string[] = [], pages = pagesOf(skipped);
  if (!pages || !pages.length) { toast(range.value === 'custom' && rangeSyntaxOk(custom.value) ? `지정한 페이지가 문서에 없습니다 (전체 ${n}페이지).` : '페이지 번호 형식이 올바르지 않습니다. 예: 1-3, 5, 8-'); return; }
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
  } catch (e: any) { toast('추출에 실패했습니다: ' + e.message); return; }
  finally { b.done(); }
  await saveMany(app, files, `${stem(d.name)}_추출${files.length}개.zip`, 'pdf', skippedNote(skipped, n));
}

/** 탐색기 메뉴: PDF 여러 개의 모든 페이지를 그림으로 */
export async function pdfsToImages(app: App, src: OpenedFile[]) {
  const fd = fmtDpi();
  const r = await dialog({ title: `PDF ${src.length}개 → 이미지`, body: h('div', { class: 'form' }, h('p', {}, src.map(f => f.name).join(', ')), ...fd.nodes, h('p', { class: 'hint' }, '모든 페이지를 페이지별 이미지로 변환합니다. ' + manyHint(app))), buttons: [{ label: '취소', value: false }, { label: '변환', value: true, primary: true }], collect: () => ({ fmt: fd.fmt.value, dpi: +fd.dpi.value }) });
  if (!r?.value) return;
  const files: { name: string; data: Uint8Array }[] = [];
  for (const f of src) {
    const id = await openTemp(app, f); if (!id) continue;
    const b = busy('이미지로 변환하는 중…');
    try {
      const n = (await app.engine.call<any>('info', [id])).pageCount;
      for (let i = 0; i < n; i++) { b.set(`“${f.name}” ${i + 1}/${n}페이지`); files.push({ name: `${stem(f.name)}_${pad(i + 1, n)}페이지.${r.data.fmt}`, data: await renderImage(app, id, i, r.data.dpi, r.data.fmt) }); }
    } catch (e: any) { toast(`“${f.name}” 파일을 변환할 수 없습니다: ` + e.message); }
    finally { b.done(); app.engine.call('close', [id]); }
  }
  await saveMany(app, files, `이미지${files.length}개.zip`, r.data.fmt);
}

/** PDF 나누기: 지금 문서(src 없음) 또는 탐색기에서 선택한 파일들 */
export async function splitPdf(app: App, src?: OpenedFile[]) {
  const d = app.doc;
  if (!src && !d) return;
  const picked = !src && app.sidebar.selected.size > 0 ? app.sidebar.selected.size : 0;
  const how = h('select', { class: 'field' },
    h('option', { value: 'each' }, '페이지별 — 페이지마다 개별 파일'),
    h('option', { value: 'every' }, '지정한 페이지 수 단위'),
    h('option', { value: 'ranges' }, '페이지 번호로 분할'),
    picked ? h('option', { value: 'picked' }, `선택한 페이지만 추출 (${picked}페이지)`) : null) as HTMLSelectElement;
  const every = h('input', { class: 'field', type: 'number', min: '1', value: '2', hidden: true }) as HTMLInputElement;
  const ranges = h('input', { class: 'field', placeholder: '예: 1-3, 4-10, 11-  (쉼표로 구분된 범위마다 파일 1개)', hidden: true }) as HTMLInputElement;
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
  const r = await dialog({ title: 'PDF 분할', wide: true, body: h('div', { class: 'form' }, h('p', {}, what), h('label', { class: 'lbl' }, '분할 방식'), how, every, ranges, rule.node, h('p', { class: 'hint' }, '원본은 유지하고 분할된 파일을 새로 생성합니다. ' + manyHint(app))), buttons: [{ label: '취소', value: false }, { label: '분할', value: true, primary: true }], collect: live });
  if (!r?.value) return;
  const o = r.data, R = rule.get();
  rule.remember();
  if (o.how === 'ranges' && !rangeSyntaxOk(o.ranges)) { toast('페이지 번호 형식이 올바르지 않습니다. 예: 1-3, 4-10, 11-'); return; }
  const out: { name: string; data: Uint8Array }[] = [], notes: string[] = [];
  const cut = async (id: number, name: string, n: number) => {
    const skipped: string[] = [], groups = o.how === 'ranges' ? parseRanges(o.ranges, n, skipped) : groupsFor(n, o.how, o.every, o.ranges);
    if (!groups || !groups.length) { notes.push(`“${name}”: 지정한 범위의 페이지가 없어 제외했습니다 (전체 ${n}페이지)`); return; }
    if (skipped.length) notes.push(`“${name}”: ${skipped.join(', ')} 범위는 페이지가 없어 제외했습니다 (전체 ${n}페이지)`);
    const names = dedupe(groups.map((g, i) => applyRule(R, { name, pages: g, index: i, count: groups.length, total: n })));
    const b = busy('분할하는 중…');
    try {
      for (const [gi, g] of groups.entries()) {
        b.set(`분할하는 중… ${gi + 1}/${groups.length}`);
        out.push({ name: names[gi] + '.pdf', data: await app.engine.call<Uint8Array>('extract', [id, g]) });
      }
    } catch (e: any) { notes.push(`“${name}”: 분할에 실패했습니다 (${e?.message || e})`); }
    finally { b.done(); }
  };
  if (!src) await cut(d!.id, d!.name, d!.info.pageCount);
  else for (const f of src) {
    const id = await openTemp(app, f); if (!id) continue;
    try { await cut(id, f.name, (await app.engine.call<any>('info', [id])).pageCount); }
    catch (e: any) { notes.push(`“${f.name}”: ${e?.message || e}`); }
    finally { app.engine.call('close', [id]); }
  }
  const note = notes.length ? ' ' + notes.join(' · ') + '.' : '';
  if (!out.length) { if (notes.length) toast(notes.join(' · ') + '.', 6000); return; }
  if (out.length === 1 && !src) { // 한 파일이면 바로 새 탭으로 보여 준다
    await app.openFiles([{ name: out[0].name, bytes: out[0].data, password: await app.engine.call<string>('docPassword', [d!.id]) }], true);
    toast('추출한 페이지를 새 탭으로 열었습니다. Ctrl+S로 저장하세요.' + note, note ? 6000 : undefined); return;
  }
  // 여러 PDF를 한꺼번에 나누면 이름이 겹칠 수 있다 (saveMany가 (2), (3)…을 붙인다)
  await saveMany(app, out, `${src?.length === 1 ? stem(src[0].name) : d && !src ? stem(d.name) : 'PDF'}_분할${out.length}개.zip`, 'pdf', note);
}

/** PDF 여러 개 합치기 → 새 탭. 순서를 바꿀 수 있다 */
export async function mergeFiles(app: App, src?: OpenedFile[]) {
  if (!src) src = await app.platform.pickPdfs(true);
  if (!src.length) return;
  if (src.length < 2) { toast('병합하려면 PDF 파일을 2개 이상 선택하세요.'); return; }
  const list = [...src];
  const ul = h('ol', { class: 'merge-list' });
  const draw = () => {
    ul.innerHTML = '';
    list.forEach((f, i) => ul.append(h('li', {}, h('span', { class: 'merge-name', title: f.path || f.name }, f.name),
      h('button', { class: 'tb sm', type: 'button', title: '위로', disabled: i === 0 ? '' : undefined, onclick: () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; draw(); } }, '↑'),
      h('button', { class: 'tb sm', type: 'button', title: '아래로', disabled: i === list.length - 1 ? '' : undefined, onclick: () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; draw(); } }, '↓'),
      h('button', { class: 'tb sm', type: 'button', title: '제거', onclick: () => { list.splice(i, 1); draw(); } }, icon('close')))));
  };
  draw();
  const sortBtn = h('button', { class: 'btn sm', type: 'button', onclick: () => { list.sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true })); draw(); } }, '이름순 정렬');
  const r = await dialog({ title: 'PDF 병합', body: h('div', { class: 'form' }, h('p', { class: 'hint' }, '표시된 순서대로 병합합니다.'), ul, sortBtn), buttons: [{ label: '취소', value: false }, { label: '병합', value: true, primary: true }] });
  if (!r?.value || list.length < 1) return;
  const docId = await app.engine.call<number>('createDoc');
  const b = busy('병합하는 중…');
  let at = 0, used = 0, first = '';
  try {
    for (const [i, f] of list.entries()) {
      b.set(`병합하는 중… ${i + 1}/${list.length}`);
      let pw = '', res: { keys?: number[]; error?: string };
      for (;;) {
        res = await app.engine.call<{ keys?: number[]; error?: string }>('importPdf', [docId, f.bytes, pw, at]).catch(() => ({ error: 'format' }));
        if (res.error !== 'password') break;
        b.done();
        const v = await promptBox('암호로 보호된 문서', `“${f.name}” 문서의 암호를 입력하세요.`, '', { type: 'password', ok: '확인', error: pw ? '암호가 올바르지 않습니다.' : undefined });
        b.show('병합하는 중…');
        if (v === null) break; pw = v;
      }
      if (res.keys) { at += res.keys.length; used++; first ||= f.name; } else if (res.error !== 'password') toast(`“${f.name}” 파일은 읽을 수 없어 제외했습니다.`);
    }
  } finally { b.done(); }
  if (!at) { app.engine.call('close', [docId]); return; }
  await app.addTab(docId, used > 1 ? `${stem(first)} 외 ${used - 1}개 병합.pdf` : `${stem(first)}_병합.pdf`, true);
  toast(`${used}개 문서, ${at}페이지를 병합했습니다. Ctrl+S로 저장하세요.`);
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
    h('option', { value: '96,0.6' }, '높은 압축 — 화면·이메일용 (96dpi)'),
    h('option', { value: '150,0.72', selected: '' }, '표준 압축 — 일반 용도 권장 (150dpi)'),
    h('option', { value: '220,0.82' }, '낮은 압축 — 인쇄용 (220dpi)')) as HTMLSelectElement;
  const target = h('input', { class: 'field num', type: 'number', min: '0.2', step: '0.5', value: '20', style: { width: '90px' } }) as HTMLInputElement;
  const byTarget = h('input', { type: 'radio', name: 'cmp-mode', value: 'target' }) as HTMLInputElement;
  const byLevel = h('input', { type: 'radio', name: 'cmp-mode', value: 'level', checked: '' }) as HTMLInputElement;
  const row = (radio: HTMLElement, label: string, ctl: HTMLElement) => h('label', { class: 'chk cmp-row' }, radio, ' ', h('span', {}, label), ctl);
  const body = h('div', { class: 'form' },
    row(byLevel, '압축 수준 선택', lvl),
    row(byTarget, '목표 용량', h('span', { class: 'cmp-target' }, target, ' MB 이하')),
    h('p', { class: 'hint' }, `현재 크기 ${mbStr(d.size || 0)}. 사진·스캔 이미지의 해상도를 낮춰 JPEG로 다시 저장합니다. 텍스트·선·표는 벡터로 유지되어 화질이 저하되지 않습니다. 현재 문서는 변경하지 않고 압축된 사본을 생성합니다.`));
  const sync = () => { lvl.disabled = !byLevel.checked; target.disabled = !byTarget.checked; };
  byLevel.addEventListener('change', sync); byTarget.addEventListener('change', sync);
  target.addEventListener('focus', () => { byTarget.checked = true; sync(); });
  lvl.addEventListener('focus', () => { byLevel.checked = true; sync(); });
  sync();
  const r = await dialog({ title: 'PDF 압축', body, buttons: [{ label: '취소', value: false }, { label: '압축', value: true, primary: true }], collect: () => byTarget.checked ? { mode: 'target', mb: parseFloat(target.value) } : { mode: 'level', lvl: lvl.value } });
  if (!r?.value) return;
  const opt = r.data as { mode: 'target'; mb: number } | { mode: 'level'; lvl: string };

  const b = busy('이미지를 압축하는 중…');
  const run = (dpi: number, q: number, tag = '') => app.engine.call<CompressRes>('compressCopy', [d.id, { dpi, quality: q }], { progress: (p: any) => b.set(`이미지를 압축하는 중…${tag} ${p.done}/${p.total}`) });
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
        const gain = res ? res.after - cur.after : Infinity;
        if (!res || cur.after < res.after) res = cur;
        if (cur.after <= limit) { res = cur; break; }
        if (gain < res.after * 0.02 && i > 1) break; // 더 낮춰도 거의 줄지 않으면 남은 단계는 건너뛴다
      }
      if (res.after > limit) targetNote = `목표 크기 ${opt.mb}MB에 도달하지 못했습니다. 최대로 압축한 결과입니다. (텍스트 위주의 페이지가 많으면 이미지 압축만으로는 크기가 더 줄어들지 않습니다)`;
    }
  } catch (e: any) { b.done(); toast('압축에 실패했습니다: ' + e.message); return; }
  b.done();

  // 비교 기준은 지금 파일 크기 (편집하지 않았다면 열 때의 원본 크기). 다시 저장만 해도 커지는 PDF가 있어 엔진의 before만 믿지 않는다
  const before = !d.dirty && d.size ? d.size : res.before;
  const mb = mbStr, pct = Math.round((1 - res.after / before) * 100);
  if (res.after >= before * 0.97) {
    await dialog({ title: 'PDF 압축', body: res.after > before
      ? `압축해도 파일 크기가 줄어들지 않습니다 (현재 ${mb(before)}, 압축 시 ${mb(res.after)}). 이미 최적화된 문서이므로 원본을 그대로 사용하세요.`
      : `압축할 이미지가 없습니다 (${mb(before)}). 이미지가 이미 작거나 텍스트 위주의 문서입니다.`, buttons: [{ label: '확인', value: true, primary: true }] });
    return;
  }
  const choice = await dialog({ title: 'PDF 압축', body: h('div', { class: 'form' }, h('p', { class: 'big-num' }, `${mb(before)} → ${mb(res.after)}`), h('p', {}, `크기가 ${pct}% 감소했습니다. 이미지 ${res.images}개를 다시 저장했습니다.`), targetNote ? h('p', { class: 'hint' }, targetNote) : null), buttons: [{ label: '닫기', value: 'close' }, { label: '새 탭으로 열기', value: 'tab' }, { label: '압축된 파일 저장…', value: 'save', primary: true }] });
  if (!choice || choice.value === 'close') return;
  const name = d.name.replace(/\.pdf$/i, '') + '_압축.pdf';
  if (choice.value === 'save') { const t = await app.platform.saveAs(name, res.bytes, 'pdf'); if (t) toast(`“${t.name}” 파일로 저장했습니다 (${mb(res.after)}).`); }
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
  const draw = () => { ul.innerHTML = ''; list.forEach((f, i) => ul.append(h('li', {}, h('span', { class: 'merge-name', title: f.path || f.name }, f.name), h('button', { class: 'tb sm', type: 'button', title: '제거', onclick: () => { list.splice(i, 1); draw(); } }, icon('close'))))); count.textContent = `${list.length}개 파일`; };
  const count = h('span', { class: 'hint' });
  const addBtn = h('button', { class: 'btn sm', type: 'button', onclick: async () => { const more = await app.platform.pickPdfs(true); for (const f of more) if (!list.some(x => x.path && x.path === f.path)) list.push(f); draw(); } }, icon('open'), 'PDF 추가…');
  const cb = (on: boolean) => h('input', { type: 'checkbox', checked: on ? '' : undefined }) as HTMLInputElement;
  const oCorrect = cb(true), oOrient = cb(true), oOcr = cb(true), oCompress = cb(false), oBlank = cb(false), oPw = cb(false);
  const blankLv = h('select', { class: 'field sm' }, ...BLANK_LEVELS.map(l => h('option', { value: l.id, selected: l.id === 'normal' ? '' : undefined }, l.label.split(' — ')[0])));
  const pwMode = h('select', { class: 'field sm' }, h('option', { value: 'set' }, '설정'), h('option', { value: 'remove' }, '해제')) as HTMLSelectElement;
  const pw = h('input', { class: 'field sm', type: 'password', placeholder: '새 암호', autocomplete: 'new-password', 'aria-label': '새 암호' }) as HTMLInputElement;
  pwMode.addEventListener('change', () => { pw.hidden = pwMode.value !== 'set'; });
  const mode = h('select', { class: 'field sm' }, h('option', { value: 'auto' }, '자동 (흑백 문서는 회색조 적용)'), h('option', { value: 'color' }, '선명한 컬러'), h('option', { value: 'gray' }, '회색조'), h('option', { value: 'bw' }, '흑백 문서'));
  const level = h('select', { class: 'field sm' }, h('option', { value: '96,0.6' }, '높음'), h('option', { value: '150,0.72', selected: '' }, '보통'), h('option', { value: '220,0.82' }, '낮음'));
  const P = app.platform, canFolder = !!(P.pickFolder && P.writeInFolder);
  const where = h('select', { class: 'field' }, ...(canFolder ? [h('option', { value: 'beside' }, '원본과 같은 폴더 (이름_처리.pdf)'), h('option', { value: 'folder' }, '폴더 지정')] : [h('option', { value: 'zip' }, 'ZIP 파일로 압축')]));
  const op = (box: HTMLInputElement, title: string, sub: string, extra?: Node) => h('label', { class: 'chk' }, box, h('span', {}, title, h('small', {}, sub)), extra || null);
  draw();
  const r = await dialog({ title: '일괄 처리', wide: true, body: h('div', { class: 'form' },
    h('div', { class: 'batch-files' }, ul, h('div', { class: 'batch-files-bar' }, count, addBtn)),
    h('div', { class: 'suggest' },
      op(oCorrect, '문서 보정', '스캔·사진 페이지만 적용: 원근·기울기·그림자·대비 보정, 워터마크·스캔 앱 로고 제거', mode),
      op(oOrient, '방향 자동 보정', '텍스트를 분석하여 회전되거나 뒤집힌 페이지의 방향을 보정합니다'),
      op(oOcr, '텍스트 인식 (OCR)', '텍스트가 없는 페이지에 검색·복사가 가능한 텍스트 레이어를 추가합니다'),
      op(oCompress, '압축', '사진·스캔 이미지의 해상도를 낮춰 다시 저장합니다', level),
      op(oBlank, '빈 페이지 삭제', '내용이 없는 페이지(스캔한 빈 뒷면 등)를 삭제합니다', blankLv),
      op(oPw, '문서 열기 암호', '모든 파일에 동일한 암호를 설정하거나, 설정된 암호를 해제합니다', h('span', { class: 'pw-opts' }, pwMode, pw))),
    h('label', { class: 'lbl' }, '저장 위치'), where,
    h('p', { class: 'hint' }, '원본 파일은 변경되지 않습니다. 텍스트로 구성된 페이지는 보정하지 않습니다.')),
    buttons: [{ label: '취소', value: false }, { label: '시작', value: true, primary: true }] });
  if (!r?.value || !list.length) return;
  const opts = { blank: oBlank.checked ? blankLv.value : '', pw: oPw.checked ? pwMode.value : '', password: pw.value, correct: oCorrect.checked, orient: oOrient.checked, ocr: oOcr.checked, compress: oCompress.checked, mode: mode.value as 'auto' | 'color' | 'gray' | 'bw', level: level.value.split(',').map(Number), where: where.value };
  if (opts.pw === 'set' && !opts.password) { toast('설정할 암호를 입력하세요.'); return; }
  if (!opts.correct && !opts.orient && !opts.ocr && !opts.compress && !opts.blank && !opts.pw) { toast('처리할 작업을 하나 이상 선택하세요.'); return; }
  let dir: string | null = null;
  if (opts.where === 'folder') { dir = await P.pickFolder!(); if (!dir) return; }
  const sc = await import('./scan/scan.ts'), ocr = await import('./editor/ocr.ts');
  const b = busy('준비하는 중…');
  let cancelled = false;
  document.querySelector('.busy-card')?.append(h('button', { class: 'btn sm', type: 'button', onclick: () => { cancelled = true; b.set('중지하는 중… (처리 중이던 파일은 저장하지 않습니다)'); } }, '중지'));
  const outs: { name: string; data: Uint8Array }[] = [], fails: string[] = [];
  let saved = 0, lastPath = '';
  try {
    for (const [fi, f] of list.entries()) {
      if (cancelled) break;
      const tag = `(${fi + 1}/${list.length}) ${f.name}`;
      b.set(`${tag} 여는 중…`);
      const id = await openTemp(app, f).catch(() => null); if (!id) { fails.push(f.name); continue; }
      try {
        const keys = await app.engine.call<number[]>('keys', [id]);
        const scanned: { index: number; key: number }[] = [];
        for (const [i, key] of keys.entries()) {
          if (cancelled) break;
          const pg = `${tag} · ${i + 1}/${keys.length}페이지`;
          // 텍스트가 있는 페이지(전자 문서, 이미 OCR된 스캔)는 이미지로 바꾸면 텍스트가 사라지므로 보정하지 않는다
          const text = await app.engine.call<boolean>('hasText', [id, i]);
          const raw = opts.correct || opts.orient ? await app.engine.call<{ data: Uint8ClampedArray; width: number; height: number } | null>('pageImage', [id, key]) : null;
          let c: HTMLCanvasElement | null = null;
          if (raw) { c = document.createElement('canvas'); c.width = raw.width; c.height = raw.height; c.getContext('2d')!.putImageData(new ImageData(raw.data as any, raw.width, raw.height), 0, 0); c = sc.toCanvas(c, 3000); }
          else if (opts.orient) { const rr: any = await app.engine.call('render', [id, i, 110 / 72, undefined, false, false]); c = document.createElement('canvas'); c.width = rr.width; c.height = rr.height; c.getContext('2d')!.drawImage(rr.bitmap, 0, 0); rr.bitmap.close(); }
          let deg: 0 | 90 | 180 | 270 = 0;
          if (opts.orient && c) { b.set(`${pg} 방향 확인 중…`); deg = await ocr.detectOrientation(c); }
          if (opts.correct && raw && c && !text) {
            b.set(`${pg} 보정 중…`);
            const big = sc.upscale(c);
            const m = opts.mode === 'auto' ? (sc.mostlyGray(big) ? 'gray' : 'color') : opts.mode;
            const out = sc.process(big, { quad: sc.detectQuad(big), mode: m, deskew: true, turn: deg, clean: true, mark: true });
            const bytes = new Uint8Array(await (await sc.toBlob(out, 'color')).arrayBuffer());
            await app.engine.call('replaceWithImage', [id, key, { bytes, kind: 'jpg', iw: out.width, ih: out.height }]);
          } else if (deg) await app.engine.call('rotatePage', [id, key, deg / 90]);
          if (opts.ocr && !text) scanned.push({ index: i, key });
        }
        if (cancelled) break; // 처리 중이던 파일은 반쯤 된 채로 저장하지 않는다
        if (opts.ocr && scanned.length) await ocr.ocrPages(app.engine, id, scanned, { progress: m => b.set(`${tag} · ${m}`), cancelled: () => cancelled });
        if (cancelled) break;
        if (opts.blank) { b.set(`${tag} 빈 페이지 검색 중…`); await dropBlankPages(app, id, opts.blank); }
        if (opts.pw === 'set') await app.engine.call('setPassword', [id, opts.password, '']);
        else if (opts.pw === 'remove') await app.engine.call('removePassword', [id]);
        b.set(`${tag} 저장하는 중…`);
        let data: Uint8Array;
        data = await app.engine.call<Uint8Array>('save', [id]);
        if (opts.compress) { // 압축 결과가 더 크면 압축하지 않은 쪽을 쓴다
          const z = (await app.engine.call<{ bytes: Uint8Array }>('compressCopy', [id, { dpi: opts.level[0], quality: opts.level[1] }], { progress: (p: any) => b.set(`${tag} 압축하는 중… ${p.done}/${p.total}`) })).bytes;
          if (z.length < data.length) data = z;
        }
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
  const msg = `${saved + outs.length}개 파일을 처리했습니다${cancelled ? ' (중간에 중지됨)' : ''}.${fails.length ? ` 처리에 실패한 파일: ${fails.join(', ')}` : ''}`;
  toast(msg, 6000, lastPath && P.reveal ? { label: '폴더 열기', run: () => P.reveal!(lastPath) } : undefined);
}

/* ───────────── 빈 페이지 찾기 ───────────── */
/** 빈 페이지로 볼 기준: 가장자리(4%)를 뺀 곳에서 바탕보다 뚜렷이 어두운 점의 비율 */
export const BLANK_LEVELS: { id: string; label: string; max: number }[] = [
  { id: 'strict', label: '엄격 — 내용이 거의 없는 페이지만', max: 0.0002 },
  { id: 'normal', label: '보통 — 먼지·얼룩·페이지 번호는 무시', max: 0.0012 },
  { id: 'loose', label: '느슨 — 짧은 텍스트 한 줄까지 무시', max: 0.004 },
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
  const b = busy('빈 페이지를 검색하는 중…');
  let stop = false;
  document.querySelector('.busy-card')?.append(h('button', { class: 'btn sm', type: 'button', onclick: () => { stop = true; } }, '중지'));
  let m: { ratio: number; thumb?: string }[];
  try { m = await measurePages(app, d.id, n, i => b.set(`빈 페이지를 검색하는 중… ${i + 1}/${n}`), () => stop); }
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
      const cb = h('input', { type: 'checkbox', checked: off.has(i) ? undefined : '', 'aria-label': `${i + 1}페이지 삭제` }) as HTMLInputElement;
      cb.addEventListener('change', () => { if (cb.checked) off.delete(i); else off.add(i); count(); });
      grid.append(h('label', { class: 'blank-item' }, h('img', { src: m[i].thumb || '', alt: `${i + 1}페이지` }), h('span', {}, cb, ` ${i + 1}페이지`)));
    }
    count();
  };
  const count = () => {
    const f = found(), c = chosen().length;
    info.textContent = !f.length ? '이 기준으로는 빈 페이지가 없습니다.' : c >= n ? '모든 페이지를 삭제할 수는 없습니다. 일부 페이지의 선택을 해제하세요.' : `${f.length}페이지를 찾았습니다. 선택한 ${c}페이지를 삭제합니다.`;
  };
  sel.addEventListener('change', () => { localStorage.setItem('airpdf.blankLevel', sel.value); draw(); });
  draw();
  const r = await dialog({ title: '빈 페이지 삭제', wide: true, body: h('div', { class: 'form' },
    h('label', { class: 'lbl' }, '기준'), sel, info, grid,
    h('p', { class: 'hint' }, '삭제 후에도 Ctrl+Z로 실행 취소할 수 있습니다.')),
    buttons: [{ label: '취소', value: false }, { label: '삭제', value: true, primary: true }] });
  if (!r?.value) return;
  const pick = chosen();
  if (!pick.length) { toast('삭제할 페이지가 없습니다.'); return; }
  if (pick.length >= n) { toast('모든 페이지를 삭제할 수는 없습니다.'); return; }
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
