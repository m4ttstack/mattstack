import type {
  CSSProperties,
  HTMLAttributes,
  ReactNode,
  RefObject,
} from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** The old CSS `transition-delay` before the card faded in, now a show timer:
    a quick pass-through hover shouldn't flash a card. Hiding stays immediate
    (no matching hide delay) — that half was never delayed either. */
export const TOOLTIP_SHOW_DELAY_MS = 150;

/** Clamped distance from the viewport edges, mirroring ContextMenu's own
    VIEWPORT_MARGIN: consumed in JS geometry, not a spacing token. */
const VIEWPORT_MARGIN = 8;

let keyboardLast = false;
let watchingInput = false;

/** Follows which of the keyboard and the pointer was used last. `:hover` can't
    tell: a resting pointer keeps it on while the arrow keys move. */
function watchInput(): void {
  if (watchingInput) return;
  watchingInput = true;
  const set = (keyboard: boolean) => () => {
    keyboardLast = keyboard;
  };
  window.addEventListener('keydown', set(true), true);
  window.addEventListener('pointermove', set(false), true);
  window.addEventListener('pointerdown', set(false), true);
}

/** Visible while the pointer is over `triggerRef`'s element (after
    `TOOLTIP_SHOW_DELAY_MS`), or — when `focusWithin` — focus sits anywhere
    inside it (IMMEDIATELY: a keyboard user tabbing onto the trigger isn't
    "passing through" the way a moving pointer is, so there is nothing here
    for a delay to protect against). Exit is always immediate, both paths.
    Listens on the DOM node directly rather than through React props, so a
    consumer's own `onMouseEnter`/`onFocus` on the trigger is never at risk of
    being clobbered. Also closes immediately on window scroll/resize: a
    position computed at a scroll offset that has since changed is wrong, and
    closing is simpler and safer than re-measuring mid-scroll.

    `active` flipping false→true must not resurrect a card left over from
    before it went false — StatusDot's `active` (`tip !== undefined`) can
    flip on a live poll while the pointer still rests on the dot, with no
    fresh mouseenter to re-arm anything. The `!active` branch explicitly
    hides rather than merely skipping listener setup, so `visible` never
    survives an inactive window.

    `focusHost` names an ancestor whose own focus reveals the card too, but
    only when the keyboard put it there: a menu focuses the row under the
    pointer by script, and that must not open a card per row passed. It waits
    the show delay, since focusing a row can scroll it into view and a scroll
    closes the card. */
