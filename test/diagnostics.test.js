const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const mysql = require('mysql');
const { createDatabase } = require('../db/database');

test('the installer defaults to the reachable MySQL endpoint and permits overrides', () => {
    const source = fs.readFileSync(require.resolve('../db/database'), 'utf8');
    function readPoolSettings(env) {
        const module = {};
        let settings;
        const driver = { createPool(options) { settings = options; return new EventEmitter(); } };
        vm.runInNewContext(source, { require: () => driver, process: { env }, module });
        module.exports.createDatabase(() => {});
        return [settings.host, settings.port];
    }
    assert.deepEqual(readPoolSettings({}), ['194.192.64.99', 3306]);
    assert.deepEqual(readPoolSettings({ DB_HOST: 'localhost', DB_PORT: '3307' }), ['localhost', 3307]);
});

function mockDatabase(t) {
    const pool = new EventEmitter();
    const messages = [];
    const queries = [];
    pool.query = (options, done) => queries.push({ ...options, done });
    pool.end = done => done();
    t.mock.method(mysql, 'createPool', () => pool);
    const db = createDatabase((level, message) => messages.push(message));
    return { db, messages, queries };
}

test('a pending check does not queue another probe, and failed login can recover', async t => {
    const { db, messages, queries } = mockDatabase(t);
    const first = db.check();
    await db.check();
    assert.equal(queries.length, 1);
    assert.equal(queries[0].sql, 'SELECT 1');
    assert.match(messages.at(-1), /CHECKING/);
    queries.shift().done({ code: 'ER_ACCESS_DENIED_ERROR', message: 'private details' });
    await first;
    assert.match(messages.at(-1), /DISCONNECTED.*ER_ACCESS_DENIED_ERROR/);
    assert.doesNotMatch(messages.join(' '), /private details/);
    assert.match(await db.saveWeight('COM50', '1.00'), /SKIPPED/);
    const retry = db.check();
    queries.shift().done(null, [{ 1: 1 }]);
    await retry;
    assert.match(messages.at(-1), /CONNECTED .*SELECT 1 succeeded/);
    await db.close();
});

