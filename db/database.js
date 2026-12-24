const mysql = require('mysql');

const host = process.env.DB_HOST || '194.192.64.99';
const port = Number(process.env.DB_PORT) || 3306;
const database = process.env.DB_NAME || 'tps_crm';
const endpoint = `${host}:${port}/${database}`;
const timeout = Number(process.env.DB_CONNECT_TIMEOUT) || 4000;

// Never forward the connection config, SQL text or credentials to DevTools.
function describeError(error) {
    const hints = {
        ER_ACCESS_DENIED_ERROR: 'Check MySQL credentials and allowed client host',
        ER_DBACCESS_DENIED_ERROR: 'Database access denied',
        ER_BAD_DB_ERROR: 'Unknown database',
        ER_NOT_SUPPORTED_AUTH_MODE: 'Unsupported MySQL authentication method',
        ER_TABLEACCESS_DENIED_ERROR: 'Table access denied',
        ER_NO_SUCH_TABLE: 'Table missing',
        ER_BAD_FIELD_ERROR: 'Unknown column',
        ECONNREFUSED: 'Connection refused',
        ETIMEDOUT: 'Connection timed out',
        PROTOCOL_SEQUENCE_TIMEOUT: 'MySQL response timed out',
        PROTOCOL_CONNECTION_LOST: 'Connection lost'
    };
    const code = error.code || 'MYSQL_ERROR';
    return hints[code] ? `${code} (${hints[code]})` : code;
}

function createDatabase(report) {
    // Health checks and weight writes share one connection. The pool replaces
    // lost connections on the next check, including when the scale is idle.
    const pool = mysql.createPool({
        host, port, database,
        user: process.env.DB_USER || 'weight_reader',
        password: process.env.DB_PASSWORD || 'hQ_nX21bc0]6)fBg',
        connectTimeout: timeout,
        acquireTimeout: timeout,
        connectionLimit: 1,
        queueLimit: 10
    });
    let connected = false;
    let checking = false;
    let closed = false;

    function disconnected(error) {
        if (closed) return;
        connected = false;
        report('error', `[DB] DISCONNECTED ${endpoint} | ${describeError(error)}`);
    }

    pool.on('connection', connection => {
        connection.on('error', error => {
            if (error.fatal) disconnected(error);
        });
    });

    function query(sql, values = []) {
        return new Promise((resolve, reject) => {
            pool.query({ sql, values, timeout }, (error, results) => {
                if (error) return reject(error);
                resolve(results);
            });
        });
    }

    async function check() {
        if (checking) {
            report('warn', `[DB] CHECKING ${endpoint} | still waiting for MySQL`);
            return;
        }
        checking = true;
        if (!connected) report('info', `[DB] CONNECTING ${endpoint}`);
        try {
            await query('SELECT 1');
            if (closed) return;
            connected = true;
            report('info', `[DB] CONNECTED ${endpoint} | SELECT 1 succeeded`);
        } catch (error) {
            disconnected(error);
        } finally {
            checking = false;
        }
    }

    async function saveWeight(machine, weight) {
        if (!connected) return 'SKIPPED (MySQL connection unconfirmed)';
        try {
            const rows = await query('SELECT machine_no FROM weighing_log WHERE machine_no = ? LIMIT 1', [machine]);
            if (rows.length) {
                const result = await query('UPDATE weighing_log SET weight = ? WHERE machine_no = ?', [weight, machine]);
                return result.affectedRows ? 'UPDATED' : 'NO MATCH';
            }
            await query('INSERT INTO weighing_log (machine_no, weight) VALUES (?, ?)', [machine, weight]);
            return 'INSERTED';
        } catch (error) {
            if (error.fatal) disconnected(error);
            return `FAILED ${describeError(error)}`;
        }
    }

    function close() {
        closed = true;
        connected = false;
        return new Promise(resolve => pool.end(error => {
            if (error) report('error', `[DB] Close failed: ${describeError(error)}`);
            resolve();
        }));
    }

    return { check, query, saveWeight, close };
}

module.exports = { createDatabase };
