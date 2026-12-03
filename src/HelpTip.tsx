import { useInterfaceText } from './LocaleProvider';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { helpTipPosition } from './helpTipPosition';

export default function HelpTip({ text }: { text: string }) {
  const ui = useInterfaceText();
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLSpanElement>(null);
  const leaveTimer = useRef<number>(undefined);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = !dismissed && (hovered || focused);

  const enter = () => {
    window.clearTimeout(leaveTimer.current);
    setHovered(true);
    setDismissed(false);
  };
  const leave = () => {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => setHovered(false), 150);
  };
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  useLayoutEffect(() => {
    const trigger = anchor.current;
    const tooltip = popup.current;
    if (!open || !trigger || !tooltip) return;
    let frame = 0;
    let inView = true;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      const { left, top } = helpTipPosition(rect, tooltip.getBoundingClientRect(), {
        width: clientWidth, height: clientHeight,
      });
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
      tooltip.style.visibility = inView ? 'visible' : 'hidden';
    };
    const schedule = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(place);
    };
    place();
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry?.isIntersecting ?? false;
      schedule();
    }, { threshold: 0 });
    observer.observe(trigger);
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !inView) return;
      event.stopPropagation();
      event.preventDefault();
      window.clearTimeout(leaveTimer.current);
      setHovered(false);
      setDismissed(true);
    };
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    window.addEventListener('keydown', dismiss, true);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('keydown', dismiss, true);
      tooltip.style.visibility = '';
    };
  }, [open, text]);

  return <>
    <span ref={anchor} className="analysis-help" tabIndex={0} aria-label={ui('help')} aria-describedby={id}
      onPointerEnter={enter} onPointerLeave={leave}
      onFocus={() => { setFocused(true); setDismissed(false); }} onBlur={() => setFocused(false)}>
      <span aria-hidden="true">?</span>
    </span>
    {createPortal(
      <span ref={popup} id={id} className="analysis-help-popover" role="tooltip" hidden={!open}
        onPointerEnter={enter} onPointerLeave={leave}>{text}</span>,
      document.body,
    )}
  </>;
}
