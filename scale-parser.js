// scale-parser.js
// Mengubah data mentah timbangan menjadi berat. Tidak bergantung pada DOM maupun port serial.

/** Mengubah escape seperti \r, \n, \t, \x05 menjadi karakter aslinya. */
export function unescapeText(text) {
    return text.replace(/\\(?:x([0-9a-fA-F]{2})|([rnt\\]))/g, (_, hex, ch) =>
        hex ? String.fromCharCode(parseInt(hex, 16)) : { r: '\r', n: '\n', t: '\t', '\\': '\\' }[ch]);
}

/** Menampilkan karakter kontrol secara terlihat, misalnya <CR><LF>. */
export function showControlChars(text) {
    const names = { 2: 'STX', 3: 'ETX', 5: 'ENQ', 6: 'ACK', 10: 'LF', 13: 'CR' };
    return text.replace(/[\x00-\x1f\x7f-\xff]/g, c => {
        const code = c.charCodeAt(0);
        return `<${names[code] || code.toString(16).toUpperCase().padStart(2, '0')}>`;
    });
}

/** Satu byte menjadi satu karakter, sehingga tidak ada data yang hilang. */
export function bytesToText(bytes) {
    return Array.from(bytes, b => String.fromCharCode(b)).join('');
}

/**
 * Menggabungkan potongan data serial menjadi baris utuh.
 * Pemisah kosong = otomatis (CR, LF, atau ETX). Sisa data tanpa pemisah
 * dikirim setelah timbangan diam selama idleMs.
 */
export class LineSplitter {
    constructor(onLine, idleMs = 300) {
        this.onLine = onLine;
        this.idleMs = idleMs;
        this.delimiter = '';
        this.buffer = '';
        this.timer = null;
    }

    push(text) {
        clearTimeout(this.timer);
        const parts = (this.buffer + text).split(this.delimiter || /[\r\n\x03]/);
        this.buffer = parts.pop();
        parts.forEach(part => this.emit(part));
        if (this.buffer.length > 512) this.flush();
        if (this.buffer) this.timer = setTimeout(() => this.flush(), this.idleMs);
    }

    flush() {
        const rest = this.buffer;
        this.reset();
        this.emit(rest);
    }

    reset() {
        clearTimeout(this.timer);
        this.buffer = '';
    }

    emit(line) {
        // Buang apa pun sebelum STX, misalnya checksum dari paket sebelumnya
        const clean = line.slice(line.lastIndexOf('\x02') + 1).replace(/[\x00-\x1f\x7f]/g, '').trim();
        if (clean) this.onLine(clean);
    }
}

const UNITS = 'kg|mg|gr|g|lbs|lb|oz|ton|t|ons';

/**
 * Mengambil berat dari satu baris data.
 * @param {string} line
 * @param {Object} [options]
 * @param {boolean} [options.reverse] - Balik urutan karakter sebelum dibaca.
 * @param {string} [options.pattern] - Regex sendiri; grup pertama harus berisi angka.
 * @param {string} [options.decimal] - Tanda desimal: '.' atau ','.
 * @param {number} [options.divisor] - Pembagi, misalnya 1000 untuk mengubah 001250 menjadi 1.250.
 * @param {string} [options.unit] - Satuan tetap; kosong = ambil dari data, atau kg jika tidak ada.
 * @returns {{value: number, text: string, unit: string, stable: boolean|null}|null}
 * @throws {SyntaxError} Jika pattern bukan regex yang valid.
 */
export function parseWeight(line, { reverse = false, pattern = '', decimal = '.', divisor = 1, unit = '' } = {}) {
    if (reverse) line = [...line].reverse().join('');
    const dec = decimal === ',' ? ',' : '\\.';
    const thousand = decimal === ',' ? '\\.' : ',';
    let number, foundUnit;

    if (pattern) {
        const match = line.match(new RegExp(pattern, 'i'));
        if (!match) return null;
        number = match[1] ?? match[0];
        foundUnit = line.slice(match.index).match(new RegExp(`\\d\\s*(${UNITS})\\b`, 'i'))?.[1];
    } else {
        const regex = new RegExp(
            `([+-]?\\s*(?:\\d{1,3}(?:${thousand}\\d{3})+|\\d+)(?:${dec}\\d+)?)(?:\\s*(${UNITS})\\b)?`, 'gi');
        const found = [...line.matchAll(regex)];
        if (!found.length) return null;
        // Baris bisa berisi nomor ID, jadi utamakan angka bersatuan, lalu angka desimal, lalu yang terpanjang
        const best = found.find(m => m[2])
            || found.find(m => m[1].includes(decimal))
            || found.reduce((a, b) => (b[1].length > a[1].length ? b : a));
        [, number, foundUnit] = best;
    }

    number = number.replace(/\s/g, '').split(decimal === ',' ? '.' : ',').join('').replace(',', '.');
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(number)) return null;
    const safeDivisor = divisor > 0 ? divisor : 1;
    const decimals = (number.split('.')[1] || '').length + Math.max(0, Math.ceil(Math.log10(safeDivisor)));
    const value = Number(number) / safeDivisor;

    let stable = null;
    if (/\bST\b|^S S\b/.test(line)) stable = true;
    else if (/\bUS\b|^S D\b/.test(line)) stable = false;

    return { value, text: value.toFixed(Math.min(decimals, 10)), unit: unit || foundUnit?.toLowerCase() || 'kg', stable };
}

const evenOnes = b => {
    let ones = 0;
    for (; b; b >>= 1) ones += b & 1;
    return ones % 2 === 0;
};

/**
 * Menilai apakah data terlihat seperti keluaran timbangan.
 * Data 7 bit + parity punya panjang bit yang sama dengan 8N1, jadi parity-nya
 * bisa disimpulkan dari bit tertinggi saat port dibuka sebagai 8N1.
 * @returns {{score: number, dataBits: number, parity: string, stopBits: number, sample: string}|null}
 */
export function scoreSample(bytes, opened = { dataBits: 8, parity: 'none', stopBits: 1 }) {
    if (bytes.length < 6) return null;
    const share = test => bytes.filter(test).length / bytes.length;
    const readable = b => (b >= 0x20 && b < 0x7f) || [2, 3, 10, 13].includes(b);
    const choices = [{ ...opened, share: share(readable), mask: 0xff }];
    if (opened.dataBits === 8 && opened.parity === 'none') {
        const seven = (parity, stopBits, bitOk) =>
            ({ dataBits: 7, parity, stopBits, mask: 0x7f, share: share(b => bitOk(b) && readable(b & 0x7f)) });
        choices.push(
            seven('even', 1, evenOnes),
            seven('odd', 1, b => !evenOnes(b)),
            seven('none', 2, b => b > 0x7f));
    }
    const best = choices.reduce((a, b) => (b.share > a.share ? b : a));
    const sample = bytesToText(bytes.map(b => b & best.mask));
    const digits = (sample.match(/\d/g) || []).length / sample.length;
    if (best.share < 0.9 || digits < 0.1) return null;
    const score = best.share + Math.min(digits, 0.5) + (/[\r\n\x03]/.test(sample) ? 0.5 : 0);
    return { score, dataBits: best.dataBits, parity: best.parity, stopBits: best.stopBits, sample };
}
