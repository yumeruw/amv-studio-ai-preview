import type { ProjectDocument } from './projectApi';

export type ProjectFormat = Pick<ProjectDocument, 'resolution' | 'fps'>;
export const orientations = ['landscape', 'portrait', 'square'] as const;
export type Orientation = typeof orientations[number];
export const projectSizes = [480, 720, 1080, 1440, 2160] as const;
export type ProjectSize = typeof projectSizes[number];

// Keep the familiar v2 landscape names. Explicit pixel pairs distinguish
// portrait and square documents without adding a second aspect-ratio field.
export function projectResolution(orientation: Orientation, size: ProjectSize) {
  if (orientation === 'landscape') return `${size}p`;
  const { width, height } = dimensions(orientation, size);
  return `${width}x${height}`;
}

function dimensions(orientation: Orientation, size: number) {
  const longEdge = size === 480 ? 854 : size * 16 / 9;
  if (orientation === 'portrait') return { width: size, height: longEdge };
  if (orientation === 'square') return { width: size, height: size };
  return { width: longEdge, height: size };
}

// Presets refer to the short edge regardless of orientation. In particular,
// 1080x1920 exported at 720p is 720x1280, not 405x720.
export function projectExportDimensions(resolution = '1080p', preset = 'project') {
  const pair = resolution.match(/^(\d+)\s*[x×:]\s*(\d+)$/);
  const width = Number(pair?.[1]);
  const height = Number(pair?.[2]);
  const explicit = width > 0 && height > 0;
  if (preset === 'project' && explicit) return { width, height };
  const size = Number.parseInt(preset === 'project' ? resolution : preset, 10) || 1080;
  const orientation = !explicit || width > height ? 'landscape' : width === height ? 'square' : 'portrait';
  return dimensions(orientation, size);
}
