const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const ok = () => window.gsap && !reduced();

let particleInstance = null;

export async function initParticles(theme = 'light') {
  const el = document.getElementById('tsparticles');
  if (!el || !window.tsParticles) return;

  if (particleInstance && typeof particleInstance.destroy === 'function') {
    particleInstance.destroy();
    particleInstance = null;
  }

  const isDark = theme === 'dark';
  const colors = isDark
    ? ['#fb7185', '#fb923c', '#f472b6']
    : ['#e11d48', '#f97316', '#ec4899'];

  try {
    particleInstance = await window.tsParticles.load('tsparticles', {
      fullScreen: { enable: false },
      fpsLimit: 60,
      detectRetina: true,
      background: { color: { value: 'transparent' } },
      interactivity: {
        events: {
          onHover: { enable: !reduced(), mode: 'grab' },
          onClick: { enable: !reduced(), mode: 'push' },
          resize: true,
        },
        modes: {
          grab: { distance: 150, links: { opacity: isDark ? 0.38 : 0.25 } },
          push: { quantity: 2 },
        },
      },
      particles: {
        color: { value: colors },
        links: {
          color: isDark ? '#fb923c' : '#e11d48',
          distance: 145,
          enable: true,
          opacity: isDark ? 0.18 : 0.12,
          width: 1,
        },
        move: {
          enable: !reduced(),
          speed: 1.15,
          direction: 'none',
          random: true,
          straight: false,
          outModes: { default: 'out' },
        },
        number: {
          density: { enable: true, area: 950 },
          value: 46,
        },
        opacity: {
          value: isDark ? { min: 0.2, max: 0.45 } : { min: 0.16, max: 0.34 },
        },
        shape: { type: 'circle' },
        size: { value: { min: 1.8, max: 4.2 } },
      },
    });
  } catch (e) {
    // Non-fatal if tsParticles fails to load
  }
}

export function heroIntro() {
  if (!ok()) return;
  gsap.registerPlugin(ScrollTrigger);
  const h = document.querySelector('.hero h1');
  if (!h) return;
  h.innerHTML = h.textContent.split(' ').map((w) => `<span class="ln"><span class="w">${w}</span></span>`).join(' ');

  gsap.timeline({ defaults: { ease: 'power3.out' } })
    .from('nav > *', { y: -20, opacity: 0, stagger: 0.06, duration: 0.45, clearProps: 'all' })
    .from('.hero .w', { yPercent: 115, stagger: 0.06, duration: 0.75 }, '-=0.2')
    .from('.hero p', { y: 18, opacity: 0, duration: 0.55 }, '-=0.35')
    .from('.search', { y: 24, opacity: 0, scale: 0.97, duration: 0.55 }, '-=0.3')
    .from('.stats > div', { y: 18, opacity: 0, stagger: 0.08, duration: 0.45 }, '-=0.25');

  gsap.to('.blob', { x: 'random(-36,36)', y: 'random(-36,36)', duration: 6, repeat: -1, yoyo: true, ease: 'sine.inOut', stagger: 1 });
  gsap.to('.blob', { scrollTrigger: { trigger: '.hero', scrub: true, start: 'top top', end: 'bottom top' }, y: 100 });
}

export function scrollReveals() {
  if (!ok()) return;
  gsap.utils.toArray('.reveal').forEach((el) =>
    gsap.from(el, { scrollTrigger: { trigger: el, start: 'top 88%' }, y: 28, opacity: 0, duration: 0.6, ease: 'power3.out', clearProps: 'all' }));
  gsap.from('.how > div', { scrollTrigger: { trigger: '.how', start: 'top 85%' }, y: 36, opacity: 0, stagger: 0.12, duration: 0.65, ease: 'power3.out', clearProps: 'all' });
  gsap.from('.cta', { scrollTrigger: { trigger: '.cta', start: 'top 88%' }, scale: 0.94, opacity: 0, duration: 0.7, ease: 'back.out(1.4)', clearProps: 'all' });
}

export function animateCards() {
  if (!ok()) return;
  const items = document.querySelectorAll('#list > *');
  if (!items.length) return;
  gsap.from(items, { y: 22, opacity: 0, stagger: 0.05, duration: 0.45, ease: 'power2.out', clearProps: 'all' });
  window.ScrollTrigger && ScrollTrigger.refresh();
}

export function countUp(el, n) {
  if (!ok()) { el.textContent = Number(n || 0).toLocaleString(); return; }
  const o = { v: 0 };
  gsap.to(o, { v: Number(n || 0), duration: 1.2, ease: 'power2.out', onUpdate: () => (el.textContent = Math.round(o.v).toLocaleString()) });
}

export function openDialog(d) {
  if (ok()) gsap.killTweensOf(d);
  if (d.open && !d.matches(':modal')) d.close();
  if (!d.open) d.showModal();
  if (ok()) gsap.fromTo(d, { y: 30, opacity: 0, scale: 0.96 }, { y: 0, opacity: 1, scale: 1, duration: 0.35, ease: 'power3.out' });
}

export function closeDialog(d) {
  if (!d || !d.open) return;
  if (ok()) gsap.killTweensOf(d);
  if (!ok()) return d.close();
  gsap.to(d, { y: 16, opacity: 0, duration: 0.18, onComplete: () => { d.close(); gsap.set(d, { clearProps: 'all' }); } });
}

export function spin(el) {
  if (ok()) gsap.fromTo(el, { rotate: -180, scale: 0.6 }, { rotate: 0, scale: 1, duration: 0.45, ease: 'back.out(2)' });
}

export function toastIn(el) {
  if (!ok()) { el.style.opacity = 1; setTimeout(() => (el.style.opacity = 0), 2400); return; }
  gsap.killTweensOf(el);
  gsap.timeline().fromTo(el, { y: 18, opacity: 0 }, { y: 0, opacity: 1, duration: 0.25 }).to(el, { opacity: 0, y: 10, duration: 0.3, delay: 2.2 });
}

export function animateView(el) {
  if (!ok() || !el) return;
  gsap.fromTo(el, { y: 14, opacity: 0 }, { y: 0, opacity: 1, duration: 0.35, ease: 'power2.out', clearProps: 'all' });
}