export function useTooltipReveal(
  triggerRef: RefObject<HTMLElement | null>,
  {
    active,
    focusWithin,
    delay = TOOLTIP_SHOW_DELAY_MS,
    focusHost,
  }: {
    active: boolean;
    focusWithin: boolean;
    delay?: number;
    focusHost?: string;
  }
): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    const el = triggerRef.current;
    if (!el) return;

    let showTimer: ReturnType<typeof setTimeout> | null = null;
    const clearShowTimer = () => {
      if (showTimer !== null) {
        clearTimeout(showTimer);
        showTimer = null;
      }
    };
    const show = () => {
      clearShowTimer();
      showTimer = setTimeout(() => setVisible(true), delay);
    };
    const showNow = () => {
      clearShowTimer();
      setVisible(true);
    };
    const hide = () => {
      clearShowTimer();
      setVisible(false);
    };
    // focusin/focusout (not focus/blur) — the ones that bubble, so a single
    // listener on the trigger sees focus land on or leave any descendant.
    const onFocusIn = (e: FocusEvent) => {
      if (el.contains(e.target as Node)) showNow();
    };
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget as Node | null;
      if (!next || !el.contains(next)) hide();
    };

    const host = focusHost ? el.closest<HTMLElement>(focusHost) : null;
    const onHostFocus = () => {
      if (keyboardLast) show();
    };
    if (host) watchInput();

    host?.addEventListener('focus', onHostFocus);
    host?.addEventListener('blur', hide);
    el.addEventListener('mouseenter', show);
    el.addEventListener('mouseleave', hide);
    if (focusWithin) {
      el.addEventListener('focusin', onFocusIn);
      el.addEventListener('focusout', onFocusOut);
    }
    return () => {
      clearShowTimer();
      host?.removeEventListener('focus', onHostFocus);
      host?.removeEventListener('blur', hide);
      el.removeEventListener('mouseenter', show);
      el.removeEventListener('mouseleave', hide);
      if (focusWithin) {
        el.removeEventListener('focusin', onFocusIn);
        el.removeEventListener('focusout', onFocusOut);
      }
    };
  }, [triggerRef, active, focusWithin, delay, focusHost]);

  useEffect(() => {
    if (!visible) return;
    const close = () => setVisible(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [visible]);

  return visible;
}

/** Reads a trigger-scoped CSS custom property as resolved pixels. The card
    portals to `document.body`, OUTSIDE the trigger's subtree, so it cannot
    inherit a custom property the trigger carries on itself (`--sb-tooltip-gap`,
    `--sd-tooltip-gap`) the way it could when the two were DOM siblings. This
    measures the property off a throwaway CHILD of the trigger instead, where
    it's still in scope, and lets a real layout property (`height`) do the
    rem/em/px unit conversion rather than reimplementing it by parsing the
    custom property's raw string. */
function resolveGapPx(scopeEl: HTMLElement, varName: string): number {
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:absolute;visibility:hidden;pointer-events:none;width:0;';
  probe.style.height = `var(${varName})`;
  scopeEl.appendChild(probe);
  const px = Number.parseFloat(getComputedStyle(probe).height);
  scopeEl.removeChild(probe);
  return Number.isFinite(px) ? px : 0;
}

interface TooltipCardProps {
  triggerRef: RefObject<HTMLElement | null>;
  visible: boolean;
  /** The trigger-scoped gap custom property name, resolved via `resolveGapPx`. */
  gapVar: string;
  part: string;
  cardProps: HTMLAttributes<HTMLDivElement> & {
    className?: string;
    style?: CSSProperties;
  };
  children: ReactNode;
}

/** The hover card, portaled to `document.body` so no ancestor's `overflow`
    can clip it — a `position: fixed` descendant is STILL clipped by an
    overflow ancestor's paint clip (only leaving that subtree fixes it, a
    plain `position: fixed` is not enough). Renders NOTHING while hidden, not
    merely invisibly: an always-mounted hidden node is exactly what inflated
    an `overflow-x: auto` ancestor's `scrollHeight` under the old `::after`.
    `aria-hidden` and `data-part` are stamped in the tail, after `cardProps`,
    so neither is overridable — the card exposes nothing to AT by contract. */
export function TooltipCard({
  triggerRef,
  visible,
  gapVar,
  part,
  cardProps,
  children,
}: TooltipCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{
    left: number;
    top: number;
    arrowX: number;
    side: 'top' | 'bottom';
  } | null>(null);
  // Portal creation deferred to an effect, not computed during render — the
  // deck server does renderToStaticMarkup of OTHER components in this same
  // bundle, and `visible` starts false so this branch is unreached during any
  // SSR pass regardless, but the mount gate makes that a structural
  // guarantee rather than a fact about the initial state.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Renders once already visible (hidden, unclamped) so `cardRef` exists to
  // measure — same two-step shape as ContextMenu's own clamp.
  useLayoutEffect(() => {
    if (!visible) {
      setPos(null);
      return;
    }
    const trigger = triggerRef.current;
    const card = cardRef.current;
    if (!trigger || !card) return;
    const rect = trigger.getBoundingClientRect();
    const gap = resolveGapPx(trigger, gapVar);
    const width = card.offsetWidth;
    // Only the RIGHT edge is clamped (per contract) — `rect.left` wins
    // whenever the card already fits, so a trigger flush against the left
    // edge still gets a card flush against it too, not nudged in by a floor
    // margin nothing asked for.
    const left = Math.max(
      0,
      Math.min(rect.left, window.innerWidth - width - VIEWPORT_MARGIN)
    );
    // Exposed as --tooltip-arrow-x so app CSS can point an arrow at the
    // trigger's centre; the card itself stays left-aligned to the trigger.
    const arrowX = rect.left + rect.width / 2 - left;
    // Below, unless the card would leave the window there and fits above.
    const height = card.offsetHeight;
    const below = rect.bottom + gap;
    const above = rect.top - gap - height;
    const side =
      below + height > window.innerHeight - VIEWPORT_MARGIN &&
      above >= VIEWPORT_MARGIN
        ? 'top'
        : 'bottom';
    setPos({ left, top: side === 'top' ? above : below, arrowX, side });
  }, [visible, triggerRef, gapVar]);

  if (!mounted || !visible) return null;

  const trigger = triggerRef.current;
  const fallback = trigger?.getBoundingClientRect();
  const style: CSSProperties = pos
    ? ({
        ...cardProps.style,
        left: pos.left,
        top: pos.top,
        '--tooltip-arrow-x': `${pos.arrowX}px`,
      } as CSSProperties)
    : {
        ...cardProps.style,
        left: fallback?.left ?? 0,
        top: fallback?.bottom ?? 0,
        visibility: 'hidden',
      };

  return createPortal(
    <div
      {...cardProps}
      ref={cardRef}
      style={style}
      data-part={part}
      data-side={pos?.side}
      aria-hidden="true"
    >
      {children}
    </div>,
    document.body
  );
}
