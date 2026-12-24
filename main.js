const { app, BrowserWindow, ipcMain } = require('electron');
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const path = require('path');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log');
const fs = require('fs');
// Keep credentials out of the installer. Read optional machine-specific
// overrides before the database module reads process.env.
const configDir = app.isPackaged ? app.getPath('userData') : __dirname;
require('dotenv').config({ path: path.join(configDir, '.env') });
const { createDatabase } = require('./db/database');
const Store = require('electron-store');
const store = new Store();

// Configure logging
autoUpdater.logger = log;
autoUpdater.logger.transports.file.level = 'info';
log.info('App starting...');

let mainWindow;
let serialPort;
let isPortBusy = false;
let reconnectTimer;
let statusTimer;
let db;
let selectedMachineName = store.get('selectedMachine') || '';
let selectedPort = '';
let lastReading = 'waiting for data';
let lastWrite = 'none yet';
let lastSerialError = '';
const STATUS_INTERVAL = 5000;
const comPorts = Array.from({ length: 50 }, (_, i) => `COM${i + 1}`);

function report(level, message) {
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    console[level](line);
    notifyRenderer('diagnostic', { level, message: line });
}

function reportStatus() {
    db.check();
    const connected = Boolean(serialPort?.isOpen) && !lastSerialError;
    const port = serialPort?.path || selectedPort || 'auto (COM1-COM50)';
    const status = connected ? 'CONNECTED' : 'DISCONNECTED';
    const machine = selectedMachineName || port;
    report(connected ? 'info' : 'warn', `[Serial] ${status} ${port} | Machine: ${machine} | Last reading: ${lastReading}${lastSerialError ? ' | ' + lastSerialError : ''}`);
    report('info', `[DB] Last weighing_log write: ${lastWrite}`);
}

async function logWeight(machine, weight) {
    const result = await db.saveWeight(machine, weight);
    lastWrite = `${result} | ${machine} | ${weight} kg at ${new Date().toLocaleTimeString()}`;
    const success = result === 'UPDATED' || result === 'INSERTED';
    report(success ? 'info' : 'warn', `[DB] weighing_log ${lastWrite}`);
}

// Modified IPC handlers
ipcMain.handle('verify-password', async (event, password) => {
    const CORRECT_PASSWORD = 'TPS@123';
    return password === CORRECT_PASSWORD;
});

ipcMain.handle('save-machine-state', (event, machineName) => {
    store.set('selectedMachine', machineName);
    selectedMachineName = machineName;
    report('info', `[Serial] Machine selected: ${machineName}`);
});

ipcMain.handle('load-machine-state', () => selectedMachineName);

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800,
        height: 600,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'F12' && !input.isAutoRepeat) {
            event.preventDefault();
            mainWindow.webContents.toggleDevTools();
        }
    });

    db = createDatabase(report);
    mainWindow.webContents.on('did-finish-load', () => {
        notifyRenderer('serial-status', {
            connected: Boolean(serialPort?.isOpen),
            port: selectedPort || serialPort?.path
        });
        reportStatus();
        clearInterval(statusTimer);
        statusTimer = setInterval(reportStatus, STATUS_INTERVAL);
    });
    mainWindow.loadFile(path.join(__dirname, 'index.html'));

    mainWindow.on('closed', () => {
        mainWindow = null;
        clearInterval(statusTimer);
        clearTimeout(reconnectTimer);
    });
    initSerialPort();
}

async function listAvailablePorts() {
    try {
        return await SerialPort.list();
    } catch (err) {
        report('error', `[Serial] Cannot list ports: ${err.message}`);
        return [];
    }
}

