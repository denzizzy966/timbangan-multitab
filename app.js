// app.js
import ScaleConnection, { DEFAULT_SERIAL, describeSerial } from './scale-connection.js';
import { bytesToText, parseWeight, showControlChars, unescapeText } from './scale-parser.js';
import { loadFromLocalStorage, log, saveToLocalStorage } from './utils.js';

const DEFAULTS = {
    ...DEFAULT_SERIAL,
    delimiter: '', reverse: false, pattern: '', decimal: '.', divisor: 1, unit: '',
    command: '', interval: 0, autoRecord: true, keepAlive: false
};
const RAW_LIMIT = 100;

const $ = id => document.getElementById(id);
const form = $('settingsForm');
const scale = new ScaleConnection();
let settings = { ...DEFAULTS, ...loadFromLocalStorage('scaleSettings') };
let history = loadFromLocalStorage('weightHistory') || [];
let current = null;        // Berat terakhir yang terbaca
let recordNext = false;    // Catat pembacaan berikutnya (tombol Baca Berat)
let pollTimer = null;
let rawLines = [];
let lastError = '';

// Operasi port dijalankan bergantian agar buka/tutup tidak saling mendahului
let queue = Promise.resolve();
function enqueue(task) {
    queue = queue.then(task).catch(error => {
        log(`Error: ${error.message}`);
        updateStatus();
    });
    return queue;
}

// ---------- Pengaturan ----------

function fillForm() {
    for (const [name, value] of Object.entries(settings)) {
        const field = form.elements[name];
        if (!field) continue;
        if (field.type === 'checkbox') field.checked = value;
        else field.value = value;
    }
}

function readForm() {
    for (const [name, fallback] of Object.entries(DEFAULTS)) {
        const field = form.elements[name];
        if (field.type === 'checkbox') settings[name] = field.checked;
        else if (typeof fallback === 'number') settings[name] = Number(field.value) || fallback;
        else settings[name] = field.value;
    }
}

function applySettings() {
    saveToLocalStorage('scaleSettings', settings);
    for (const name of Object.keys(DEFAULT_SERIAL)) scale.serialOptions[name] = settings[name];
    scale.splitter.delimiter = unescapeText(settings.delimiter);
    schedulePolling();
}

function schedulePolling() {
    clearInterval(pollTimer);
    if (!scale.isConnected || !settings.command || settings.interval <= 0) return;
    pollTimer = setInterval(sendCommand, Math.max(100, settings.interval));
}

async function sendCommand() {
    try {
        await scale.send(unescapeText(settings.command));
    } catch (error) {
        reportReadError(error);
    }
}

// ---------- Tampilan ----------

function updateStatus() {
    const connected = scale.isConnected;
    $('status').textContent = connected
        ? `Status: Terhubung (${describeSerial(scale.serialOptions)})` : 'Status: Tidak Terhubung';
    $('readButton').disabled = !connected;
    const info = scale.getPortInfo();
    $('portInfo').textContent = !info ? 'Port: -'
        : info.usbVendorId === undefined ? 'Port: serial (bukan USB)'
        : `Port: VendorID: ${info.usbVendorId}, ProductID: ${info.usbProductId}`;
}

function showHistory() {
    $('weightHistory').replaceChildren(...history.map((entry, index) => {
        const row = document.createElement('tr');
        for (const text of [index + 1, entry.time, `${entry.weight} ${entry.unit || 'kg'}`]) {
            row.insertCell().textContent = text;
        }
        return row;
    }));
}

function record(weight) {
    history.unshift({ time: new Date().toLocaleTimeString(), weight: weight.text, unit: weight.unit });
    history = history.slice(0, 10);
    saveToLocalStorage('weightHistory', history);
    showHistory();
}

