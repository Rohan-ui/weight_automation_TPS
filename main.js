const { app, BrowserWindow, ipcMain } = require('electron');
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const path = require('path');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log');
const exec = require('child_process').exec;
const fs = require('fs');

// Configure logging
autoUpdater.logger = log;
autoUpdater.logger.transports.file.level = 'info';
log.info('App starting...');

let mainWindow;
let serialPort;
let parser;
let isPortBusy = false;


// Serial port configuration with backup ports
const SERIAL_CONFIG = {
    defaultPath: 'COM5',
    baudRate: 9600,
    alternativePorts: ['COM3', 'COM4', 'COM6']
};


function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800,
        height: 600,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    mainWindow.loadFile(path.join(__dirname, 'index.html'));

    mainWindow.on('closed', () => {
        mainWindow = null;
        closeSerialPort().catch(err => {
            console.error('Error closing port during window closure:', err);
        });
    });
}

async function listAvailablePorts() {
    try {
        const ports = await SerialPort.list();
        console.log('Available ports:', ports);
        return ports;
    } catch (err) {
        console.error('Error listing ports:', err);
        return [];
    }
}

async function findAvailablePort() {
    try {
        const ports = await listAvailablePorts();
        const availablePorts = ports.map(port => port.path);
        
        if (availablePorts.includes(SERIAL_CONFIG.defaultPath)) {
            return SERIAL_CONFIG.defaultPath;
        }
        
        for (const port of SERIAL_CONFIG.alternativePorts) {
            if (availablePorts.includes(port)) {
                return port;
            }
        }
        
        return null;
    } catch (err) {
        console.error('Error finding available port:', err);
        return null;
    }
}

async function initSerialPort() {
    if (isPortBusy) {
        console.log('Port initialization already in progress...');
        return;
    }
    
    isPortBusy = true;
    
    try {
        const availablePort = await findAvailablePort();
        
        if (!availablePort) {
            throw new Error('No available serial ports found');
        }

        await closeSerialPort();

        return new Promise((resolve, reject) => {
            serialPort = new SerialPort({
                path: availablePort,
                baudRate: SERIAL_CONFIG.baudRate
            }, (err) => {
                isPortBusy = false;
                
                if (err) {
                    handleSerialError('Port initialization failed', err);
                    reject(err);
                    return;
                }
                
                console.log(`Serial port ${availablePort} successfully initialized`);
                notifyRenderer('serial-status', { 
                    connected: true, 
                    port: availablePort 
                });
                
                setupParser();
                resolve();
            });

            serialPort.on('error', (err) => {
                handleSerialError('Serial port error', err);
            });

            serialPort.on('close', () => {
                console.log('Serial port closed');
                notifyRenderer('serial-status', { connected: false });
            });
        });

    } catch (err) {
        isPortBusy = false;
        handleSerialError('Failed to create serial port', err);
        throw err;
    }
}

