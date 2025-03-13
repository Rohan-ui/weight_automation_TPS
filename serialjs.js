import { SerialPort } from 'serialport';
import { ReadlineParser } from '@serialport/parser-readline';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Create log directory in temp folder with a more accessible path
const logPath = path.join('C:', 'port', 'weight_logs');
if (!fs.existsSync(logPath)) {
    fs.mkdirSync(logPath, { recursive: true });
}
console.log('Weight logs directory:', logPath);

// Set up the serial port connection
const port = new SerialPort({ path: 'COM5', baudRate: 9600 }, (err) => {
    if (err) {
        console.error('Error opening port:', err.message);
    } else {
        console.log('Serial port connection started');
    }
});

// Create a parser to read data line by line
const parser = port.pipe(new ReadlineParser({ delimiter: '\r\n' }));

// Handle incoming data with improved file handling
parser.on('data', (data) => {
    console.log('Raw Data:', data);
    const stringData = data.toString().trim();
    console.log('Cleaned Weight:', stringData);

    try {
        // Create a single file for all readings
        const logFile = path.join(logPath, 'weight_readings.txt');
        const timestamp = new Date().toISOString();
        const logEntry = `${timestamp} - Weight: ${stringData}kg\n`;
        
        // Use synchronous write to ensure data is written immediately
        fs.appendFileSync(logFile, logEntry);
        console.log('Weight logged to:', logFile);
    } catch (error) {
        console.error('Error writing to log file:', error);
    }
});


// Handle errors during data communication
port.on('error', (err) => {
    console.error('Error with the serial port:', err.message);
});

// Handle port closure
port.on('close', () => {
    console.log('Serial port connection stopped');
});
port.on('data', (data) => {
    // console.log('Received data:', data);
    const stringData = data.toString().trim();  // Convert buffer to string and remove extra spaces/newlines
    console.log('Cleaned Weight:', stringData);
});
