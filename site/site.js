// 스크롤하면 부드럽게 나타나기 + 상단 띠 그림자
(() => {
  // 첫 화면 내려받기 단추: Mac·Linux로 들어오면 그 운영체제 파일로
  const cta = document.querySelector('[data-os-cta]');
  const ua = navigator.userAgent, mobile = /iPhone|iPad|Android/.test(ua);
  const os = mobile ? '' : /Mac/.test(ua) ? 'mac' : /Linux|X11/.test(ua) && !/Android/.test(ua) ? 'linux' : '';
  if (cta && os && cta.dataset[os]) {
    cta.href = cta.dataset[os];
    cta.textContent = (os === 'mac' ? 'macOS' : 'Linux') + '용 무료 다운로드';
  }
  const els = document.querySelectorAll('.reveal');
  if (!('IntersectionObserver' in window)) { els.forEach(e => e.classList.add('in')); return; }
  const io = new IntersectionObserver(entries => {
    for (const en of entries) if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
  }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
  // 같은 줄에 있는 것들은 살짝씩 늦게
  let last = null, n = 0;
  els.forEach(e => {
    const p = e.parentElement; n = p === last ? n + 1 : 0; last = p;
    e.style.transitionDelay = Math.min(n, 4) * 70 + 'ms';
    io.observe(e);
  });
  const nav = document.querySelector('.gnav');
  const onScroll = () => nav && nav.classList.toggle('scrolled', scrollY > 8);
  addEventListener('scroll', onScroll, { passive: true }); onScroll();
})();