function setupParser() {
    try {
        parser = serialPort.pipe(new ReadlineParser({ delimiter: '\r\n' }));
        
        // Create a dedicated folder in AppData for our application
        const appDataPath = process.env.APPDATA || path.join(process.env.USERPROFILE || 'C:\\Users\\Admin', 'AppData\\Roaming');
        const appFolder = path.join(appDataPath, 'WeightAutomation');
        const logFile = path.join(appFolder, 'weight_log.txt');
        
        // Ensure our directory exists
        try {
            if (!fs.existsSync(appFolder)) {
                fs.mkdirSync(appFolder, { recursive: true });
                console.log('Created app folder at:', appFolder);
            }
            
            // Initialize empty file
            fs.writeFileSync(logFile, '', { flag: 'w' });
            console.log('Log file created at:', logFile);
        } catch (fileError) {
            console.error('Error creating log file:', fileError);
            
            // If that fails, try Documents folder as a last resort
            try {
                const documentsPath = path.join(process.env.USERPROFILE || 'C:\\Users\\Admin', 'Documents');
                const fallbackFile = path.join(documentsPath, 'weight_log.txt');
                fs.writeFileSync(fallbackFile, '', { flag: 'w' });
                console.log('Fallback log file created at:', fallbackFile);
                // Use the fallback file for subsequent operations
                logFile = fallbackFile;
            } catch (fallbackError) {
                console.error('Failed to create fallback log file:', fallbackError);
            }
        }
        
        // Keep track of recent values
        const recentValues = [];
        const maxRecentValues = 10;
        
        parser.on('data', (data) => {
            try {
                const weight = data.toString().trim();
                console.log('Parsed weight:', weight);
                
                // Convert to number for comparison
                const numWeight = parseFloat(weight);
                
                // Skip logging if:
                // 1. Weight is zero or negative
                // 2. Weight is the same as recent values
                if (isNaN(numWeight) || numWeight <= 0) {
                    console.log('Skipping zero or negative weight:', weight);
                } else {
                    // Check if this value is different from recent values
                    const isDifferent = !recentValues.includes(weight);
                    
                    if (isDifferent) {
                        // Log only the weight value
                        try {
                            fs.appendFileSync(logFile, `${weight}\n`);
                            console.log('Logged new weight:', weight);
                        } catch (writeError) {
                            console.error('Error writing to log file:', writeError);
                        }
                        
                        // Update recent values
                        recentValues.push(weight);
                        if (recentValues.length > maxRecentValues) {
                            recentValues.shift(); // Remove oldest value
                        }
                    } else {
                        console.log('Skipping duplicate weight:', weight);
                    }
                }
                
                if (mainWindow && weight.length > 0) {
                    notifyRenderer('update-weight', { 
                        weight, 
                        timestamp: new Date().toISOString(),
                        port: serialPort.path
                    });
                }
            } catch (err) {
                handleSerialError('Data parsing error', err);
            }
        });

        // Add raw data event listener
        serialPort.on('data', (data) => {
            notifyRenderer('update-weight', { 
                weight:data.toString(), 
                timestamp: new Date().toISOString(),
                port: serialPort.path
            });
            console.log('Direct port data:', data.toString());
            console.log('Direct port hex:', data.toString());
        });

    } catch (err) {
        handleSerialError('Parser setup failed', err);
    }
}

async function closeSerialPort() {
    if (serialPort && serialPort.isOpen) {
        return new Promise((resolve, reject) => {
            serialPort.close((err) => {
                if (err) {
                    console.error('Error closing port:', err);
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    }
    return Promise.resolve();
}

function handleSerialError(context, error) {
    const errorMessage = `${context}: ${error.message}`;
    console.error(errorMessage);
    
    notifyRenderer('serial-error', {
        context,
        message: error.message,
        timestamp: new Date().toISOString()
    });

    if (!isPortBusy) {
        const delay = 5000;
        console.log(`Will attempt to reconnect in ${delay/1000} seconds...`);
        setTimeout(() => {
            initSerialPort().catch(err => {
                console.error('Reconnection attempt failed:', err);
            });
        }, delay);
    }
}

function notifyRenderer(channel, data) {
    if (mainWindow) {
        mainWindow.webContents.send(channel, data);
    }
}




app.whenReady().then(async () => {
    try {
        createWindow();
        await initSerialPort();
        
        // Check for updates immediately when app starts
        autoUpdater.checkForUpdatesAndNotify();
        
        // Check for updates every 30 minutes
        setInterval(() => {
            autoUpdater.checkForUpdatesAndNotify();
        }, 30 * 60 * 1000);

        // Check for updates
        autoUpdater.checkForUpdatesAndNotify();
    } catch (err) {
        console.error('Error during app initialization:', err);
    }
});

app.on('window-all-closed', async () => {
    try {
        await closeSerialPort();
        if (process.platform !== 'darwin') {
            app.quit();
        }
    } catch (err) {
        console.error('Error during app cleanup:', err);
        app.quit();
    }
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
    }
});

ipcMain.handle('get-available-ports', async () => {
    try {
        return await listAvailablePorts();
    } catch (err) {
        console.error('Error handling get-available-ports:', err);
        return [];
    }
});

ipcMain.on('select-port', async (event, portPath) => {
    try {
        SERIAL_CONFIG.defaultPath = portPath;
        await initSerialPort();
    } catch (err) {
        console.error('Error handling select-port:', err);
        handleSerialError('Port selection failed', err);
    }
});

ipcMain.on('restart-serial', async () => {
    try {
        await initSerialPort();
    } catch (err) {
        console.error('Error handling restart-serial:', err);
        handleSerialError('Restart failed', err);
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