/**
 * Pure Zero-Dependency ISO/IEC 18004 QR Code Matrix & SVG Path Encoder.
 * - Byte mode (UTF-8), Error Correction Level M, Versions 1..14 (up to 362 UTF-8 bytes)
 * - Deterministic GF(256) Reed-Solomon error correction (polynomial 0x11D)
 * - Standard 8-mask penalty evaluation + BCH(15,5) format & BCH(18,6) version info
 * - Zero `dangerouslySetInnerHTML`, zero external dependencies
 */

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
}

export interface QrSvgPathData {
  readonly viewBoxSize: number;
  readonly quietZone: number;
  readonly pathData: string;
}

interface VersionSpecM {
  readonly version: number;
  readonly totalCodewords: number;
  readonly ecPerBlock: number;
  readonly group1Blocks: number;
  readonly group1Data: number;
  readonly group2Blocks: number;
  readonly group2Data: number;
  readonly alignmentCenters: readonly number[];
}

// ISO/IEC 18004 Table 9 & Annex E — Error Correction Level M, Versions 1..14
const VERSION_SPECS_M: readonly VersionSpecM[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 10, group1Blocks: 1, group1Data: 16, group2Blocks: 0, group2Data: 0, alignmentCenters: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 16, group1Blocks: 1, group1Data: 28, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 26, group1Blocks: 1, group1Data: 44, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 18, group1Blocks: 2, group1Data: 32, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 24, group1Blocks: 2, group1Data: 43, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 16, group1Blocks: 4, group1Data: 27, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 18, group1Blocks: 4, group1Data: 31, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 22, group1Blocks: 2, group1Data: 38, group2Blocks: 2, group2Data: 39, alignmentCenters: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 22, group1Blocks: 3, group1Data: 36, group2Blocks: 2, group2Data: 37, alignmentCenters: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 26, group1Blocks: 4, group1Data: 43, group2Blocks: 1, group2Data: 44, alignmentCenters: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecPerBlock: 30, group1Blocks: 1, group1Data: 50, group2Blocks: 4, group2Data: 51, alignmentCenters: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecPerBlock: 22, group1Blocks: 6, group1Data: 36, group2Blocks: 2, group2Data: 37, alignmentCenters: [6, 32, 58] },
  { version: 13, totalCodewords: 532, ecPerBlock: 22, group1Blocks: 8, group1Data: 37, group2Blocks: 1, group2Data: 38, alignmentCenters: [6, 34, 62] },
  { version: 14, totalCodewords: 581, ecPerBlock: 24, group1Blocks: 4, group1Data: 40, group2Blocks: 5, group2Data: 41, alignmentCenters: [6, 26, 46, 66] },
];

// GF(256) lookup tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) {
    return 0;
  }
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j]! ^ poly[j]!) & 0xff;
      next[j + 1] = (next[j + 1]! ^ gfMul(poly[j]!, root)) & 0xff;
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = (data[i]! ^ rem[0]!) & 0xff;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] = (rem[j]! ^ gfMul(gen[j + 1]!, factor)) & 0xff;
      }
    }
  }
  return rem;
}

function getDataCapacityBytes(spec: VersionSpecM): number {
  return spec.group1Blocks * spec.group1Data + spec.group2Blocks * spec.group2Data;
}

function selectVersion(byteLength: number): VersionSpecM {
  for (const spec of VERSION_SPECS_M) {
    const charCountBits = spec.version <= 9 ? 8 : 16;
    const maxDataBits = getDataCapacityBytes(spec) * 8;
    const neededBits = 4 + charCountBits + byteLength * 8;
    if (neededBits <= maxDataBits) {
      return spec;
    }
  }
  throw new Error('QR payload exceeds supported Version 14 capacity');
}

function appendBits(buffer: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i -= 1) {
    buffer.push((value >>> i) & 1);
  }
}

