type Size = { width: number; height: number };

export function helpTipPosition(
  anchor: { left: number; top: number; bottom: number; width: number },
  tooltip: Size,
  viewport: Size,
) {
  const margin = 8;
  const gap = 6;
  const left = anchor.left + (anchor.width - tooltip.width) / 2;
  const above = anchor.top - tooltip.height - gap;
  const below = anchor.bottom + gap;
  return {
    left: Math.max(margin, Math.min(left, viewport.width - tooltip.width - margin)),
    top: above >= margin ? above : Math.max(margin, Math.min(below, viewport.height - tooltip.height - margin)),
  };
}
