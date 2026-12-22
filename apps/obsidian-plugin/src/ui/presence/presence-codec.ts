import type { PresenceSelection } from "@synch/sync-runtime";

export type PresencePeer = {
  presenceId: string;
  entryId: string;
  userId: string;
  displayName: string;
  path: string | null;
  selection: PresenceSelection;
};

export function presencePeerFromSelection(
  identity: {
    presenceId: string;
    entryId: string;
    userId: string;
    displayName: string;
  },
  selection: PresenceSelection,
  path: string | null,
): PresencePeer {
  return {
    presenceId: identity.presenceId,
    entryId: identity.entryId,
    userId: identity.userId,
    displayName: identity.displayName,
    path,
    selection,
  };
}

export function peersOnPath(
  roster: Iterable<PresencePeer>,
  path: string,
): PresencePeer[] {
  const matched: PresencePeer[] = [];
  for (const peer of roster) {
    if (peer.path === path) {
      matched.push(peer);
    }
  }
  return matched;
}

export function presencePeerLabel(
  peer: Pick<PresencePeer, "displayName">,
): string {
  const name = peer.displayName.trim();
  return name || "Anonymous";
}

const PRESENCE_SATURATION = 0.7;
const PRESENCE_LIGHTNESS = 0.45;
// Luminance threshold where contrast against #ffffff equals contrast against #000000:
// (1 + 0.05) / (L + 0.05) = (L + 0.05) / (0 + 0.05) => L = sqrt(1.05 * 0.05) - 0.05 ≈ 0.17912878
const WCAG_TEXT_CONTRAST_LUMINANCE_THRESHOLD = Math.sqrt(1.05 * 0.05) - 0.05;

export function colorForPresenceId(presenceId: string): string {
  return presenceColor(presenceId);
}

export function selectionColorForPresenceId(presenceId: string): string {
  return presenceColor(presenceId, 0.2);
}

export function labelTextColorForPresenceId(
  presenceId: string,
): "#ffffff" | "#000000" {
  const hue = presenceHue(presenceId);
  const [red, green, blue] = hslToSrgb(
    hue,
    PRESENCE_SATURATION,
    PRESENCE_LIGHTNESS,
  );
  const luminance = relativeLuminance(red, green, blue);
  return luminance <= WCAG_TEXT_CONTRAST_LUMINANCE_THRESHOLD
    ? "#ffffff"
    : "#000000";
}

function presenceHue(presenceId: string): number {
  let hash = 0;
  for (let index = 0; index < presenceId.length; index += 1) {
    hash = (hash * 31 + presenceId.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function presenceColor(presenceId: string, alpha?: number): string {
  const hue = presenceHue(presenceId);
  return alpha === undefined
    ? `hsl(${hue} 70% 45%)`
    : `hsl(${hue} 70% 45% / ${alpha})`;
}

function hslToSrgb(
  hue: number,
  saturation: number,
  lightness: number,
): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const hPrime = (((hue % 360) + 360) % 360) / 60;
  const secondary = chroma * (1 - Math.abs((hPrime % 2) - 1));
  let red = 0;
  let green = 0;
  let blue = 0;

  if (hPrime < 1) {
    red = chroma;
    green = secondary;
  } else if (hPrime < 2) {
    red = secondary;
    green = chroma;
  } else if (hPrime < 3) {
    green = chroma;
    blue = secondary;
  } else if (hPrime < 4) {
    green = secondary;
    blue = chroma;
  } else if (hPrime < 5) {
    red = secondary;
    blue = chroma;
  } else {
    red = chroma;
    blue = secondary;
  }

  const match = lightness - chroma / 2;
  return [red + match, green + match, blue + match];
}

function linearizeSrgbChannel(channel: number): number {
  return channel <= 0.04045
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(red: number, green: number, blue: number): number {
  return (
    0.2126 * linearizeSrgbChannel(red) +
    0.7152 * linearizeSrgbChannel(green) +
    0.0722 * linearizeSrgbChannel(blue)
  );
}
