// Lightweight ISO/IEC 18004 QR Code (Byte mode, ECC Level M, Versions 1-6) -> SVG.
// Zero external dependencies or CDN calls.

const VERSION_SPEC = [
  null,
  { size: 21, totalData: 16, eccPerBlock: 10, blocks: 1, align: [] },
  { size: 25, totalData: 28, eccPerBlock: 16, blocks: 1, align: [6, 18] },
  { size: 29, totalData: 44, eccPerBlock: 26, blocks: 1, align: [6, 22] },
  { size: 33, totalData: 64, eccPerBlock: 18, blocks: 2, align: [6, 26] },
  { size: 37, totalData: 86, eccPerBlock: 24, blocks: 2, align: [6, 30] },
  { size: 41, totalData: 108, eccPerBlock: 16, blocks: 4, align: [6, 34] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, eccLen) {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    for (let j = 0; j < eccLen; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function encodeCodewords(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = spec.totalData * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.totalData);
  for (let i = 0; i < bits.length / 8; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b];
    data[i] = val;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  for (let i = bits.length / 8; i < spec.totalData; i++) {
    data[i] = padBytes[padIdx++ & 1];
  }

  const blockSize = spec.totalData / spec.blocks;
  const dataBlocks = [];
  const eccBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = data.subarray(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(slice);
    eccBlocks.push(rsRemainder(slice, spec.eccPerBlock));
  }

  const out = [];
  for (let i = 0; i < blockSize; i++) {
    for (const blk of dataBlocks) out.push(blk[i]);
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const blk of eccBlocks) out.push(blk[i]);
  }
  return out;
}

function makeMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  return { modules, isFunc };
}

function setFunc(mat, r, c, dark) {
  mat.modules[r][c] = dark ? 1 : 0;
  mat.isFunc[r][c] = 1;
}

function drawFinder(mat, top, left) {
  const size = mat.modules.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setFunc(mat, r, c, inOuter && (onBorder || inCenter));
    }
  }
}

function drawAlignment(mat, cr, cc) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunc(mat, cr + dr, cc + dc, dist !== 1);
    }
  }
}

function drawFormatBits(mat, mask) {
  const size = mat.modules.length;
  const data = (0b00 << 3) | mask; // ECC Level M = 00
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i++) setFunc(mat, 8, i, (bits >>> (14 - i)) & 1);
  setFunc(mat, 8, 7, (bits >>> 8) & 1);
  setFunc(mat, 8, 8, (bits >>> 7) & 1);
  setFunc(mat, 7, 8, (bits >>> 6) & 1);
  for (let i = 9; i < 15; i++) setFunc(mat, 14 - i, 8, (bits >>> (14 - i)) & 1);

  for (let i = 0; i < 8; i++) setFunc(mat, 8, size - 1 - i, (bits >>> i) & 1);
  for (let i = 8; i < 15; i++) setFunc(mat, size - 15 + i, 8, (bits >>> i) & 1);
  setFunc(mat, size - 8, 8, 1); // Dark module
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penaltyScore(modules) {
  const n = modules.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === modules[r][c - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === modules[r - 1][c]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  return score;
}

export function buildQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let version = 1;
  while (version < VERSION_SPEC.length && bytes.length > VERSION_SPEC[version].totalData - 2) {
    version++;
  }
  if (version >= VERSION_SPEC.length) return null;

  const spec = VERSION_SPEC[version];
  const codewords = encodeCodewords(bytes, spec);
  const base = makeMatrix(spec.size);

  drawFinder(base, 0, 0);
  drawFinder(base, 0, spec.size - 7);
  drawFinder(base, spec.size - 7, 0);

  for (let i = 8; i < spec.size - 8; i++) {
    setFunc(base, 6, i, i % 2 === 0);
    setFunc(base, i, 6, i % 2 === 0);
  }
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (base.isFunc[r][c]) continue;
      drawAlignment(base, r, c);
    }
  }
  drawFormatBits(base, 0);

  let bitIdx = 0;
  for (let right = spec.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < spec.size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? spec.size - 1 - vert : vert;
        if (base.isFunc[r][c]) continue;
        const byteIdx = bitIdx >>> 3;
        const bit = byteIdx < codewords.length ? (codewords[byteIdx] >>> (7 - (bitIdx & 7))) & 1 : 0;
        base.modules[r][c] = bit;
        bitIdx++;
      }
    }
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask++) {
    const fn = MASK_FNS[mask];
    const cand = {
      modules: base.modules.map((row) => new Uint8Array(row)),
      isFunc: base.isFunc,
    };
    for (let r = 0; r < spec.size; r++) {
      for (let c = 0; c < spec.size; c++) {
        if (!cand.isFunc[r][c] && fn(r, c)) cand.modules[r][c] ^= 1;
      }
    }
    drawFormatBits(cand, mask);
    const sc = penaltyScore(cand.modules);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestModules = cand.modules;
    }
  }
  return bestModules;
}

export function renderQrSvg(text, { label = 'QR code', sizePx = 136 } = {}) {
  const modules = buildQrMatrix(text);
  if (!modules) return '';
  const n = modules.length;
  const quiet = 4;
  const vb = n + quiet * 2;
  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) path += `M${c + quiet},${r + quiet}h1v1h-1z`;
    }
  }
  const safeLabel = String(label).replaceAll('"', '&quot;');
  return `<svg class="onb-qr-svg" viewBox="0 0 ${vb} ${vb}" width="${sizePx}" height="${sizePx}" role="img" aria-label="${safeLabel}" shape-rendering="crispEdges"><rect width="${vb}" height="${vb}" fill="#FFFFFF" rx="2"/><path d="${path}" fill="#111116"/></svg>`;
}
