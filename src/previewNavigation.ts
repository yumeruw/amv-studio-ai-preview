export interface PreviewNavigationState {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export interface PreviewViewportSize {
  width: number;
  height: number;
}

export interface PreviewPoint {
  x: number;
  y: number;
}

export const MIN_PREVIEW_ZOOM = 1;
export const MAX_PREVIEW_ZOOM = 8;
export const INITIAL_PREVIEW_NAVIGATION: PreviewNavigationState = {
  scale: MIN_PREVIEW_ZOOM,
  offsetX: 0,
  offsetY: 0,
};

export const clampPreviewNavigation = (
  navigation: PreviewNavigationState,
  viewport: PreviewViewportSize,
): PreviewNavigationState => {
  const scale = Number.isFinite(navigation.scale)
    ? Math.min(MAX_PREVIEW_ZOOM, Math.max(MIN_PREVIEW_ZOOM, navigation.scale))
    : MIN_PREVIEW_ZOOM;
  if (scale === MIN_PREVIEW_ZOOM) {
    return INITIAL_PREVIEW_NAVIGATION;
  }
  if (viewport.width <= 0 || viewport.height <= 0) {
    return {
      scale,
      offsetX: Number.isFinite(navigation.offsetX) ? navigation.offsetX : 0,
      offsetY: Number.isFinite(navigation.offsetY) ? navigation.offsetY : 0,
    };
  }

  const maxOffsetX = (viewport.width * (scale - 1)) / 2;
  const maxOffsetY = (viewport.height * (scale - 1)) / 2;
  const offsetX = Number.isFinite(navigation.offsetX) ? navigation.offsetX : 0;
  const offsetY = Number.isFinite(navigation.offsetY) ? navigation.offsetY : 0;

  return {
    scale,
    offsetX: Math.min(maxOffsetX, Math.max(-maxOffsetX, offsetX)),
    offsetY: Math.min(maxOffsetY, Math.max(-maxOffsetY, offsetY)),
  };
};

export const zoomPreviewAtPoint = (
  current: PreviewNavigationState,
  requestedScale: number,
  viewport: PreviewViewportSize,
  point: PreviewPoint,
): PreviewNavigationState => {
  if (viewport.width <= 0 || viewport.height <= 0 || !Number.isFinite(requestedScale)) {
    return current;
  }

  const boundedCurrent = clampPreviewNavigation(current, viewport);
  const nextScale = Math.min(MAX_PREVIEW_ZOOM, Math.max(MIN_PREVIEW_ZOOM, requestedScale));
  if (nextScale === MIN_PREVIEW_ZOOM) return INITIAL_PREVIEW_NAVIGATION;

  const pointX = Math.min(viewport.width, Math.max(0, point.x)) - viewport.width / 2;
  const pointY = Math.min(viewport.height, Math.max(0, point.y)) - viewport.height / 2;
  const ratio = nextScale / boundedCurrent.scale;

  return clampPreviewNavigation({
    scale: nextScale,
    offsetX: pointX - (pointX - boundedCurrent.offsetX) * ratio,
    offsetY: pointY - (pointY - boundedCurrent.offsetY) * ratio,
  }, viewport);
};

export const panPreviewBy = (
  current: PreviewNavigationState,
  deltaX: number,
  deltaY: number,
  viewport: PreviewViewportSize,
): PreviewNavigationState => {
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return current;
  return clampPreviewNavigation({
    ...current,
    offsetX: current.offsetX + deltaX,
    offsetY: current.offsetY + deltaY,
  }, viewport);
};

export const fitPreviewNavigation = (): PreviewNavigationState =>
  INITIAL_PREVIEW_NAVIGATION;

export const resetPreviewNavigation = (): PreviewNavigationState =>
  INITIAL_PREVIEW_NAVIGATION;
