/**
 * Self-contained ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level L,
 * Versions 1-40) with SVG rendering. Zero external dependencies or network requests.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const QUIET_ZONE_MODULES = 4;

// Error Correction Level L parameters per QR version (1-indexed, index 0 unused):
// [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCodewords, group2Blocks, group2DataCodewords]
const EC_L_TABLE: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [0, 0, 0, 0, 0, 0],
  [26, 7, 1, 19, 0, 0],
  [44, 10, 1, 34, 0, 0],
  [70, 15, 1, 55, 0, 0],
  [100, 20, 1, 80, 0, 0],
  [134, 26, 1, 108, 0, 0],
  [172, 18, 2, 68, 0, 0],
  [196, 20, 2, 78, 0, 0],
  [242, 24, 2, 97, 0, 0],
  [292, 30, 2, 116, 0, 0],
  [346, 18, 2, 68, 2, 69],
  [404, 20, 4, 81, 0, 0],
  [466, 24, 2, 92, 2, 93],
  [532, 26, 4, 107, 0, 0],
  [581, 30, 3, 115, 1, 116],
  [655, 22, 5, 87, 1, 88],
  [733, 24, 5, 98, 1, 99],
  [815, 28, 1, 107, 5, 108],
  [901, 30, 5, 120, 1, 121],
  [991, 28, 3, 113, 4, 114],
  [1085, 28, 3, 107, 5, 108],
  [1156, 28, 4, 116, 4, 117],
  [1258, 28, 2, 111, 7, 112],
  [1364, 30, 4, 121, 5, 122],
  [1474, 30, 6, 117, 4, 118],
  [1588, 26, 8, 106, 4, 107],
  [1706, 28, 10, 114, 2, 115],
  [1828, 30, 8, 122, 4, 123],
  [1921, 30, 3, 117, 10, 118],
  [2051, 30, 7, 116, 7, 117],
  [2185, 30, 5, 115, 10, 116],
  [2323, 30, 13, 115, 3, 116],
  [2465, 30, 17, 115, 0, 0],
  [2611, 30, 17, 115, 1, 116],
  [2761, 30, 13, 115, 6, 116],
  [2876, 30, 12, 121, 7, 122],
  [3034, 30, 6, 121, 14, 122],
  [3196, 30, 17, 122, 4, 123],
  [3362, 30, 4, 122, 18, 123],
  [3532, 30, 20, 117, 4, 118],
  [3706, 30, 19, 118, 6, 119],
];

// Alignment pattern center coordinates per version (1-indexed).
const ALIGNMENT_PATTERNS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
  [6, 28, 50, 72, 94],
  [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102],
  [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110],
  [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122],
  [6, 30, 54, 78, 102, 126],
  [6, 26, 52, 78, 104, 130],
  [6, 30, 56, 82, 108, 134],
  [6, 34, 60, 86, 112, 138],
  [6, 30, 58, 86, 114, 142],
  [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150],
  [6, 24, 50, 76, 102, 128, 154],
  [6, 28, 54, 80, 106, 132, 158],
  [6, 32, 58, 84, 110, 136, 162],
  [6, 26, 54, 82, 110, 138, 166],
  [6, 30, 58, 86, 114, 142, 170],
];

// Precomputed GF(256) exp/log tables with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let value = 1;
  for (let index = 0; index < 255; index += 1) {
    GF_EXP[index] = value;
    GF_LOG[value] = index;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let index = 255; index < 512; index += 1) {
    GF_EXP[index] = GF_EXP[index - 255] ?? 0;
  }
}

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[];
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const spec = EC_L_TABLE[version];
  if (!spec) {
    throw new Error("Input is too large to encode in a QR code.");
  }

  const dataCodewords = encodeDataCodewords(bytes, version, spec);
  const allCodewords = interleaveBlocks(dataCodewords, spec);
  const size = version * 4 + 17;

  const baseModules = Array.from({ length: size * size }, () => false);
  const isFunction = Array.from({ length: size * size }, () => false);

  placeFunctionPatterns(baseModules, isFunction, version, size);
  placeDataBits(baseModules, isFunction, size, allCodewords);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(baseModules, isFunction, size, mask);
    writeFormatInfo(candidate, size, mask);
    const penalty = computePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  writeFormatInfo(bestModules, size, bestMask);
  return { version, size, modules: bestModules };
}

export function renderQrCodeSvg(
  container: HTMLElement,
  text: string,
  ariaLabel: string,
): SVGSVGElement | null {
  const { size, modules } = encodeQrMatrix(text);
  const totalSize = size + QUIET_ZONE_MODULES * 2;
  const doc = container.ownerDocument;
  if (!doc || typeof doc.createElementNS !== "function") {
    container.empty();
    const fallback = container.createDiv({ cls: "synch-setup-qr-svg" });
    fallback.setAttribute("role", "img");
    fallback.setAttribute("aria-label", ariaLabel);
    fallback.setAttribute("data-qr-size", String(size));
    return null;
  }

  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${totalSize} ${totalSize}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", ariaLabel);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.classList.add("synch-setup-qr-svg");

  const bg = doc.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(totalSize));
  bg.setAttribute("height", String(totalSize));
  bg.setAttribute("fill", "#ffffff");
  svg.appendChild(bg);

  const pathParts: string[] = [];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (modules[row * size + col]) {
        pathParts.push(`M${col + QUIET_ZONE_MODULES},${row + QUIET_ZONE_MODULES}h1v1h-1z`);
      }
    }
  }

  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", pathParts.join(""));
  path.setAttribute("fill", "#0e0e10");
  svg.appendChild(path);

  container.empty();
  container.appendChild(svg);
  return svg;
}

function selectVersion(byteLength: number): number {
  for (let version = 1; version < EC_L_TABLE.length; version += 1) {
    const spec = EC_L_TABLE[version];
    if (!spec) continue;
    const totalDataCodewords = spec[2] * spec[3] + spec[4] * spec[5];
    const countBits = version < 10 ? 8 : 16;
    const requiredBits = 4 + countBits + byteLength * 8;
    if (requiredBits <= totalDataCodewords * 8) {
      return version;
    }
  }
  throw new Error("Input is too large to encode in a QR code.");
}

function encodeDataCodewords(
  bytes: Uint8Array,
  version: number,
  spec: readonly [number, number, number, number, number, number],
): Uint8Array {
  const totalDataCodewords = spec[2] * spec[3] + spec[4] * spec[5];
  const bits: number[] = [];

  const pushBits = (value: number, length: number): void => {
    for (let shift = length - 1; shift >= 0; shift -= 1) {
      bits.push((value >>> shift) & 1);
    }
  };

  // Byte mode indicator (0100) + character count.
  pushBits(0b0100, 4);
  pushBits(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) {
    pushBits(byte, 8);
  }

  // Terminator (up to 4 zero bits).
  const capacityBits = totalDataCodewords * 8;
  const terminatorLength = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminatorLength; i += 1) {
    bits.push(0);
  }

  // Pad to byte boundary.
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(totalDataCodewords);
  let byteIndex = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value << 1) | (bits[i + bit] ?? 0);
    }
    codewords[byteIndex] = value;
    byteIndex += 1;
  }

  // Pad remaining capacity with alternating 0xEC, 0x11.
  let padToggle = 0;
  while (byteIndex < totalDataCodewords) {
    codewords[byteIndex] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
    byteIndex += 1;
  }

  return codewords;
}

function interleaveBlocks(
  data: Uint8Array,
  spec: readonly [number, number, number, number, number, number],
): Uint8Array {
  const [totalCodewords, ecCount, g1Blocks, g1Data, g2Blocks, g2Data] = spec;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  const generator = rsGeneratorPoly(ecCount);

  let offset = 0;
  for (let i = 0; i < g1Blocks; i += 1) {
    const block = data.subarray(offset, offset + g1Data);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, generator));
    offset += g1Data;
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const block = data.subarray(offset, offset + g2Data);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, generator));
    offset += g2Data;
  }

  const result = new Uint8Array(totalCodewords);
  let out = 0;
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        result[out] = block[i] ?? 0;
        out += 1;
      }
    }
  }
  for (let i = 0; i < ecCount; i += 1) {
    for (const block of ecBlocks) {
      result[out] = block[i] ?? 0;
      out += 1;
    }
  }

  return result;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i] ?? 1;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j] ?? 0) ^ (poly[j] ?? 0);
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j] ?? 0, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, generator: Uint8Array): Uint8Array {
  const degree = generator.length - 1;
  const remainder = new Uint8Array(degree);
  for (const byte of data) {
    const factor = byte ^ (remainder[0] ?? 0);
    remainder.copyWithin(0, 1);
    remainder[degree - 1] = 0;
    for (let i = 0; i < degree; i += 1) {
      remainder[i] = (remainder[i] ?? 0) ^ gfMul(generator[i + 1] ?? 0, factor);
    }
  }
  return remainder;
}

function setFunctionModule(
  modules: boolean[],
  isFunction: boolean[],
  size: number,
  row: number,
  col: number,
  isDark: boolean,
): void {
  if (row < 0 || row >= size || col < 0 || col >= size) return;
  const index = row * size + col;
  modules[index] = isDark;
  isFunction[index] = true;
}

function placeFunctionPatterns(
  modules: boolean[],
  isFunction: boolean[],
  version: number,
  size: number,
): void {
  // Timing patterns.
  for (let i = 0; i < size; i += 1) {
    setFunctionModule(modules, isFunction, size, 6, i, i % 2 === 0);
    setFunctionModule(modules, isFunction, size, i, 6, i % 2 === 0);
  }

  // Finder patterns + separators.
  const placeFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const isDark = dist !== 2 && dist !== 4;
        setFunctionModule(modules, isFunction, size, top + dr, left + dc, isDark);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment patterns.
  const centers = ALIGNMENT_PATTERNS[version] ?? [];
  for (let rIdx = 0; rIdx < centers.length; rIdx += 1) {
    for (let cIdx = 0; cIdx < centers.length; cIdx += 1) {
      const isCorner =
        (rIdx === 0 && cIdx === 0) ||
        (rIdx === 0 && cIdx === centers.length - 1) ||
        (rIdx === centers.length - 1 && cIdx === 0);
      if (isCorner) continue;
      const cr = centers[rIdx] ?? 0;
      const cc = centers[cIdx] ?? 0;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const isDark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunctionModule(modules, isFunction, size, cr + dr, cc + dc, isDark);
        }
      }
    }
  }

  // Reserve format info areas + dark module.
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunctionModule(modules, isFunction, size, 8, i, false);
      setFunctionModule(modules, isFunction, size, i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(modules, isFunction, size, 8, size - 1 - i, false);
    setFunctionModule(modules, isFunction, size, size - 1 - i, 8, false);
  }
  setFunctionModule(modules, isFunction, size, size - 8, 8, true);

  // Version information for version >= 7.
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const isDark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunctionModule(modules, isFunction, size, a, b, isDark);
      setFunctionModule(modules, isFunction, size, b, a, isDark);
    }
  }
}

function placeDataBits(
  modules: boolean[],
  isFunction: boolean[],
  size: number,
  codewords: Uint8Array,
): void {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const row = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        const idx = row * size + col;
        if (!isFunction[idx]) {
          let isDark = false;
          if (bitIndex < totalBits) {
            const byte = codewords[bitIndex >>> 3] ?? 0;
            isDark = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0;
            bitIndex += 1;
          }
          modules[idx] = isDark;
        }
      }
    }
    upward = !upward;
  }
}

function applyMask(
  baseModules: boolean[],
  isFunction: boolean[],
  size: number,
  mask: number,
): boolean[] {
  const result = baseModules.slice();
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const idx = row * size + col;
      if (isFunction[idx]) continue;
      let invert = false;
      switch (mask) {
        case 0:
          invert = (row + col) % 2 === 0;
          break;
        case 1:
          invert = row % 2 === 0;
          break;
        case 2:
          invert = col % 3 === 0;
          break;
        case 3:
          invert = (row + col) % 3 === 0;
          break;
        case 4:
          invert = (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
          break;
        case 5:
          invert = ((row * col) % 2) + ((row * col) % 3) === 0;
          break;
        case 6:
          invert = (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
          break;
        case 7:
          invert = (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
          break;
      }
      if (invert) result[idx] = !result[idx];
    }
  }
  return result;
}

function writeFormatInfo(modules: boolean[], size: number, mask: number): void {
  // Error Correction Level L format bits = 01.
  const data = (0b01 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i += 1) {
    modules[i * size + 8] = ((bits >>> i) & 1) !== 0;
  }
  modules[7 * size + 8] = ((bits >>> 6) & 1) !== 0;
  modules[8 * size + 8] = ((bits >>> 7) & 1) !== 0;
  modules[8 * size + 7] = ((bits >>> 8) & 1) !== 0;
  for (let i = 9; i < 15; i += 1) {
    modules[8 * size + (14 - i)] = ((bits >>> i) & 1) !== 0;
  }

  for (let i = 0; i < 8; i += 1) {
    modules[8 * size + (size - 1 - i)] = ((bits >>> i) & 1) !== 0;
  }
  for (let i = 8; i < 15; i += 1) {
    modules[(size - 15 + i) * size + 8] = ((bits >>> i) & 1) !== 0;
  }
  modules[(size - 8) * size + 8] = true;
}

function computePenalty(modules: boolean[], size: number): number {
  let penalty = 0;

  // Rule 1: Adjacent modules in row/column in same color.
  for (let row = 0; row < size; row += 1) {
    let runColor = modules[row * size];
    let runLen = 1;
    for (let col = 1; col < size; col += 1) {
      const color = modules[row * size + col];
      if (color === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = color;
        runLen = 1;
      }
    }
  }
  for (let col = 0; col < size; col += 1) {
    let runColor = modules[col];
    let runLen = 1;
    for (let row = 1; row < size; row += 1) {
      const color = modules[row * size + col];
      if (color === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = color;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of same color.
  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const c = modules[row * size + col];
      if (
        c === modules[row * size + col + 1] &&
        c === modules[(row + 1) * size + col] &&
        c === modules[(row + 1) * size + col + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 4: Balance of dark and light modules.
  let darkCount = 0;
  for (const mod of modules) {
    if (mod) darkCount += 1;
  }
  const total = size * size;
  const deviation = Math.abs(darkCount * 20 - total * 10);
  const k = Math.floor(deviation / total);
  penalty += k * 10;

  return penalty;
}
