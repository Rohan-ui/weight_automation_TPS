const { app, BrowserWindow, ipcMain } = require('electron');
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');
const path = require('path');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log');
const exec = require('child_process').exec;
const fs = require('fs');
const { connectToDatabase, queryDatabase } = require('./db/database'); // Import database functions


// Configure logging
autoUpdater.logger = log;
autoUpdater.logger.transports.file.level = 'info';
log.info('App starting...');

let mainWindow;
let serialPort;
let parser;
let isPortBusy = false;
let dbConnection; // Database connection variable
let store;

// Initialize electron-store asynchronously
(async () => {
    const Store = (await import('electron-store')).default;
    store = new Store();
})();

// Serial port configuration with backup ports
const SERIAL_CONFIG = {
    defaultPath: 'COM5',
    baudRate: 9600,
    alternativePorts: Array.from({ length: 50 }, (_, i) => `COM${i + 1}`)
};

console.log(SERIAL_CONFIG);

// Modified IPC handlers
ipcMain.handle('verify-password', async (event, password) => {
    const CORRECT_PASSWORD = 'TPS@123';
    return password === CORRECT_PASSWORD;
});

ipcMain.handle('save-machine-state', async (event, machineName) => {
    // Wait for store to be initialized if it isn't yet
    while (!store) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    store.set('selectedMachine', machineName);
});

ipcMain.handle('load-machine-state', async () => {
    // Wait for store to be initialized if it isn't yet
    while (!store) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return store.get('selectedMachine') || null;
});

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
        closeDatabaseConnection(); // Close database connection when window closes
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
        
        // Stability detection variables
        const stabilityBuffer = [];
        const stabilityBufferSize = 10; // Number of readings to check for stability
        const stabilityThreshold = 0.02; // Maximum allowed variance
        let stabilityTimer = null;
        const stabilityDelay = 1000; // Wait 1 second of stable readings before logging
        
        // Production line specific variables
        let zeroTransitionDetected = true; // Start true to allow first item
        const zeroThreshold = 0.00; // Consider weights below this as "zero" (empty scale)
        let hasSeenStableWeight = false; // Flag to track if we've seen a stable weight in current cycle
        
        // Variable to store the selected machine name (set via IPC)
        let selectedMachineName = serialPort.path; // Default to port name if not set

        // Listen for machine name updates from renderer
        ipcMain.on('set-machine-name', (event, machineName) => {
            selectedMachineName = machineName || serialPort.path; // Fallback to port if not provided
            console.log('Machine name set to:', selectedMachineName);
        });

