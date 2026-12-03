const nativeContextMenuSelector =
  'input:not([type="range"]):not([type="button"]):not([type="submit"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [data-native-context-menu]';

export const shouldSuppressBrowserContextMenu = (
  target: EventTarget | null,
  defaultPrevented: boolean,
): boolean => {
  if (defaultPrevented || typeof Element === 'undefined' || !(target instanceof Element)) {
    return false;
  }

  return !target.closest(nativeContextMenuSelector);
};

export const preventBrowserContextMenu = (
  event: Pick<MouseEvent, 'target' | 'defaultPrevented' | 'preventDefault'>,
) => {
  if (shouldSuppressBrowserContextMenu(event.target, event.defaultPrevented)) {
    event.preventDefault();
  }
};
