'use client';

import { useLayoutEffect, useRef } from 'react';

/** A single decorative lens, measured against the existing actual selected item. */
export function HubNavLens({ selection }: { selection: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const lens = ref.current;
    const rail = lens?.parentElement;
    if (!lens || !rail) return;
    let motionFrame = 0;
    const position = () => {
      const active = rail.querySelector<HTMLElement>('[aria-current="page"]');
      if (!active) { lens.dataset.ready = 'false'; return; }
      // Measure relative to the scrolling rail, so mobile horizontal and desktop vertical layouts share one lens.
      const from = rail.getBoundingClientRect();
      const to = active.getBoundingClientRect();
      if (!to.width || !to.height) { lens.dataset.ready = 'false'; return; }
      lens.style.translate = `${to.left - from.left + rail.scrollLeft - rail.clientLeft}px ${to.top - from.top + rail.scrollTop - rail.clientTop}px`;
      lens.style.width = `${to.width}px`;
      lens.style.height = `${to.height}px`;
      lens.dataset.ready = 'true';
      if (lens.dataset.motion !== 'true' && !motionFrame) {
        motionFrame = requestAnimationFrame(() => {
          motionFrame = requestAnimationFrame(() => { lens.dataset.motion = 'true'; motionFrame = 0; });
        });
      }
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(rail);
    rail.querySelectorAll('.nav-item').forEach(item => observer.observe(item));
    return () => {
      observer.disconnect();
      if (motionFrame) cancelAnimationFrame(motionFrame);
    };
  }, [selection]);
  return <span ref={ref} className="hub-nav-lens" aria-hidden="true" />;
}
