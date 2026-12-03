export interface PreviewFrameSize {
  width: number;
  height: number;
}

export function samePreviewFrameSize(
  left: PreviewFrameSize | null,
  right: PreviewFrameSize | null,
  tolerance = 0.25,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return Math.abs(left.width - right.width) < tolerance
    && Math.abs(left.height - right.height) < tolerance;
}

export function fitPreviewFrame(
  availableWidth: number,
  availableHeight: number,
  aspectRatio: number,
): PreviewFrameSize | null {
  if (![availableWidth, availableHeight, aspectRatio].every(Number.isFinite)
    || availableWidth <= 0 || availableHeight <= 0 || aspectRatio <= 0) {
    return null;
  }

  const height = Math.min(availableHeight, availableWidth / aspectRatio);
  if (!Number.isFinite(height) || height <= 0) return null;
  return { width: height * aspectRatio, height };
}