function buildDataCodewords(bytes: Uint8Array, spec: VersionSpecM): Uint8Array {
  const dataCapacity = getDataCapacityBytes(spec);
  const maxBits = dataCapacity * 8;
  const bits: number[] = [];

  // Mode indicator: Byte mode (0100)
  appendBits(bits, 0b0100, 4);
  // Character count indicator: 8 bits for V1..V9, 16 bits for V10..V14
  appendBits(bits, bytes.length, spec.version <= 9 ? 8 : 16);

  for (let i = 0; i < bytes.length; i += 1) {
    appendBits(bits, bytes[i]!, 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, maxBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(dataCapacity);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | (bits[i + b] ?? 0);
    }
    codewords[byteIdx] = val;
    byteIdx += 1;
  }

  // Pad alternating 0xEC, 0x11 codewords
  let padToggle = 0;
  while (byteIdx < dataCapacity) {
    codewords[byteIdx] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
    byteIdx += 1;
  }

  return codewords;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: VersionSpecM): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let b = 0; b < spec.group1Blocks; b += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.group1Data);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecPerBlock));
    offset += spec.group1Data;
  }
  for (let b = 0; b < spec.group2Blocks; b += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.group2Data);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecPerBlock));
    offset += spec.group2Data;
  }

  const result = new Uint8Array(spec.totalCodewords);
  let writeIdx = 0;
  const maxDataLen = Math.max(spec.group1Data, spec.group2Data);

  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      const blk = dataBlocks[b]!;
      if (i < blk.length) {
        result[writeIdx] = blk[i]!;
        writeIdx += 1;
      }
    }
  }

  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < ecBlocks.length; b += 1) {
      result[writeIdx] = ecBlocks[b]![i]!;
      writeIdx += 1;
    }
  }

  return result;
}

function createGrid<T>(size: number, fill: T): T[][] {
  return Array.from({ length: size }, () => Array.from({ length: size }, () => fill));
}

function setFunctionModule(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  dark: boolean,
): void {
  modules[row]![col] = dark;
  isFunction[row]![col] = true;
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  top: number,
  left: number,
): void {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) {
        continue;
      }
      const inOuterBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inInnerSquare = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const isSeparator = dr === -1 || dr === 7 || dc === -1 || dc === 7;
      setFunctionModule(modules, isFunction, r, c, !isSeparator && (inOuterBorder || inInnerSquare));
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunctionModule(modules, isFunction, centerRow + dr, centerCol + dc, dist !== 1);
    }
  }
}

function drawVersionInfo(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  version: number,
): void {
  if (version < 7) {
    return;
  }
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ (((rem >>> 11) & 1) * 0x1f25);
  }
  const bits = (version << 12) | rem;

  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) !== 0;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunctionModule(modules, isFunction, b, a, dark);
    setFunctionModule(modules, isFunction, a, b, dark);
  }
}

function computeFormatBitsM(mask: number): number {
  // Error Correction Level M format indicator is 0b00
  const data = (0b00 << 3) | (mask & 0b111);
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  mask: number,
): void {
  const bits = computeFormatBitsM(mask);

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i += 1) {
    setFunctionModule(modules, isFunction, i, 8, ((bits >>> i) & 1) !== 0);
  }
  setFunctionModule(modules, isFunction, 7, 8, ((bits >>> 6) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 8, ((bits >>> 7) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 7, ((bits >>> 8) & 1) !== 0);
  for (let i = 9; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, 8, 14 - i, ((bits >>> i) & 1) !== 0);
  }

  // Copy 2: top-right and bottom-left strips
  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(modules, isFunction, 8, size - 1 - i, ((bits >>> i) & 1) !== 0);
  }
  for (let i = 8; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, size - 15 + i, 8, ((bits >>> i) & 1) !== 0);
  }

  // Mandatory Dark Module at (size - 8, 8)
  setFunctionModule(modules, isFunction, size - 8, 8, true);
}

function drawCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  allCodewords: Uint8Array,
): void {
  let bitIdx = 0;
  const totalBits = allCodewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let vert = 0; vert < size; vert += 1) {
      const row = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        if (isFunction[row]![col]) {
          continue;
        }
        let dark = false;
        if (bitIdx < totalBits) {
          const byteVal = allCodewords[bitIdx >>> 3]!;
          dark = ((byteVal >>> (7 - (bitIdx & 7))) & 1) !== 0;
          bitIdx += 1;
        }
        modules[row]![col] = dark;
      }
    }
    upward = !upward;
  }
}

function shouldFlipMask(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): boolean[][] {
  const size = modules.length;
  const masked = createGrid(size, false);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const dark = modules[r]![c]!;
      masked[r]![c] = isFunction[r]![c]! ? dark : dark !== shouldFlipMask(mask, r, c);
    }
  }
  return masked;
}

function evaluatePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: Adjacent modules in row/column with same color (>= 5)
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const color = modules[r]![c]!;
      if (color === runColor) {
        runLen += 1;
        if (runLen === 5) {
          penalty += 3;
        } else if (runLen > 5) {
          penalty += 1;
        }
      } else {
        runColor = color;
        runLen = 1;
      }
    }
  }

  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const color = modules[r]![c]!;
      if (color === runColor) {
        runLen += 1;
        if (runLen === 5) {
          penalty += 3;
        } else if (runLen > 5) {
          penalty += 1;
        }
      } else {
        runColor = color;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r]![c]!;
      if (
        color === modules[r]![c + 1] &&
        color === modules[r + 1]![c] &&
        color === modules[r + 1]![c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns preceded or followed by 4 light modules
  const matchesFinderLike = (seq: readonly boolean[]): boolean => {
    const a =
      seq[0] && !seq[1] && seq[2] && seq[3] && seq[4] && !seq[5] && seq[6] &&
      !seq[7] && !seq[8] && !seq[9] && !seq[10];
    const b =
      !seq[0] && !seq[1] && !seq[2] && !seq[3] &&
      seq[4] && !seq[5] && seq[6] && seq[7] && seq[8] && !seq[9] && seq[10];
    return Boolean(a || b);
  };

  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c <= size - 11; c += 1) {
      const slice: boolean[] = [];
      for (let k = 0; k < 11; k += 1) {
        slice.push(modules[r]![c + k]!);
      }
      if (matchesFinderLike(slice)) {
        penalty += 40;
      }
    }
  }

  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r <= size - 11; r += 1) {
      const slice: boolean[] = [];
      for (let k = 0; k < 11; k += 1) {
        slice.push(modules[r + k]![c]!);
      }
      if (matchesFinderLike(slice)) {
        penalty += 40;
      }
    }
  }

  // Rule 4: Balance of dark modules vs 50%
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) {
        darkCount += 1;
      }
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

/**
 * Encodes UTF-8 text (e.g. `otpauth://totp/...`) into an ISO/IEC 18004 QR matrix (ECC Level M).
 */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersion(bytes.length);
  const size = 17 + 4 * spec.version;

  const dataCodewords = buildDataCodewords(bytes, spec);
  const allCodewords = interleaveBlocks(dataCodewords, spec);

  const baseModules = createGrid(size, false);
  const isFunction = createGrid(size, false);

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    const dark = i % 2 === 0;
    setFunctionModule(baseModules, isFunction, 6, i, dark);
    setFunctionModule(baseModules, isFunction, i, 6, dark);
  }

  // Finder patterns (3 corners)
  drawFinderPattern(baseModules, isFunction, size, 0, 0);
  drawFinderPattern(baseModules, isFunction, size, 0, size - 7);
  drawFinderPattern(baseModules, isFunction, size, size - 7, 0);

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const isCornerOverlap =
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0);
      if (!isCornerOverlap) {
        drawAlignmentPattern(baseModules, isFunction, centers[i]!, centers[j]!);
      }
    }
  }

  // Reserve format info (placeholder mask 0) & draw version info (V7+)
  drawFormatBits(baseModules, isFunction, size, 0);
  drawVersionInfo(baseModules, isFunction, size, spec.version);

  // Place interleaved data + EC codewords
  drawCodewords(baseModules, isFunction, size, allCodewords);

  // Evaluate all 8 standard masks and pick the lowest penalty
  let bestModules: boolean[][] | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(baseModules, isFunction, mask);
    const tmpFunc = createGrid(size, false);
    drawFormatBits(candidate, tmpFunc, size, mask);
    const score = evaluatePenalty(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    modules: bestModules!,
  };
}

/**
 * Converts a QR matrix into a single compact SVG `<path>` string with a mandatory 4-module quiet zone.
 */
export function renderQrSvgPath(matrix: QrMatrix, quietZone = 4): QrSvgPathData {
  const safeQuiet = Math.max(4, Math.trunc(quietZone));
  const parts: string[] = [];

  for (let r = 0; r < matrix.size; r += 1) {
    const row = matrix.modules[r]!;
    let c = 0;
    while (c < matrix.size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < matrix.size && row[c]) {
        c += 1;
      }
      const runLen = c - start;
      parts.push(`M${start + safeQuiet} ${r + safeQuiet}h${runLen}v1h-${runLen}z`);
    }
  }

  return {
    viewBoxSize: matrix.size + safeQuiet * 2,
    quietZone: safeQuiet,
    pathData: parts.join(''),
  };
}