async function initSerialPort() {
    if (isPortBusy || !mainWindow) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    isPortBusy = true;
    const requestedPort = selectedPort;
    try {
        // Auto-detect only before manual selection. Always try an explicit
        // port even if the OS omitted it from the most recent scan.
        let path = requestedPort;
        if (!path) {
            const available = await listAvailablePorts();
            path = comPorts.find(name => available.some(port => port.path === name));
        }
        if (!mainWindow || requestedPort !== selectedPort) return;
        if (!path) throw new Error('No COM1-COM50 device detected');
        await closeSerialPort();
        if (!mainWindow || requestedPort !== selectedPort) return;

        lastReading = 'waiting for data';
        report('info', `[Serial] Opening ${path} at 9600 baud`);
        const port = new SerialPort({ path, baudRate: 9600, autoOpen: false });
        serialPort = port;
        port.on('error', err => handleSerialError(`${path} error`, err));
        port.once('close', () => {
            if (serialPort !== port) return;
            handleSerialError(path, new Error('Port closed'));
        });
        await new Promise((resolve, reject) => port.open(err => err ? reject(err) : resolve()));
        if (!mainWindow || requestedPort !== selectedPort) {
            await closeSerialPort();
            return;
        }
        lastSerialError = '';
        report('info', `[Serial] CONNECTED ${path}`);
        notifyRenderer('serial-status', { connected: true, port: path });
        setupParser(port);
    } catch (err) {
        handleSerialError(requestedPort || 'Auto-detect', err);
    } finally {
        isPortBusy = false;
        if (requestedPort !== selectedPort) initSerialPort();
    }
}

function setupParser(port) {
    const parser = port.pipe(new ReadlineParser({ delimiter: '\r\n' }));

    // Create a dedicated folder in AppData for our application
    const appDataPath = process.env.APPDATA || path.join(process.env.USERPROFILE || 'C:\\Users\\Admin', 'AppData\\Roaming');
    const appFolder = path.join(appDataPath, 'WeightAutomation');
    let logFile = path.join(appFolder, 'weight_log.txt');

    // Ensure our directory exists
    try {
        if (!fs.existsSync(appFolder)) {
            fs.mkdirSync(appFolder, { recursive: true });
            report('info', `[File] Created folder: ${appFolder}`);
        }

        // Initialize empty file
        fs.writeFileSync(logFile, '', { flag: 'w' });
        report('info', `[File] Weight log: ${logFile}`);
    } catch (fileError) {
        report('error', `[File] Cannot create weight log: ${fileError.message}`);

        // If that fails, try Documents folder as a last resort
        try {
            const documentsPath = path.join(process.env.USERPROFILE || 'C:\\Users\\Admin', 'Documents');
            const fallbackFile = path.join(documentsPath, 'weight_log.txt');
            fs.writeFileSync(fallbackFile, '', { flag: 'w' });
            report('info', `[File] Fallback weight log: ${fallbackFile}`);
            // Use the fallback file for subsequent operations
            logFile = fallbackFile;
        } catch (fallbackError) {
            report('error', `[File] Fallback failed: ${fallbackError.message}`);
        }
    }

    // A stable value needs ten samples within 0.02 kg and a one-second hold.
    const buffer = [];
    let stabilityTimer;
    let hasSeenStableWeight = false;
    port.once('close', () => clearTimeout(stabilityTimer));

    function displayWeight(weight, isStable, isNewItem = false) {
        notifyRenderer('update-weight', {
            weight,
            timestamp: new Date().toISOString(),
            port: port.path,
            isStable,
            isNewItem,
            isZero: Number(weight) === 0,
            isNegative: Number(weight) < 0,
            isPositive: Number(weight) > 0,
            machineName: selectedMachineName || port.path
        });
    }

    function recordStableWeight() {
        stabilityTimer = null;
        if (port !== serialPort || !port.isOpen || !mainWindow) return;
        const weight = (buffer.reduce((sum, value) => sum + value, 0) / buffer.length).toFixed(2);
        // Keep recording stable non-zero readings. Save zero once after unloading.
        const nonZero = Number(weight) !== 0;
        const shouldLog = nonZero || hasSeenStableWeight;
        hasSeenStableWeight = nonZero;
        if (shouldLog) {
            try {
                fs.appendFileSync(logFile, `${weight}\n`);
                report('info', `[File] Logged stable weight: ${weight} kg`);
            } catch (error) {
                report('error', `[File] Write failed: ${error.message}`);
            }
            logWeight(selectedMachineName || port.path, weight);
        }
        displayWeight(weight, true, shouldLog);
    }

    parser.on('data', data => {
        if (port !== serialPort) return;
        const raw = data.toString().trim();
        // Signed scale frames such as +003722 are in hundredths of a kg.
        const weight = /^[+-]/.test(raw) && raw.length >= 7
            ? (parseFloat(raw) / 100).toFixed(2)
            : raw;
        const value = parseFloat(weight);
        if (!Number.isFinite(value)) {
            report('warn', `[Serial] Ignoring invalid reading: ${raw}`);
            return;
        }
        lastReading = `${weight} kg at ${new Date().toLocaleTimeString()}`;
        report('debug', `[Serial] ${port.path} raw: ${raw} | parsed: ${weight} kg`);
        buffer.push(value);
        if (buffer.length > 10) buffer.shift();
        if (buffer.length === 10 && Math.max(...buffer) - Math.min(...buffer) <= 0.02) {
            if (!stabilityTimer) stabilityTimer = setTimeout(recordStableWeight, 1000);
        } else {
            clearTimeout(stabilityTimer);
            stabilityTimer = null;
            displayWeight(weight, false);
        }
    });
}