// Modified parser data handler that logs stable zero weights, positive weights, AND negative weights
parser.on('data', (data) => {
    try {
        const rawWeight = data.toString().trim();
        
        // Handle the format +003722 (meaning 37.22) or -003722 (meaning -37.22)
        let formattedWeight = rawWeight;
        if ((rawWeight.startsWith('+') || rawWeight.startsWith('-')) && rawWeight.length >= 7) {
            // Extract the sign and numeric portion
            const sign = rawWeight.charAt(0);
            const numericPart = rawWeight.substring(1);
            // Convert to a decimal number with 2 decimal places
            const decimalValue = parseFloat(numericPart) / 100;
            formattedWeight = (sign === '-' ? -decimalValue : decimalValue).toFixed(2);
        }
        
        console.log('Parsed weight:', formattedWeight);
        
        // Convert to number for comparison
        const numWeight = parseFloat(formattedWeight);
        
        if (!isNaN(numWeight)) {
            // Add to stability buffer for ALL weights (including zero and negative)
            stabilityBuffer.push(numWeight);
            
            // Keep buffer at specified size
            if (stabilityBuffer.length > stabilityBufferSize) {
                stabilityBuffer.shift();
            }
            
            // Check for stability when we have enough readings
            if (stabilityBuffer.length === stabilityBufferSize) {
                const isStable = checkStability(stabilityBuffer, stabilityThreshold);
                
                if (isStable) {
                    // If we've detected stability, set a timer to log if stability persists
                    if (!stabilityTimer) {
                        stabilityTimer = setTimeout(() => {
                            // Calculate the average of stable readings
                            const avgWeight = calculateAverage(stabilityBuffer).toFixed(2);
                            const avgWeightNum = parseFloat(avgWeight);
                            
                            // Determine weight type
                            const isZeroWeight = Math.abs(avgWeightNum) <= zeroThreshold; // Use absolute value for zero check
                            const isNegativeWeight = avgWeightNum < -zeroThreshold; // Negative weight detection
                            const isPositiveWeight = avgWeightNum > zeroThreshold; // Positive weight detection
                            
                            // Log stable weights (zero, positive, and negative) based on conditions
                            let shouldLog = false;
                            let logReason = '';
                            
                            if (isZeroWeight) {
                                // For zero weights: log if we previously had a stable positive or negative weight
                                if (hasSeenStableWeight) {
                                    shouldLog = true;
                                    logReason = 'stable zero weight after weighted item';
                                    // Reset for next cycle
                                    zeroTransitionDetected = true;
                                    hasSeenStableWeight = false;
                                }
                            } else if (isPositiveWeight || isNegativeWeight) {
                                // For positive or negative weights: log if we've seen a zero transition OR this is the first item
                                if (zeroTransitionDetected) {
                                    shouldLog = true;
                                    logReason = `stable ${isNegativeWeight ? 'negative' : 'positive'} weight after zero transition`;
                                    zeroTransitionDetected = false;
                                    hasSeenStableWeight = true;
                                } else {
                                    // Update that we have a stable weight but don't log yet
                                    hasSeenStableWeight = true;
                                    logReason = `stable ${isNegativeWeight ? 'negative' : 'positive'} weight (waiting for zero transition)`;
                                }
                            }
                            
                            if (shouldLog) {
                                try {
                                    // Log to file
                                    fs.appendFileSync(logFile, `${avgWeight}\n`);
                        console.log(`Logged ${logReason}:`, avgWeight);
                                    
                                    // Log to database
                                    if (dbConnection) {
                                        const machineName = selectedMachineName;
                                        const weight = parseFloat(avgWeight);
                                        const timestamp = new Date();

                                          console.log('Storing weight in database:', weight, 'Type:', typeof weight);

                                          const checkQuery = `SELECT machine_no FROM weighing_log WHERE machine_no = ? LIMIT 1`;

                                    
                                        // First check if machine exists
                                        queryDatabase(dbConnection, checkQuery, [machineName])
                                        .then((results) => {
                                            if (results.length > 0) {
                                                // Machine exists, update the record
                                                const updateQuery = `
                                                    UPDATE weighing_log 
                                                    SET weight = ?
                                                    WHERE machine_no = ?
                                                `;
                                                
                                                return queryDatabase(dbConnection, updateQuery, [weight, machineName])
                                                    .then(() => {
                                                        console.log('Weight successfully updated in database:', weight, 'for machine:', machineName);
                                                        
                                                        // Notify renderer of successful database update
                                                        if (mainWindow) {
                                                            notifyRenderer('db-operation-success', {
                                                                operation: 'update',
                                                                machine: machineName,
                                                                weight: weight,
                                                                timestamp: timestamp.toISOString()
                                                            });
                                                        }
                                                    });
                                            } else {
                                                // Machine doesn't exist, insert new record first
                                                console.log('Machine not found in database, creating new record for:', machineName);
                                                const insertQuery = `
                                                    INSERT INTO weighing_log (machine_no, weight)
                                                    VALUES (?, ?)
                                                `;
                }
            }).catch(err => {
                console.error('Error processing database operation:', err);
            });

                                    }
                                    
                                    // Notify renderer with logged weight
                                    if (mainWindow) {
                                        notifyRenderer('update-weight', { 
                                            weight: avgWeight, 
                                            timestamp: new Date().toISOString(),
                                            port: serialPort.path,
                                            isStable: true,
                                            isNewItem: true,
                                            isZero: isZeroWeight,
                                            isNegative: isNegativeWeight,
                                            isPositive: isPositiveWeight,
                                            machineName: selectedMachineName
                                        });
                                    }
                                } catch (writeError) {
                                    console.error('Error writing to log file:', writeError);
                                }
                            } else {
                                console.log(`${logReason}:`, avgWeight);
                                
                                // Notify renderer with stable but not logged weight
                                if (mainWindow) {
                                    notifyRenderer('update-weight', { 
                                        weight: avgWeight, 
                                        timestamp: new Date().toISOString(),
                                        port: serialPort.path,
                                        isStable: true,
                                        isNewItem: false,
                                        isZero: isZeroWeight,
                                        isNegative: isNegativeWeight,
                                        isPositive: isPositiveWeight,
                                        machineName: selectedMachineName
                                    });
                                }
                            }
                            
                            stabilityTimer = null;
                        }, stabilityDelay);
                    }
                } else {
                    // Cancel any pending stability timer if readings become unstable
                    if (stabilityTimer) {
                        clearTimeout(stabilityTimer);
                        stabilityTimer = null;
                    }
                    
                    // Update UI with unstable weight
                    if (mainWindow) {
                        const isZeroWeight = Math.abs(numWeight) <= zeroThreshold;
                        const isNegativeWeight = numWeight < -zeroThreshold;
                        const isPositiveWeight = numWeight > zeroThreshold;
                        
                        notifyRenderer('update-weight', { 
                            weight: formattedWeight, 
                            timestamp: new Date().toISOString(),
                            port: serialPort.path,
                            isStable: false,
                            isZero: isZeroWeight,
                            isNegative: isNegativeWeight,
                            isPositive: isPositiveWeight,
                            machineName: selectedMachineName
                        });
                    }
                }
            } else {
                // Not enough readings yet for stability check
                if (mainWindow) {
                    const isZeroWeight = Math.abs(numWeight) <= zeroThreshold;
                    const isNegativeWeight = numWeight < -zeroThreshold;
                    const isPositiveWeight = numWeight > zeroThreshold;
                    
                    notifyRenderer('update-weight', { 
                        weight: formattedWeight, 
                        timestamp: new Date().toISOString(),
                        port: serialPort.path,
                        isStable: false,
                        isZero: isZeroWeight,
                        isNegative: isNegativeWeight,
                        isPositive: isPositiveWeight,
                        machineName: selectedMachineName
                    });
                }
            }
        }
    } catch (err) {
        handleSerialError('Data parsing error', err);
    }
});

        // Helper function to check if readings are stable
        function checkStability(buffer, threshold) {
            const min = Math.min(...buffer);
            const max = Math.max(...buffer);
            return (max - min) <= threshold;
        }
        
        // Helper function to calculate average
        function calculateAverage(buffer) {
            const sum = buffer.reduce((acc, val) => acc + val, 0);
            return sum / buffer.length;
        }

        // Keep the raw data event listener for diagnostic purposes
        serialPort.on('data', (data) => {
            console.log('Direct port data:', data.toString());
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

// --- Database Connection Logic Starts Here ---

async function initDatabaseConnection() {
    try {
        dbConnection = await connectToDatabase();
        console.log('Database connection initialized');
        notifyRenderer('db-status', {
            connected: true,
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        console.error('Failed to initialize database connection:', err);
        notifyRenderer('db-error', {
            message: 'Failed to connect to database',
            error: err.message,
            timestamp: new Date().toISOString()
        });
        // Attempt to reconnect after a delay
        setTimeout(() => {
            console.log('Attempting to reconnect to database...');
            initDatabaseConnection().catch(err => {
                console.error('Database reconnection failed:', err);
            });
        }, 5000);
    }
}

async function closeDatabaseConnection() {
    if (dbConnection) {
        try {
            dbConnection.end((err) => {
                if (err) {
                    console.error('Error closing database connection:', err);
                } else {
                    console.log('Database connection closed');
                    notifyRenderer('db-status', {
                        connected: false,
                        timestamp: new Date().toISOString()
                    });
                }
            });
        } catch (err) {
            console.error('Error during database connection closure:', err);
        }
    }
}

app.whenReady().then(async () => {
    try {
        createWindow();
        await initSerialPort();
        await initDatabaseConnection(); // Initialize database connection
        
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
        await closeDatabaseConnection(); // Ensure database connection is closed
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

// --- Database IPC Handlers ---

ipcMain.handle('query-database', async (event, sqlQuery) => {
    try {
        if (!dbConnection) {
            await initDatabaseConnection();
        }
        const results = await queryDatabase(dbConnection, sqlQuery);
        return results;
    } catch (err) {
        console.error('Database query error:', err);
        notifyRenderer('db-error', {
            message: 'Database query failed',
            error: err.message,
            timestamp: new Date().toISOString()
        });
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