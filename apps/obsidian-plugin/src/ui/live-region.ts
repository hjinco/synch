export type LiveRegionPoliteness = "polite" | "assertive";

export interface AnnounceOptions {
  /**
   * Re-announce even when the message matches the previous announcement on the
   * same politeness channel by clearing and re-inserting the text asynchronously.
   */
  repeat?: boolean;
}

const REPEAT_ANNOUNCEMENT_DELAY_MS = 50;

interface LiveRegionChannel {
  el: HTMLElement;
  lastMessage: string | null;
  timer: number | null;
}

/**
 * Mounts persistent, visually hidden ARIA live regions (`role="status"` and
 * `role="alert"`) on a host element outside containers cleared by `empty()`.
 *
 * Keeping the nodes mounted before text insertion satisfies WCAG 2.2 SC 4.1.3
 * (ARIA22 / ARIA19) across Electron, VoiceOver, NVDA, and JAWS without moving
 * keyboard focus.
 */
export class LiveRegionAnnouncer {
  private readonly channels: Record<LiveRegionPoliteness, LiveRegionChannel>;
  private destroyed = false;

  constructor(host: HTMLElement) {
    this.channels = {
      polite: createChannel(host, "polite"),
      assertive: createChannel(host, "assertive"),
    };
  }

  announce(
    message: string,
    politeness: LiveRegionPoliteness = "polite",
    options?: AnnounceOptions,
  ): void {
    if (this.destroyed) {
      return;
    }

    const text = message.trim();
    if (!text) {
      return;
    }

    const channel = this.channels[politeness];
    const isDuplicate = text === channel.lastMessage;
    if (isDuplicate && !options?.repeat) {
      return;
    }

    clearChannelTimer(channel);
    channel.lastMessage = text;

    if (isDuplicate && options?.repeat) {
      channel.el.setText("");
      channel.timer = window.setTimeout(() => {
        channel.timer = null;
        if (this.destroyed) {
          return;
        }
        channel.el.setText(text);
      }, REPEAT_ANNOUNCEMENT_DELAY_MS);
      return;
    }

    channel.el.setText(text);
  }

  polite(message: string, options?: AnnounceOptions): void {
    this.announce(message, "polite", options);
  }

  assertive(message: string, options?: AnnounceOptions): void {
    this.announce(message, "assertive", options);
  }

  clear(): void {
    for (const channel of Object.values(this.channels)) {
      clearChannelTimer(channel);
      channel.lastMessage = null;
      channel.el.setText("");
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const channel of Object.values(this.channels)) {
      clearChannelTimer(channel);
      channel.lastMessage = null;
      channel.el.remove();
    }
  }
}

function createChannel(
  host: HTMLElement,
  politeness: LiveRegionPoliteness,
): LiveRegionChannel {
  const el = host.createDiv({ cls: "synch-sr-only" });
  el.setAttribute("role", politeness === "assertive" ? "alert" : "status");
  el.setAttribute("aria-live", politeness);
  el.setAttribute("aria-atomic", "true");
  return {
    el,
    lastMessage: null,
    timer: null,
  };
}

function clearChannelTimer(channel: LiveRegionChannel): void {
  if (channel.timer !== null) {
    window.clearTimeout(channel.timer);
    channel.timer = null;
  }
}