function showRaw(bytes) {
    const hex = Array.from(bytes, b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
    rawLines.push(`${showControlChars(bytesToText(bytes))}\n    ${hex}`);
    rawLines = rawLines.slice(-RAW_LIMIT);
    if ($('pauseRaw').checked) return;
    $('rawData').textContent = rawLines.join('\n');
    $('rawData').scrollTop = $('rawData').scrollHeight;
}

function handleLine(line) {
    $('lastLine').textContent = line;
    let weight;
    try {
        weight = parseWeight(line, settings);
    } catch (error) {
        $('parseResult').textContent = `Regex tidak valid: ${error.message}`;
        return;
    }
    if (!weight) {
        $('parseResult').textContent = 'Tidak ada angka yang cocok';
        return;
    }
    $('parseResult').textContent = `${weight.text} ${weight.unit}`;
    $('weight').textContent = `${weight.text} ${weight.unit}`;
    $('stability').textContent = weight.stable === null ? '' : weight.stable ? 'Stabil' : 'Belum stabil';

    const changed = !current || current.text !== weight.text || current.unit !== weight.unit;
    current = weight;
    if (recordNext || (settings.autoRecord && changed)) record(weight);
    recordNext = false;
}

function reportReadError(error) {
    // Pengaturan yang salah bisa memicu error yang sama berkali-kali
    if (error.message === lastError) return;
    lastError = error.message;
    log(`Error data: ${error.name} - ${error.message}`);
}

// ---------- Koneksi ----------

async function connect(options) {
    if (scale.isConnected && !options.forcePrompt) return;
    if (options.forcePrompt) await disconnect();
    if (!await scale.connect(options)) {
        log('Belum ada port yang diizinkan. Klik "Hubungkan Timbangan" untuk memilih port');
        return;
    }
    lastError = '';
    current = null;
    $('weight').textContent = '--'; // Jangan tampilkan berat lama seolah-olah masih berlaku
    $('stability').textContent = '';
    log(`Terhubung: ${describeSerial(scale.serialOptions)}`);
    updateStatus();
    schedulePolling();
    scale.startReading(handleLine, { onRaw: showRaw, onError: reportReadError }).then(() => {
        // Loop yang berhenti sendiri berarti kabel dicabut
        if (scale.keepReading) enqueue(async () => {
            if (scale.port?.readable) return;
            log('Koneksi timbangan terputus');
            await disconnect();
            scale.port = null; // Setelah dicolok lagi, port harus dicari ulang
        });
    });
}

async function disconnect() {
    clearInterval(pollTimer);
    recordNext = false;
    await scale.close();
    updateStatus();
}

async function detect() {
    const buttons = document.querySelectorAll('button, #settingsForm input, #settingsForm select');
    if (!await scale.selectPort()) return;
    await disconnect();
    const wasDisabled = Array.from(buttons, b => b.disabled);
    buttons.forEach(b => { b.disabled = true; });
    log('Deteksi otomatis dimulai');
    try {
        const { settings: found, sample, bytesSeen } = await scale.detect({
            command: unescapeText(settings.command),
            onProgress: text => { $('detectStatus').textContent = `Mencoba ${text} ...`; }
        });
        if (found) {
            Object.assign(settings, found);
            fillForm();
            applySettings();
            $('detectStatus').textContent = `Ditemukan: ${describeSerial(found)}. Contoh data: ${showControlChars(sample.slice(0, 60))}`;
        } else if (bytesSeen) {
            $('detectStatus').textContent = 'Ada data masuk, tetapi tidak terbaca sebagai teks. Coba atur manual sambil melihat Data Mentah.';
        } else {
            $('detectStatus').textContent = 'Tidak ada data masuk. Periksa kabel, port, dan mode kirim di timbangan, atau isi Perintah minta data.';
        }
        log($('detectStatus').textContent);
    } finally {
        buttons.forEach((b, i) => { b.disabled = wasDisabled[i]; });
    }
    await connect({ allowPrompt: false });
}

// ---------- Event ----------

$('connectButton').addEventListener('click', () => enqueue(() => connect({ allowPrompt: true })));
$('changePortButton').addEventListener('click', () => enqueue(() => connect({ forcePrompt: true })));
$('detectButton').addEventListener('click', () => enqueue(detect));

$('readButton').addEventListener('click', () => {
    if (settings.command) {
        recordNext = true;
        sendCommand();
    } else if (current) {
        record(current);
    } else {
        log('Belum ada berat yang terbaca');
    }
});

form.addEventListener('submit', event => event.preventDefault());
form.addEventListener('change', event => {
    readForm();
    applySettings();
    if (event.target.name in DEFAULT_SERIAL) {
        enqueue(async () => {
            if (!scale.isConnected) return;
            await disconnect();
            await connect({ allowPrompt: false });
        });
    }
});
$('resetButton').addEventListener('click', () => {
    settings = { ...DEFAULTS };
    fillForm();
    form.elements.baudRate.dispatchEvent(new Event('change', { bubbles: true }));
});

$('clearRawButton').addEventListener('click', () => {
    rawLines = [];
    $('rawData').textContent = '';
});
$('copyRawButton').addEventListener('click', async () => {
    try {
        await navigator.clipboard.writeText(`${describeSerial(settings)}\n${rawLines.join('\n')}`);
        log('Data mentah disalin');
    } catch (error) {
        log(`Gagal menyalin: ${error.message}`);
    }
});

// Port hanya bisa dipakai satu tab, jadi dilepas saat tab ini tidak aktif.
// Fokus dicek saat antrean berjalan, karena dialog pemilihan port juga memicu blur/focus.
window.addEventListener('focus', () => enqueue(async () => {
    if (document.hasFocus()) await connect({ allowPrompt: false });
}));
window.addEventListener('blur', () => enqueue(async () => {
    if (!document.hasFocus() && !settings.keepAlive && scale.isConnected) {
        await disconnect();
        log('Tab tidak aktif, port dilepas');
    }
}));
window.addEventListener('beforeunload', () => { scale.close(); });

fillForm();
applySettings();
showHistory();
updateStatus();
enqueue(() => connect({ allowPrompt: false }));
