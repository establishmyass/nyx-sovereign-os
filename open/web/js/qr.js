// Zero-dependency ISO 18004 QR Code SVG encoder (Byte mode, Level M, Versions 1-10).
// Pure DOM SVG generation (no innerHTML), ensuring TOTP secrets never touch third-party APIs.
const SVG_NS = 'http://www.w3.org/2000/svg';

const LEVEL_M = [
  [10, 1], [16, 1], [26, 1], [18, 2], [24, 2],
  [16, 4], [18, 4], [22, 4], [22, 5], [26, 5]
];

function rawModules(version) {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    bits -= (25 * align - 10) * align - 55;
    if (version >= 7) bits -= 36;
  }
  return bits;
}

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function reedSolomon(data, length) {
  const divisor = new Array(length).fill(0);
  divisor[length - 1] = 1;
  let root = 1;
  for (let i = 0; i < length; i += 1) {
    for (let j = 0; j < length; j += 1) {
      divisor[j] = gfMul(divisor[j] || 0, root) ^ (divisor[j + 1] || 0);
    }
    root = gfMul(root, 2);
  }
  const rest = new Array(length).fill(0);
  for (const byte of data) {
    const factor = byte ^ (rest.shift() || 0);
    rest.push(0);
    for (let i = 0; i < length; i += 1) {
      rest[i] = (rest[i] || 0) ^ gfMul(divisor[i] || 0, factor);
    }
  }
  return rest;
}

function alignmentPositions(version, size) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let at = size - 7; out.length < count; at -= step) {
    out.splice(1, 0, at);
  }
  return out;
}

function maskBit(id, x, y) {
  switch (id) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function penalty(dark) {
  const size = dark.length;
  let score = 0;
  let count = 0;
  const lines = [
    ...dark.map((row) => row.map((v) => (v ? '1' : '0')).join('')),
    ...dark.map((_, x) => dark.map((row) => (row[x] ? '1' : '0')).join(''))
  ];
  for (const line of lines) {
    for (const run of line.match(/0{5,}|1{5,}/g) || []) score += run.length - 2;
    for (let i = 0; i + 11 <= size; i += 1) {
      const part = line.slice(i, i + 11);
      if (part === '10111010000' || part === '00001011101') score += 40;
    }
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const v = dark[y][x];
      if (v) count += 1;
      if (x + 1 < size && y + 1 < size && v === dark[y][x + 1] && v === dark[y + 1][x] && v === dark[y + 1][x + 1]) {
        score += 3;
      }
    }
  }
  return score + Math.floor(Math.abs(count * 20 - size * size * 10) / (size * size)) * 10;
}

export function encodeQr(text) {
  const bytes = Array.from(new TextEncoder().encode(String(text || '')));
  const version = LEVEL_M.findIndex(([ecc, blocks], idx) => {
    const cap = Math.floor(rawModules(idx + 1) / 8) - ecc * blocks;
    return 4 + (idx + 1 < 10 ? 8 : 16) + bytes.length * 8 <= cap * 8;
  }) + 1;
  if (version <= 0) throw new Error('QR payload exceeds version 10 capacity');

  const [eccLen, blockCount] = LEVEL_M[version - 1];
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);

  const total = Math.floor(rawModules(version) / 8);
  const capBits = (total - eccLen * blockCount) * 8;
  push(0, Math.min(4, capBits - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capBits; pad ^= 0xec ^ 0x11) push(pad, 8);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  }

  const shortBlocks = blockCount - (total % blockCount);
  const shortLen = Math.floor(total / blockCount) - eccLen;
  const blocks = [];
  let at = 0;
  for (let i = 0; i < blockCount; i += 1) {
    const len = shortLen + (i < shortBlocks ? 0 : 1);
    const part = data.slice(at, at + len);
    at += len;
    blocks.push({ data: part, ecc: reedSolomon(part, eccLen) });
  }

  const codewords = [];
  for (let i = 0; i <= shortLen; i += 1) {
    for (const blk of blocks) {
      if (blk.data[i] !== undefined) codewords.push(blk.data[i]);
    }
  }
  for (let i = 0; i < eccLen; i += 1) {
    for (const blk of blocks) codewords.push(blk.ecc[i] || 0);
  }

  const size = version * 4 + 17;
  const dark = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, val) => {
    if (y < 0 || y >= size || x < 0 || x >= size) return;
    dark[y][x] = val;
    fixed[y][x] = true;
  };

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, ring !== 2 && ring !== 4);
      }
    }
  }
  const align = alignmentPositions(version, size);
  align.forEach((cx, i) => align.forEach((cy, j) => {
    const last = align.length - 1;
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }));

  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const info = (version << 12) | rest;
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      const v = ((info >>> i) & 1) === 1;
      set(a, b, v);
      set(b, a, v);
    }
  }

  const drawFormat = (id) => {
    let rest = id;
    for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const info = ((id << 10) | rest) ^ 0x5412;
    const bit = (i) => ((info >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i += 1) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);

  let idx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < size; v += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
        if (fixed[y][x] || idx >= codewords.length * 8) continue;
        dark[y][x] = (((codewords[idx >>> 3] || 0) >>> (7 - (idx & 7))) & 1) === 1;
        idx += 1;
      }
    }
  }

  const applyMask = (id) => {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (!fixed[y][x] && maskBit(id, x, y)) dark[y][x] = !dark[y][x];
      }
    }
  };
  let best = 0;
  let lowest = Infinity;
  for (let id = 0; id < 8; id += 1) {
    applyMask(id);
    drawFormat(id);
    const sc = penalty(dark);
    if (sc < lowest) {
      lowest = sc;
      best = id;
    }
    applyMask(id);
  }
  applyMask(best);
  drawFormat(best);
  return dark;
}

export function createQrElement(text, label = 'QR Code') {
  const dark = encodeQr(text);
  const size = dark.length + 8;
  const parts = [];
  for (let y = 0; y < dark.length; y += 1) {
    for (let x = 0; x < dark.length; x += 1) {
      if (dark[y][x]) parts.push(`M${x + 4} ${y + 4}h1v1h-1z`);
    }
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(size));
  bg.setAttribute('height', String(size));
  bg.setAttribute('fill', '#faf8f2');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', parts.join(''));
  path.setAttribute('fill', '#090d16');

  svg.append(bg, path);
  return svg;
}
