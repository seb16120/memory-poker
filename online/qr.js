// QR Model 2, version 4-L, byte mode and mask 0.
// Version 4-L holds an invitation URL in one block of 80 data and 20 parity bytes.
const size = 33;
const parityLength = 20;
const dataLength = 80;

function multiply(left, right) {
  let value = 0;
  for (let bit = 7; bit >= 0; bit--) {
    value = (value << 1) ^ ((value >>> 7) * 0x11d);
    value ^= ((right >>> bit) & 1) * left;
  }
  return value;
}

function codewords(bytes) {
  const bits = [];
  function append(value, width) {
    for (let bit = width - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1);
  }
  append(4, 4);
  append(bytes.length, 8);
  for (const byte of bytes) append(byte, 8);
  append(0, Math.min(4, dataLength * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  for (let padding = 0; data.length < dataLength; padding++) data.push(padding % 2 ? 0x11 : 0xec);

  const divisor = Array(parityLength).fill(0);
  divisor[parityLength - 1] = 1;
  let root = 1;
  for (let i = 0; i < parityLength; i++) {
    for (let j = 0; j < parityLength; j++) {
      divisor[j] = multiply(divisor[j], root) ^ (divisor[j + 1] ?? 0);
    }
    root = multiply(root, 2);
  }

  const parity = Array(parityLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ parity.shift();
    parity.push(0);
    for (let i = 0; i < parityLength; i++) parity[i] ^= multiply(divisor[i], factor);
  }
  return data.concat(parity);
}

export function inviteMatrix(url) {
  const bytes = new TextEncoder().encode(url);
  if (bytes.length > 78) throw new Error('Ce lien est trop long pour le QR code. Copie le lien d’invitation.');
  const words = codewords(bytes);
  const matrix = Array.from({ length: size }, () => Array(size).fill(null));
  function set(x, y, value) {
    if (x >= 0 && x < size && y >= 0 && y < size) matrix[y][x] = value;
  }

  for (let i = 0; i < size; i++) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }
  for (const [cx, cy] of [[3,3], [size - 4,3], [3,size - 4]]) {
    for (let y = -4; y <= 4; y++) {
      for (let x = -4; x <= 4; x++) {
        const d = Math.max(Math.abs(x), Math.abs(y));
        set(cx + x, cy + y, d !== 2 && d !== 4);
      }
    }
  }
  for (let y = -2; y <= 2; y++) {
    for (let x = -2; x <= 2; x++) set(26 + x, 26 + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  }

  const formatBit = i => Boolean((0x77c4 >>> i) & 1);
  for (let i = 0; i <= 5; i++) set(8, i, formatBit(i));
  set(8, 7, formatBit(6));
  set(8, 8, formatBit(7));
  set(7, 8, formatBit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, formatBit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, formatBit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, formatBit(i));
  set(8, size - 8, true);

  let bit = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upwards = ((right + 1) & 2) === 0;
    for (let position = 0; position < size; position++) {
      const y = upwards ? size - position - 1 : position;
      for (let x = right; x >= right - 1; x--) {
        if (matrix[y][x] !== null) continue;
        const dark = Boolean((words[bit >>> 3] ?? 0) & (128 >>> (bit & 7)));
        set(x, y, dark !== ((x + y) % 2 === 0));
        bit++;
      }
    }
  }
  return matrix;
}

export function renderQr(url) {
  const matrix = inviteMatrix(url);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '-4 -4 41 41');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code du lien d’invitation');
  svg.setAttribute('shape-rendering', 'crispEdges');
  const background = document.createElementNS(ns, 'rect');
  for (const [key, value] of Object.entries({x:-4,y:-4,width:41,height:41,fill:'#fff'})) {
    background.setAttribute(key, value);
  }
  const modules = document.createElementNS(ns, 'path');
  const mask = [];
  matrix.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) mask.push('M' + x + ' ' + y + 'h1v1h-1z');
  }));
  modules.setAttribute('d', mask.join(''));
  modules.setAttribute('fill', '#000');
  svg.append(background, modules);
  return svg;
}
