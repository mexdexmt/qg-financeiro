import { useEffect, useRef } from 'react';

const LERP_FACTOR = 0.085;
const SETTLE_THRESHOLD_PCT = 0.12;

/**
 * Minimalist interactive background layer (fixed behind main shell, pointer-events: none):
 * - Layer 1: subtle geometric dot-grid
 * - Layer 2: dual diffuse ambient radial halos (Light & Dark mode tokens)
 * - Layer 3: desktop fine-pointer cursor glow smoothly lerped via rAF CSS vars (--mouse-x, --mouse-y),
 *            automatically halting rAF once settled (0% idle CPU) and static on mobile / reduced motion.
 */
export function InteractiveBackground() {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    const finePointerMq = window.matchMedia('(pointer: fine)');
    const reducedMotionMq = window.matchMedia('(prefers-reduced-motion: reduce)');

    let rafId: number | null = null;
    const target = { x: 50, y: 30 };
    const current = { x: 50, y: 30 };

    const isInteractiveEnabled = () => finePointerMq.matches && !reducedMotionMq.matches;

    const stopRaf = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = () => {
      const dx = target.x - current.x;
      const dy = target.y - current.y;

      if (Math.abs(dx) < SETTLE_THRESHOLD_PCT && Math.abs(dy) < SETTLE_THRESHOLD_PCT) {
        current.x = target.x;
        current.y = target.y;
        el.style.setProperty('--mouse-x', `${current.x.toFixed(2)}%`);
        el.style.setProperty('--mouse-y', `${current.y.toFixed(2)}%`);
        rafId = null;
        return;
      }

      current.x += dx * LERP_FACTOR;
      current.y += dy * LERP_FACTOR;
      el.style.setProperty('--mouse-x', `${current.x.toFixed(2)}%`);
      el.style.setProperty('--mouse-y', `${current.y.toFixed(2)}%`);
      rafId = window.requestAnimationFrame(tick);
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || !isInteractiveEnabled()) {
        return;
      }
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      target.x = Math.max(0, Math.min(100, (event.clientX / vw) * 100));
      target.y = Math.max(0, Math.min(100, (event.clientY / vh) * 100));

      if (rafId === null) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const handleMediaChange = () => {
      if (!isInteractiveEnabled()) {
        stopRaf();
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    finePointerMq.addEventListener('change', handleMediaChange);
    reducedMotionMq.addEventListener('change', handleMediaChange);

    return () => {
      stopRaf();
      window.removeEventListener('pointermove', handlePointerMove);
      finePointerMq.removeEventListener('change', handleMediaChange);
      reducedMotionMq.removeEventListener('change', handleMediaChange);
    };
  }, []);

  return (
    <div ref={containerRef} aria-hidden="true" className="qg-interactive-bg">
      <div className="qg-bg-halos" />
      <div className="qg-bg-cursor-glow" />
      <div className="qg-bg-dot-grid" />
    </div>
  );
}
