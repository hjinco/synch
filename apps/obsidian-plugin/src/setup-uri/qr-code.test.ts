/** @jest-environment jsdom */
import { describe, expect, it } from "bun:test";

import { encodeQrMatrix, renderQrCodeSvg } from "./qr-code";

describe("Local QR code encoder", () => {
  it("encodes short and realistic Setup URIs into valid square matrices with finder patterns", () => {
    const sample = `obsidian://synch-setup?v=1&payload=${"A".repeat(620)}`;
    const matrix = encodeQrMatrix(sample);

    expect(matrix.version).toBeGreaterThanOrEqual(17);
    expect(matrix.size).toBe(matrix.version * 4 + 17);
    expect(matrix.modules).toHaveLength(matrix.size * matrix.size);

    // Top-left 7x7 finder pattern outer ring and center 3x3 block must be dark.
    expect(matrix.modules[0]).toBe(true);
    expect(matrix.modules[3 * matrix.size + 3]).toBe(true);
    expect(matrix.modules[1 * matrix.size + 1]).toBe(false);
    // Dark module at (size - 8, 8).
    expect(matrix.modules[(matrix.size - 8) * matrix.size + 8]).toBe(true);
  });

  it("renders a crisp accessible inline SVG without external resources", () => {
    const container = document.createElement("div");
    (container as unknown as { empty: () => void }).empty = () => {
      container.replaceChildren();
    };

    const svg = renderQrCodeSvg(
      container,
      "obsidian://synch-setup?v=1&payload=testpayload",
      "Encrypted setup QR code",
    );

    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("role")).toBe("img");
    expect(svg?.getAttribute("aria-label")).toBe("Encrypted setup QR code");
    expect(svg?.querySelector("rect")?.getAttribute("fill")).toBe("#ffffff");
    expect(svg?.querySelector("path")?.getAttribute("d")?.length).toBeGreaterThan(20);
  });
});
