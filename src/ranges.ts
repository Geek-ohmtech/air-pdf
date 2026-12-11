/** 페이지 범위 입력("1-3, 5, 8-") 해석. 문서 도구와 인쇄가 함께 쓴다 */

/** 범위 글을 낱개 조각으로: 전각 숫자·여러 줄표·물결은 '-'로, "1 - 3"처럼 띄어 쓴 범위는 붙인다 */
export function rangeParts(text: string) {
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
/** 인쇄 등: 범위 글 → 0부터 센 페이지 번호 (중복·범위 밖 제외, 오름차순). 형식이 틀리면 빈 배열 */
export function parsePageList(text: string, n: number): number[] {
  const groups = parseRanges(text, n);
  return groups ? [...new Set(groups.flat())].sort((a, b) => a - b) : [];
}
