// 스크롤하면 부드럽게 나타나기 + 상단 띠 그림자
(() => {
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
