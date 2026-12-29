// scale-connection.js
import { LineSplitter, bytesToText, scoreSample } from './scale-parser.js';

export const DEFAULT_SERIAL = { baudRate: 57600, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' };
export const DETECT_BAUDS = [9600, 2400, 4800, 19200, 1200, 38400, 57600, 115200];

const PORT_KEY = 'lastUsedPort';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Kelas ScaleConnection menangani koneksi dan komunikasi dengan timbangan digital
 * melalui Web Serial API.
 */
class ScaleConnection {
    /**
     * @param {number|Object} [options] - Baud rate, atau pengaturan serial (lihat DEFAULT_SERIAL).
     */
    constructor(options = {}) {
        this.serialOptions = { ...DEFAULT_SERIAL, ...(typeof options === 'number' ? { baudRate: options } : options) };
        this.port = null;
        this.reader = null;
        this.readLoop = null;
        this.keepReading = false;
        this.isConnected = false;
        this.splitter = new LineSplitter(() => {});
    }

    /**
     * Mencari port yang sudah diizinkan, atau meminta pengguna memilih port.
     * @param {Object} [options]
     * @param {boolean} [options.allowPrompt=true] - Izinkan dialog pemilihan port. Chrome hanya
     *   mengizinkan dialog ini setelah klik pengguna, jadi gunakan false untuk koneksi otomatis.
     * @param {boolean} [options.forcePrompt=false] - Selalu tampilkan dialog, untuk mengganti port.
     * @returns {Promise<SerialPort|null>}
     */
    async selectPort({ allowPrompt = true, forcePrompt = false } = {}) {
        if (!navigator.serial) {
            throw new Error('Web Serial tidak tersedia. Gunakan Chrome/Edge lewat http://localhost atau HTTPS');
        }
        if (this.port && !forcePrompt) return this.port;

        const saved = JSON.parse(localStorage.getItem(PORT_KEY));
        if (saved && !forcePrompt) {
            const ports = await navigator.serial.getPorts();
            this.port = ports.find(p => {
                const info = p.getInfo();
                return info.usbVendorId === saved.usbVendorId && info.usbProductId === saved.usbProductId;
            }) || null;
        }
        if (forcePrompt || (!this.port && allowPrompt)) {
            this.port = await navigator.serial.requestPort();
            const { usbVendorId, usbProductId } = this.port.getInfo();
            localStorage.setItem(PORT_KEY, JSON.stringify({ usbVendorId, usbProductId }));
        }
        return this.port;
    }

    /**
     * Menghubungkan ke timbangan. Opsi sama dengan selectPort().
     * @returns {Promise<Object|null>} Informasi port, atau null jika belum ada port yang diizinkan.
     */
    async connect(options) {
        if (this.isConnected) return this.getPortInfo();
        const port = await this.selectPort(options);
        if (!port) return null;
        await port.open(this.serialOptions);
        this.isConnected = true;
        try {
            // Sebagian timbangan dan konverter baru mengirim data jika DTR/RTS aktif
            await port.setSignals({ dataTerminalReady: true, requestToSend: true });
        } catch (error) {
            console.warn('DTR/RTS tidak bisa diaktifkan:', error);
        }
        return port.getInfo();
    }

    /**
     * Memulai pembacaan. Selesai saat koneksi ditutup atau kabel dicabut.
     * @param {function(string)} onLine - Dipanggil untuk setiap baris data yang utuh.
     * @param {Object} [handlers]
     * @param {function(Uint8Array)} [handlers.onRaw] - Dipanggil untuk setiap potongan data mentah.
     * @param {function(Error)} [handlers.onError] - Dipanggil saat ada error pembacaan.
     */
    startReading(onLine, { onRaw, onError } = {}) {
        this.splitter.reset();
        this.splitter.onLine = onLine;
        this.readLoop = this.readBytes(bytes => {
            onRaw?.(bytes);
            this.splitter.push(bytesToText(bytes));
        }, onError);
        return this.readLoop;
    }

    async readBytes(onBytes, onError) {
        this.keepReading = true;
        // Setelah error parity/framing, port.readable berisi stream baru dan pembacaan bisa dilanjutkan
        while (this.keepReading && this.port?.readable) {
            const reader = this.port.readable.getReader();
            this.reader = reader;
            try {
                while (this.keepReading) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    onBytes(value);
                }
            } catch (error) {
                onError?.(error);
                await delay(50);
            } finally {
                this.reader = null;
                reader.releaseLock();
            }
        }
    }

    /** Mengirim teks perintah ke timbangan. */
    async send(text) {
        const writer = this.port.writable.getWriter();
        try {
            await writer.write(Uint8Array.from(text, c => c.charCodeAt(0) & 0xff));
        } finally {
            writer.releaseLock();
        }
    }

    /** Menutup koneksi. Port tetap diingat untuk koneksi berikutnya. */
    async close() {
        this.keepReading = false;
        this.splitter.reset();
        try {
            await this.reader?.cancel();
        } catch (error) {
            console.warn('Reader gagal dibatalkan:', error);
        }
        // Port baru bisa ditutup setelah loop pembacaan melepas reader
        await this.readLoop;
        this.readLoop = null;
        if (this.isConnected) {
            this.isConnected = false;
            try {
                await this.port.close();
            } catch (error) {
                console.warn('Port gagal ditutup:', error);
            }
        }
    }

    /**
     * Mencoba berbagai baud rate dan parity sampai data terbaca sebagai teks berisi angka.
     * Port harus sudah dipilih dan dalam keadaan tertutup.
     * @param {Object} [options]
     * @param {string} [options.command] - Perintah minta data, untuk timbangan yang tidak mengirim sendiri.
     * @param {number} [options.sampleMs] - Lama mendengarkan untuk setiap pengaturan.
     * @param {function(string)} [options.onProgress]
     * @returns {Promise<{settings: Object|null, sample: string, bytesSeen: number}>}
     */
    async detect({ command = '', sampleMs = 1500, onProgress } = {}) {
        const original = this.serialOptions;
        const eight = { dataBits: 8, parity: 'none', stopBits: 1 };
        const rounds = [[eight], [{ ...eight, parity: 'even' }, { ...eight, parity: 'odd' }]];
        // Timbangan 7 bit bisa menolak perintah yang dikirim sebagai 8N1
        if (command) rounds[1].unshift({ ...eight, dataBits: 7, parity: 'even' }, { ...eight, dataBits: 7, parity: 'odd' });
        let bytesSeen = 0;
        let opened = false;
        let openError = null;

        try {
            for (const formats of rounds) {
                let best = null;
                for (const format of formats) {
                    for (const baudRate of DETECT_BAUDS) {
                        this.serialOptions = { ...DEFAULT_SERIAL, ...format, baudRate };
                        onProgress?.(describeSerial(this.serialOptions));
                        let bytes;
                        try {
                            bytes = await this.takeSample(command, sampleMs);
                            opened = true;
                        } catch (error) {
                            openError = error; // Konverter tertentu tidak mendukung semua pengaturan
                            continue;
                        }
                        bytesSeen += bytes.length;
                        const result = scoreSample(bytes, format);
                        if (result && (!best || result.score > best.score)) best = { ...result, baudRate };
                    }
                }
                if (best) {
                    const { baudRate, dataBits, parity, stopBits, sample } = best;
                    return { settings: { ...DEFAULT_SERIAL, baudRate, dataBits, parity, stopBits }, sample, bytesSeen };
                }
                if (!opened) throw openError;
                if (!bytesSeen && !command) break; // Tidak ada data sama sekali; mengganti parity tidak akan membantu
            }
            return { settings: null, sample: '', bytesSeen };
        } finally {
            this.serialOptions = original;
        }
    }

    async takeSample(command, sampleMs) {
        const bytes = [];
        await this.connect({ allowPrompt: false });
        try {
            this.readLoop = this.readBytes(chunk => bytes.push(...chunk));
            if (command) await this.send(command);
            await delay(sampleMs);
        } finally {
            await this.close();
        }
        return bytes;
    }

    /** @returns {Object|null} Informasi port, atau null jika belum ada port yang dipilih. */
    getPortInfo() {
        return this.port ? this.port.getInfo() : null;
    }
}

/** Contoh: "9600 8N1". */
export function describeSerial({ baudRate, dataBits, parity, stopBits }) {
    return `${baudRate} ${dataBits}${parity[0].toUpperCase()}${stopBits}`;
}

export default ScaleConnection;