test('weight saves report insert, update and permission failures separately', async t => {
    const { db, queries } = mockDatabase(t);
    const check = db.check();
    queries.shift().done(null, []);
    await check;
    for (const exists of [false, true]) {
        const saving = db.saveWeight('PP ROLLENTRY', '37.22');
        queries.shift().done(null, exists ? [{}] : []);
        await Promise.resolve();
        const write = queries.shift();
        assert.match(write.sql, exists ? /^UPDATE/ : /^INSERT/);
        assert.deepEqual(write.values, exists ? ['37.22', 'PP ROLLENTRY'] : ['PP ROLLENTRY', '37.22']);
        write.done(null, { affectedRows: 1 });
        assert.equal(await saving, exists ? 'UPDATED' : 'INSERTED');
    }
    const denied = db.saveWeight('COM1', '1.00');
    queries.shift().done({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
    assert.match(await denied, /FAILED ER_TABLEACCESS_DENIED_ERROR/);
    await db.close();
});

test('startup without a scale, five-second diagnostics, manual port and stable weight', async t => {
    const { queries } = mockDatabase(t);
    const app = Object.assign(new EventEmitter(), { whenReady: () => Promise.resolve(), quit() {} });
    const ipcMain = new EventEmitter();
    const handlers = {};
    ipcMain.handle = (name, callback) => { handlers[name] = callback; };
    const messages = [];
    const intervals = new Map();
    const timeouts = new Map();
    const ports = [];
    const flush = () => new Promise(resolve => setImmediate(resolve));
    class BrowserWindow extends EventEmitter {
        webContents = Object.assign(new EventEmitter(), {
            isDestroyed: () => false,
            send(channel, data) {
                if (channel === 'diagnostic') messages.push(data.message);
            }
        });
        loadFile() { this.webContents.emit('did-finish-load'); }
    }
    class SerialPort extends EventEmitter {
        static async list() { return []; }
        constructor({ path }) {
            super();
            this.path = path;
            ports.push(this);
        }
        open(done) { this.isOpen = true; done(); }
        close(done) { this.isOpen = false; this.emit('close'); done(); }
        pipe(parser) { this.parser = parser; return parser; }
    }
    const mocks = {
        electron: { app, ipcMain, BrowserWindow },
        serialport: { SerialPort },
        'electron-store': class { get() { return 'CHIRAG'; } },
        'electron-updater': { autoUpdater: { on() {}, checkForUpdatesAndNotify() {} } },
        'electron-log': { info() {}, transports: { file: {} } },
        fs: { existsSync: () => true, writeFileSync() {}, appendFileSync() { throw Error('disk full'); } },
        './db/database': { createDatabase }
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../main'), 'utf8'), {
        require: name => mocks[name] || require(name),
        __dirname, process,
        setInterval(fn, ms) { intervals.set(ms, fn); return ms; },
        setTimeout(fn, ms) { timeouts.set(ms, fn); return ms; },
        clearInterval: id => intervals.delete(id),
        clearTimeout: id => timeouts.delete(id)
    });
    await flush();
    assert.match(messages.join(' '), /No COM1-COM50 device detected/);
    queries.shift().done(null, []);
    await flush();
    messages.length = 0;
    intervals.get(5000)();
    queries.shift().done(null, []);
    await flush();
    assert.match(messages.join(' '), /\[DB\] CONNECTED/);
    assert.match(messages.join(' '), /\[Serial\] DISCONNECTED/);
    const list = await handlers['get-available-ports']();
    assert.equal(list.ports.length, 50);
    list.ports.forEach((port, i) => assert.equal(port.path, 'COM' + (i + 1)));
    ipcMain.emit('select-port', {}, 'COM51');
    ipcMain.emit('select-port', {}, 'COM50');
    await flush();
    assert.equal(ports.length, 1);
    assert.equal(ports[0].path, 'COM50');
    assert.equal(timeouts.has(5000), false);
    for (let i = 0; i < 10; i++) ports[0].parser.emit('data', '+003722');
    timeouts.get(1000)();
    const read = queries.shift();
    assert.deepEqual(read.values, ['CHIRAG']);
    read.done(null, []);
    await flush();
    const insert = queries.shift();
    assert.deepEqual(insert.values, ['CHIRAG', '37.22']);
    insert.done(null, { affectedRows: 1 });
    await flush();
    messages.length = 0;
    intervals.get(5000)();
    assert.match(messages.join(' '), /Last weighing_log write: INSERTED.*CHIRAG.*37.22/);
    assert.match(messages.join(' '), /CONNECTED COM50/);
});

test('the active HTML forwards the port choice and prints diagnostics to DevTools', async () => {
    const ipcRenderer = new EventEmitter();
    const ports = Array.from({ length: 50 }, (_, i) => ({ path: 'COM' + (i + 1) }));
    ipcRenderer.invoke = async channel => channel === 'get-available-ports' ? { ports, selected: 'COM1' } : null;
    const sent = [];
    ipcRenderer.send = (...args) => sent.push(args);
    const elements = {};
    const document = {
        getElementById(id) {
            return elements[id] ??= {
                options: [],
                appendChild(option) { this.options.push(option); },
                addEventListener(name, listener) { this[name] = listener; }
            };
        },
        createElement: () => ({})
    };
    const printed = [];
    const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
    vm.runInNewContext(html.split('<script>')[1].split('</script>')[0], {
        require: () => ({ ipcRenderer }), document,
        console: { error: message => printed.push(message), info: message => printed.push(message) }
    });
    await new Promise(resolve => setImmediate(resolve));
    const select = elements['port-select'];
    assert.equal(select.options.length, 50);
    assert.equal(select.value, 'COM1');
    select.change({ target: { value: 'COM50' } });
    assert.deepEqual(sent, [['select-port', 'COM50']]);
    ipcRenderer.emit('diagnostic', {}, { level: 'info', message: '[DB] CONNECTED' });
    ipcRenderer.emit('diagnostic', {}, { level: 'error', message: '[DB] DISCONNECTED' });
    assert.deepEqual(printed, ['[DB] CONNECTED', '[DB] DISCONNECTED']);
});
