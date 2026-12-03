/** Correct sustained drift without flushing the decoder during playback. */
export const createMontageDriftTracker = (nominalRate: number) => {
  let outsideSince: number | undefined;
  let direction = 0;
  let rate = nominalRate;
  return (now: number, drift: number, stablePlayback: boolean): number => {
    if (!stablePlayback || !Number.isFinite(drift) || Math.abs(drift) <= 0.06 || Math.sign(drift) !== direction) {
      outsideSince = undefined;
      rate = nominalRate;
    }
    if (!stablePlayback || !Number.isFinite(drift) || Math.abs(drift) <= 0.12) {
      outsideSince = undefined;
      return rate;
    }
    if (outsideSince === undefined) {
      outsideSince = now;
      direction = Math.sign(drift);
    }
    if (now - outsideSince >= 500) rate = nominalRate * (1 - direction * 0.08);
    return rate;
  };
};

/** Observe a media play request without letting an obsolete promise stop a newer play intent. */
export const observeMontagePlayAttempt = (
  playRequest: Promise<void>,
  isCurrentOperation: () => boolean,
  shouldBePlaying: () => boolean,
  pause: () => void,
  onCurrentFailure: () => void,
): void => {
  void playRequest.then(
    () => {
      if (!shouldBePlaying()) pause();
    },
    () => {
      if (isCurrentOperation() && shouldBePlaying()) onCurrentFailure();
    },
  );
};
