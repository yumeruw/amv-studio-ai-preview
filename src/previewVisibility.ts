// Share one observer per scrolling surface, even for large media libraries.
type Listener = (visible: boolean) => void;
const pools = new WeakMap<Element, {
  observer: IntersectionObserver;
  listeners: Map<Element, Listener>;
}>();

export function observePreviewVisibility(element: HTMLElement, root: Element | null, listener: Listener) {
  if (!root) return;
  let pool = pools.get(root);
  if (!pool) {
    const listeners = new Map<Element, Listener>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting);
    }, { root, rootMargin: '120px' });
    pool = { observer, listeners };
    pools.set(root, pool);
  }
  const { observer, listeners } = pool;
  listeners.set(element, listener);
  observer.observe(element);
  return () => {
    // A media card can stop observing before React disposes its effect.
    if (listeners.get(element) !== listener) return;
    listeners.delete(element);
    observer.unobserve(element);
    if (listeners.size === 0) {
      observer.disconnect();
      pools.delete(root);
    }
  };
}
