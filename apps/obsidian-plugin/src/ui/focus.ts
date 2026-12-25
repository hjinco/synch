export const FOCUS_KEY_ATTR = "data-synch-focus-key";

export interface PreserveFocusOptions {
  /** Selector for sibling row containers used when the previously focused key disappears. */
  rowSelector?: string;
  /** Ordered fallback selector(s) within container if neither exact key nor sibling row matches. */
  fallbackSelector?: string | readonly string[];
  /** Optional selector within container for a scrollable child whose scroll offset is also preserved. */
  scrollSelector?: string;
  /** Optional explicit focus key to focus after render (applied only when focus was inside container). */
  targetKey?: string | null;
}

const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "input:not([type='hidden']):not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "a[href]",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const SCREEN_ENTRY_HEADING_SELECTOR = [
  "h1[tabindex='-1']",
  "h2[tabindex='-1']",
  "[data-synch-focus-entry]",
].join(", ");

function isElementNode(value: unknown): value is HTMLElement {
  return (
    value !== null &&
    typeof value === "object" &&
    "nodeType" in value &&
    value.nodeType === 1
  );
}

function hasDomCapabilities(container: HTMLElement): boolean {
  return (
    Boolean(container.ownerDocument) &&
    typeof container.contains === "function" &&
    typeof container.closest === "function"
  );
}

function isDisabledElement(element: HTMLElement): boolean {
  if ("disabled" in element && Boolean((element as HTMLButtonElement).disabled)) {
    return true;
  }
  return element.getAttribute("aria-disabled") === "true";
}

function isNativelyFocusable(element: HTMLElement): boolean {
  if (isDisabledElement(element)) {
    return false;
  }
  const tag = element.tagName.toUpperCase();
  if (
    tag === "BUTTON" ||
    tag === "SELECT" ||
    tag === "TEXTAREA" ||
    tag === "SUMMARY"
  ) {
    return true;
  }
  if (tag === "INPUT") {
    return (element as HTMLInputElement).type !== "hidden";
  }
  if (tag === "A") {
    return element.hasAttribute("href");
  }
  return element.hasAttribute("tabindex");
}

function resolveFocusableTarget(element: HTMLElement | null): HTMLElement | null {
  if (!element || isDisabledElement(element)) {
    return null;
  }
  if (isNativelyFocusable(element)) {
    return element;
  }
  const nested = element.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
  if (nested && !isDisabledElement(nested)) {
    return nested;
  }
  return null;
}

function findByFocusKey(container: HTMLElement, key: string): HTMLElement | null {
  const elements = Array.from(container.querySelectorAll<HTMLElement>(`[${FOCUS_KEY_ATTR}]`));
  for (const element of elements) {
    if (element.getAttribute(FOCUS_KEY_ATTR) === key) {
      return element;
    }
  }
  return null;
}

function focusSafely(target: HTMLElement): boolean {
  if (typeof target.focus !== "function") {
    return false;
  }
  target.focus({ preventScroll: true });
  return true;
}

/**
 * Returns true when the active element of `container.ownerDocument` is inside `container`.
 * Always queries `ownerDocument.activeElement` so Obsidian pop-out Electron windows work.
 */
export function isFocusInside(container: HTMLElement | null | undefined): boolean {
  if (!container || !hasDomCapabilities(container)) {
    return false;
  }
  const active = container.ownerDocument.activeElement;
  if (!isElementNode(active) || active === container.ownerDocument.body) {
    return false;
  }
  return container.contains(active);
}

/**
 * Runs `renderFn` while preserving scroll position and restoring keyboard focus
 * when focus was already inside `container`.
 *
 * Never steals focus when `container.ownerDocument.activeElement` is outside `container`.
 */
export function withPreservedFocus(
  container: HTMLElement,
  renderFn: () => void,
  options?: PreserveFocusOptions,
): void {
  if (!hasDomCapabilities(container)) {
    renderFn();
    return;
  }

  const doc = container.ownerDocument;
  const active = doc.activeElement;
  const hadFocus =
    isElementNode(active) &&
    active !== doc.body &&
    container.contains(active);

  const containerScrollTop = container.scrollTop;
  const containerScrollLeft = container.scrollLeft;
  const prevScrollChild = options?.scrollSelector
    ? container.querySelector<HTMLElement>(options.scrollSelector)
    : null;
  const childScrollTop = prevScrollChild?.scrollTop ?? 0;
  const childScrollLeft = prevScrollChild?.scrollLeft ?? 0;

  let capturedKey: string | null = null;
  let capturedRowIndex = -1;

  if (hadFocus) {
    const keyedAncestor = active.closest<HTMLElement>(`[${FOCUS_KEY_ATTR}]`);
    if (keyedAncestor && container.contains(keyedAncestor)) {
      capturedKey = keyedAncestor.getAttribute(FOCUS_KEY_ATTR);
    }

    if (options?.rowSelector) {
      const activeRow = active.closest<HTMLElement>(options.rowSelector);
      if (activeRow && container.contains(activeRow)) {
        const rows = Array.from(container.querySelectorAll<HTMLElement>(options.rowSelector));
        capturedRowIndex = rows.indexOf(activeRow);
      }
    }
  }

  renderFn();

  const restoreScroll = (): void => {
    container.scrollTop = containerScrollTop;
    container.scrollLeft = containerScrollLeft;
    if (options?.scrollSelector && prevScrollChild) {
      const nextScrollChild = container.querySelector<HTMLElement>(options.scrollSelector);
      if (nextScrollChild) {
        nextScrollChild.scrollTop = childScrollTop;
        nextScrollChild.scrollLeft = childScrollLeft;
      }
    }
  };

  restoreScroll();

  if (!hadFocus) {
    return;
  }

  let nextTarget: HTMLElement | null = null;

  if (options?.targetKey) {
    nextTarget = resolveFocusableTarget(findByFocusKey(container, options.targetKey));
  }

  if (!nextTarget && capturedKey) {
    nextTarget = resolveFocusableTarget(findByFocusKey(container, capturedKey));
  }

  if (!nextTarget && capturedRowIndex >= 0 && options?.rowSelector) {
    const nextRows = Array.from(container.querySelectorAll<HTMLElement>(options.rowSelector));
    if (nextRows.length > 0) {
      const siblingRow = nextRows[Math.min(capturedRowIndex, nextRows.length - 1)] ?? null;
      nextTarget = resolveFocusableTarget(siblingRow);
    }
  }

  if (!nextTarget && options?.fallbackSelector) {
    const selectors: readonly string[] =
      typeof options.fallbackSelector === "string"
        ? [options.fallbackSelector]
        : options.fallbackSelector;
    for (const selector of selectors) {
      const candidate = container.querySelector<HTMLElement>(selector);
      const resolved = resolveFocusableTarget(candidate);
      if (resolved) {
        nextTarget = resolved;
        break;
      }
    }
  }

  if (nextTarget) {
    focusSafely(nextTarget);
    restoreScroll();
  }
}

/**
 * Moves focus to the primary entry point of a newly rendered screen:
 * prefers a programmatically focusable heading (`h1[tabindex="-1"]` / `h2[tabindex="-1"]`)
 * and falls back to the first enabled interactive control inside `container`.
 */
export function focusScreenEntry(container: HTMLElement): HTMLElement | null {
  if (!hasDomCapabilities(container)) {
    return null;
  }

  const heading = container.querySelector<HTMLElement>(SCREEN_ENTRY_HEADING_SELECTOR);
  const target =
    resolveFocusableTarget(heading) ??
    resolveFocusableTarget(container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR));

  if (!target) {
    return null;
  }

  focusSafely(target);
  return target;
}
