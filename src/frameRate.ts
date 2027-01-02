import type { FrameTime } from './projectApi';

export interface FrameRateRatio {
  numerator: number;
  denominator: number;
}

// The project format stores fps as a JSON number. These aliases are normalized
// to exact rational rates in memory; arbitrary nearby rates are not accepted.
const FRAME_RATES: Array<{ aliases: number[]; ratio: FrameRateRatio }> = [
  { aliases: [23.976, 24_000 / 1_001], ratio: { numerator: 24_000, denominator: 1_001 } },
  { aliases: [24], ratio: { numerator: 24, denominator: 1 } },
  { aliases: [25], ratio: { numerator: 25, denominator: 1 } },
  { aliases: [29.97, 30_000 / 1_001], ratio: { numerator: 30_000, denominator: 1_001 } },
  { aliases: [30], ratio: { numerator: 30, denominator: 1 } },
  { aliases: [50], ratio: { numerator: 50, denominator: 1 } },
  { aliases: [59.94, 60_000 / 1_001], ratio: { numerator: 60_000, denominator: 1_001 } },
  { aliases: [60], ratio: { numerator: 60, denominator: 1 } },
  { aliases: [120], ratio: { numerator: 120, denominator: 1 } },
];

const RATE_MATCH_TOLERANCE = 1e-9;

/** Project documents keep the decimal alias. Frame calculations use the exact ratio. */
export const projectFpsChoices = FRAME_RATES.map(({ aliases }) => aliases[0]!);

export const projectFrameRate = (fps: number): FrameRateRatio => {
  if (!Number.isFinite(fps)) throw new Error('La cadence du projet est invalide.');
  const match = FRAME_RATES.find(({ aliases }) => aliases.some((alias) => Math.abs(fps - alias) <= RATE_MATCH_TOLERANCE));
  if (!match) throw new Error(`Cadence de projet non prise en charge : ${fps}.`);
  return match.ratio;
};

export const projectFrameDurationSeconds = (fps: number): number => {
  const rate = projectFrameRate(fps);
  return rate.denominator / rate.numerator;
};

export const projectFramesToSeconds = (frames: number, fps: number): number => {
  const rate = projectFrameRate(fps);
  return frames * rate.denominator / rate.numerator;
};

export const secondsToProjectFrames = (seconds: number, fps: number): number => {
  if (!Number.isFinite(seconds)) throw new Error('La position temporelle est invalide.');
  const rate = projectFrameRate(fps);
  const frames = Math.round(seconds * rate.numerator / rate.denominator);
  if (!Number.isSafeInteger(frames)) throw new Error('La position temporelle dépasse la précision prise en charge.');
  return frames;
};

/** Round a rational document time to the nearest project frame using integer arithmetic. */
export const frameTimeToProjectFrames = (time: FrameTime, fps: number): number => {
  if (!Number.isSafeInteger(time.value) || !Number.isSafeInteger(time.timebase_num)
    || !Number.isSafeInteger(time.timebase_den) || time.timebase_num <= 0 || time.timebase_den <= 0) {
    throw new Error('Base de temps du clip invalide.');
  }
  const rate = projectFrameRate(fps);
  const numerator = BigInt(time.value) * BigInt(time.timebase_num) * BigInt(rate.numerator);
  const denominator = BigInt(time.timebase_den) * BigInt(rate.denominator);
  let rounded = numerator / denominator;
  const remainder = numerator % denominator;
  const absoluteRemainder = remainder < 0n ? -remainder : remainder;
  if (numerator >= 0n && absoluteRemainder * 2n >= denominator) rounded += 1n;
  if (numerator < 0n && absoluteRemainder * 2n > denominator) rounded -= 1n;
  const result = Number(rounded);
  if (!Number.isSafeInteger(result)) throw new Error('La position temporelle dépasse la précision prise en charge.');
  return result;
};

export const projectFrameTime = (frames: number, fps: number): FrameTime => {
  if (!Number.isSafeInteger(frames)) throw new Error('La position temporelle dépasse la précision prise en charge.');
  const rate = projectFrameRate(fps);
  return { value: frames, timebase_num: rate.denominator, timebase_den: rate.numerator };
};
