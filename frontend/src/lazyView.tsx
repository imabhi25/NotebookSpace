import React, { ComponentType, useEffect, useState } from 'react';
import { useModalFocus } from './useModalFocus';

export interface LazyView<P> extends React.FC<P> {
  preload: () => Promise<void>;
}

const registry: Array<() => Promise<void>> = [];

function LoadError({ retry, onClose }: { retry: () => void; onClose?: () => void }) {
  const ref = useModalFocus<HTMLDivElement>(!!onClose, onClose);
  const content = <>
    <p role="alert">Could not load this view. Check your connection and try again. If this keeps happening, reload the page.</p>
    <button className="btn btn-primary" type="button" onClick={retry}>Try again</button>
    {onClose && <button className="btn btn-secondary" type="button" onClick={onClose}>Close</button>}
  </>;
  if (!onClose) return <div className="dashboard-empty-state">{content}</div>;
  return (
    <div className="modal-backdrop">
      <div ref={ref} role="dialog" aria-modal="true" aria-label="Loading failed" className="modal-content modal-content-sm">
        {content}
      </div>
    </div>
  );
}

// Loads a view's code on first render. Once the code is in, the view renders directly,
// so a preloaded view never flashes its fallback.
export function lazyView<P extends object>(
  load: () => Promise<ComponentType<P>>,
  fallback: React.ReactNode = null
): LazyView<P> {
  let Loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const loadOnce = () => {
    if (!pending) {
      pending = Promise.resolve().then(load).then((component) => {
        Loaded = component;
        return component;
      }).catch((error) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
  const View = ((props: P) => {
    // Always use the same component tree after loading. Switching from a lazy
    // wrapper to the bare component on a parent update would reset drafts.
    const [Component, setComponent] = useState<ComponentType<P> | null>(() => Loaded);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Component || failed) return;
      let active = true;
      void loadOnce().then(
        (component) => { if (active) setComponent(() => component); },
        () => { if (active) setFailed(true); },
      );
      return () => { active = false; };
    }, [Component, failed]);
    if (Component) return <Component {...props} />;
    if (failed) {
      const { onClose, isOpen } = props as { onClose?: () => void; isOpen?: boolean };
      return isOpen === false ? null : <LoadError retry={() => setFailed(false)} onClose={onClose} />;
    }
    return <>{fallback}</>;
  }) as LazyView<P>;
  View.preload = () => loadOnce().then(() => undefined);
  registry.push(View.preload);
  return View;
}

// Fetches every view registered so far. Views declared inside a lazy chunk register when that chunk loads.
export async function preloadViews(): Promise<void> {
  let seen = 0;
  while (seen < registry.length) {
    const batch = registry.slice(seen);
    seen = registry.length;
    await Promise.all(batch.map((preload) => preload()));
  }
}

export function preloadWhenIdle(view: { preload: () => Promise<void> }): void {
  if (typeof window === 'undefined') return;
  const run = () => {
    view.preload().catch(() => undefined);
  };
  if ('requestIdleCallback' in window) {
    (window as any).requestIdleCallback(run, { timeout: 2000 });
  } else {
    setTimeout(run, 600);
  }
}
