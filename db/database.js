const mysql = require('mysql');

let connection;
let keepAliveInterval; // To manage the keep-alive timer

function connectToDatabase() {
    return new Promise((resolve, reject) => {
        // If connection exists and is valid, reuse it
        if (connection && connection.state === 'authenticated') {
            return resolve(connection);
        }

        console.log('Creating new database connection...');
        connection = mysql.createConnection({
            host: '194.192.64.99',
            port: 3306,
            user: 'rohan',
            password: 'ROHAN', // Ensure this is correct; empty password might be a security risk
            database: 'tps_crm',
            connectTimeout: parseInt(process.env.DB_CONNECT_TIMEOUT, 10) || 10000
        });

        connection.connect((err) => {
            if (err) {
                connection = null;
                console.error('Initial connection failed:', err);
                return reject(err);
            }
            console.log('Connected to database');
            startKeepAlive(); // Start pinging to keep connection alive
            resolve(connection);
        });

        // Handle connection errors
        connection.on('error', (err) => {
            console.error('Database connection error:', err);
            if (err.fatal || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT') {
                connection = null; // Invalidate connection
                console.log('Connection lost. Will reconnect silently on next query.');
                stopKeepAlive(); // Stop pinging the dead connection
            }
        });
    });
}

// Start periodic pings to keep the connection alive
function startKeepAlive() {
    if (keepAliveInterval) return; // Avoid multiple intervals
    const intervalMs = 30000; // Ping every 30 seconds (adjust based on server timeout)
    keepAliveInterval = setInterval(() => {
        if (connection && connection.state === 'authenticated') {
            connection.ping((err) => {
                if (err) {
                    console.error('Ping failed:', err);
                    connection = null; // Invalidate on failure
                    stopKeepAlive(); // Stop pinging
                    console.log('Connection lost during ping. Will reconnect on next query.');
                } else {
                    console.log('Ping successful, connection alive');
                }
            });
        }
    }, intervalMs);
}

// Stop the keep-alive pings
function stopKeepAlive() {
    if (keepAliveInterval) {
        clearInterval(keepAliveInterval);
        keepAliveInterval = null;
    }
}

// Explicitly close the connection (call this when app closes)
function closeDatabaseConnection() {
    return new Promise((resolve, reject) => {
        if (!connection || connection.state === 'disconnected') {
            console.log('No active connection to close');
            return resolve();
        }
        stopKeepAlive(); // Stop pinging before closing
        connection.end((err) => {
            if (err) {
                console.error('Error closing database connection:', err);
                return reject(err);
            }
            connection = null;
            console.log('Database connection closed');
            resolve();
        });
    });
}

function queryDatabase(db, sqlQuery) {
    return new Promise(async (resolve, reject) => {
        // Reconnect if connection is invalid
        if (!db || db.state === 'disconnected' || db.state === 'protocol_error') {
            try {
                console.log('Connection invalid. Reconnecting...');
                db = await connectToDatabase();
            } catch (err) {
                return reject(err);
            }
        }

        db.query(sqlQuery, (err, results) => {
            if (err) {
                if (err.fatal || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT') {
                    connection = null; // Invalidate connection
                    console.log('Query failed due to connection issue. Will reconnect on next attempt.');
                    stopKeepAlive(); // Stop pinging if connection is lost
                }
                return reject(err);
            }
            resolve(results);
        });
    });
}

module.exports = { connectToDatabase, queryDatabase, closeDatabaseConnection };