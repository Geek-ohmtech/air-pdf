// 바뀐 점(변경 내역): 앱에 들어 있는 기록(changelog.json)과 업데이트 안내(latest.json의 notes) 둘 다 다룬다
import log from '../changelog.json';
import { h } from './dom.ts';

export interface NoteEntry { version: string; date?: string; items: string[] }
export const CHANGELOG: NoteEntry[] = log as NoteEntry[];

/** '0.9.13' 꼴 버전 비교 (a<b → 음수) */
export function cmpVer(a: string, b: string) {
  const x = a.split('.').map(n => parseInt(n) || 0), y = b.split('.').map(n => parseInt(n) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}

/** latest.json notes 글을 버전별로 나눈다:
 *  ## 0.9.14 (2026-12-07)
 *  - 바뀐 점 …
 *  옛 형식(한 줄 글)이면 버전 하나짜리로 돌려준다 */
export function parseNotes(text: string, fallbackVersion: string): NoteEntry[] {
  const out: NoteEntry[] = []; let cur: NoteEntry | null = null;
  for (const raw of (text || '').split(/\r?\n/)) {
    const line = raw.trim(); if (!line) continue;
    const m = /^##\s*v?([\d.]+)\s*(?:\(([^)]*)\))?/.exec(line);
    if (m) { cur = { version: m[1], date: m[2], items: [] }; out.push(cur); continue; }
    if (!cur) { cur = { version: fallbackVersion, items: [] }; out.push(cur); }
    cur.items.push(line.replace(/^[-*•]\s*/, ''));
  }
  return out.filter(e => e.items.length);
}

/** from(제외) < 버전 ≤ to(포함) 인 것만, 새 버전부터 */
export function between(entries: NoteEntry[], from: string | null, to: string) {
  return entries.filter(e => cmpVer(e.version, to) <= 0 && (!from || cmpVer(e.version, from) > 0)).sort((a, b) => cmpVer(b.version, a.version));
}

export function notesView(entries: NoteEntry[]) {
  return h('div', { class: 'notes' }, ...entries.map(e => h('section', { class: 'notes-ver' },
    h('h3', {}, `버전 ${e.version}`, e.date ? h('span', { class: 'notes-date' }, e.date) : null),
    h('ul', {}, ...e.items.map(t => h('li', {}, t))))));
}