async function closeSerialPort() {
    const port = serialPort;
    serialPort = null;
    if (port?.isOpen) {
        await new Promise((resolve, reject) => port.close(err => err ? reject(err) : resolve()));
    }
}

function handleSerialError(context, error) {
    if (!mainWindow) return;
    lastSerialError = `${context}: ${error.message}`;
    report('error', `[Serial] ${lastSerialError} | retry in 5 seconds`);
    notifyRenderer('serial-status', { connected: false, port: selectedPort });
    if (!reconnectTimer) {
        reconnectTimer = setTimeout(initSerialPort, STATUS_INTERVAL);
    }
}

function notifyRenderer(channel, data) {
    if (mainWindow && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send(channel, data);
    }
}

app.whenReady().then(() => {
    createWindow();
    autoUpdater.checkForUpdatesAndNotify();
    setInterval(() => autoUpdater.checkForUpdatesAndNotify(), 30 * 60 * 1000);
});

app.on('window-all-closed', async () => {
    try {
        await Promise.all([closeSerialPort(), db?.close()]);
    } catch (err) {
        console.error('Error during app cleanup:', err);
    }
    if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

ipcMain.handle('get-available-ports', async () => {
    const detected = await listAvailablePorts();
    const ports = comPorts.map(path => detected.find(p => p.path === path) || { path });
    return { ports, selected: selectedPort || serialPort?.path };
});

ipcMain.on('select-port', (event, path) => {
    if (!comPorts.includes(path)) return;
    selectedPort = path;
    initSerialPort();
});

ipcMain.on('restart-serial', initSerialPort);

ipcMain.handle('query-database', async (event, sqlQuery) => {
    try {
        return await db.query(sqlQuery);
    } catch (err) {
        report('error', `[DB] Query failed: ${err.code || 'MYSQL_ERROR'}`);
        throw err;
    }
});

// Auto-updater events
autoUpdater.on('checking-for-update', () => {
    log.info('Checking for update...');
    notifyRenderer('update-status', 'Checking for update...');
});

autoUpdater.on('update-available', (info) => {
    log.info('Update available:', info);
    notifyRenderer('update-status', 'Update available. Downloading...');
});

autoUpdater.on('update-not-available', (info) => {
    log.info('Update not available:', info);
    notifyRenderer('update-status', 'You are running the latest version.');
});

autoUpdater.on('error', (err) => {
    log.error('Error in auto-updater:', err);
    notifyRenderer('update-status', 'Error checking for updates.');
});

autoUpdater.on('download-progress', (progressObj) => {
    let message = `Download speed: ${progressObj.bytesPerSecond} - Downloaded ${progressObj.percent}%`;
    log.info(message);
    notifyRenderer('update-status', message);
});

autoUpdater.on('update-downloaded', (info) => {
    log.info('Update downloaded:', info);
    notifyRenderer('update-status', 'Update downloaded. Will install on restart.');
});
