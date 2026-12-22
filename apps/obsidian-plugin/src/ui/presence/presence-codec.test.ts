import { describe, expect, it } from "bun:test";

import {
  colorForPresenceId,
  labelTextColorForPresenceId,
  peersOnPath,
  presencePeerFromSelection,
  presencePeerLabel,
} from "./presence-codec";

function hslToSrgb(
  hue: number,
  saturation: number,
  lightness: number,
): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const hPrime = hue / 60;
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

function relativeLuminance(red: number, green: number, blue: number): number {
  const linearize = (channel: number) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linearize(red) + 0.7152 * linearize(green) + 0.0722 * linearize(blue);
}

function contrastRatio(l1: number, l2: number): number {
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("presence codec", () => {
  it("labels peers by display name and falls back to Anonymous", () => {
    expect(
      presencePeerLabel(
        { displayName: "Ada" },
      ),
    ).toBe("Ada");
    expect(
      presencePeerLabel(
        { displayName: "  " },
      ),
    ).toBe("Anonymous");
  });

  it("matches roster entries by locally resolved path", () => {
    const peer = presencePeerFromSelection(
      {
        presenceId: "peer-1",
        entryId: "entry-1",
        userId: "ada",
        displayName: "Ada",
      },
      {
        anchor: { line: 3, ch: 0 },
        head: { line: 3, ch: 0 },
      },
      "Notes/a.md",
    );

    expect(peersOnPath([peer], "Notes/a.md")).toHaveLength(1);
    expect(peersOnPath([peer], "Notes/missing.md")).toHaveLength(0);
  });

  it("keeps a stable color per presence id", () => {
    expect(colorForPresenceId("peer-1")).toBe(colorForPresenceId("peer-1"));
    expect(colorForPresenceId("peer-1")).not.toBe(colorForPresenceId("peer-2"));
  });

  it("selects a WCAG 2.2 AA foreground text color (>= 4.5:1) across all 360 hues", () => {
    const presenceIdByHue = new Map<number, string>();
    for (let index = 0; presenceIdByHue.size < 360; index += 1) {
      const presenceId = `peer-${index}`;
      const match = /^hsl\((\d+) 70% 45%\)$/.exec(colorForPresenceId(presenceId));
      expect(match).not.toBeNull();
      const hue = Number(match![1]);
      if (!presenceIdByHue.has(hue)) {
        presenceIdByHue.set(hue, presenceId);
      }
    }

    let whiteCount = 0;
    let blackCount = 0;
    let minContrast = Number.POSITIVE_INFINITY;

    for (let hue = 0; hue < 360; hue += 1) {
      const presenceId = presenceIdByHue.get(hue)!;
      const textColor = labelTextColorForPresenceId(presenceId);
      expect(textColor === "#ffffff" || textColor === "#000000").toBe(true);
      if (textColor === "#ffffff") {
        whiteCount += 1;
      } else {
        blackCount += 1;
      }

      const [red, green, blue] = hslToSrgb(hue, 0.7, 0.45);
      const backgroundLuminance = relativeLuminance(red, green, blue);
      const foregroundLuminance = textColor === "#ffffff" ? 1 : 0;
      const ratio = contrastRatio(backgroundLuminance, foregroundLuminance);
      minContrast = Math.min(minContrast, ratio);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }

    expect(whiteCount).toBe(171);
    expect(blackCount).toBe(189);
    expect(minContrast).toBeGreaterThanOrEqual(4.59);

    expect(labelTextColorForPresenceId(presenceIdByHue.get(0)!)).toBe("#ffffff");
    expect(labelTextColorForPresenceId(presenceIdByHue.get(60)!)).toBe("#000000");
    expect(labelTextColorForPresenceId(presenceIdByHue.get(120)!)).toBe("#000000");
    expect(labelTextColorForPresenceId(presenceIdByHue.get(180)!)).toBe("#000000");
    expect(labelTextColorForPresenceId(presenceIdByHue.get(240)!)).toBe("#ffffff");
  });
});
