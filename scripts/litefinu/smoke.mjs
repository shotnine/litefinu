/*
 * LiteFinU smoke test: opens a built Tizen bundle in headless Chrome that
 * pretends to be a Samsung TV with a USB drive plugged in, then goes from the
 * start screen to the drive, into a folder, and plays a file.
 *
 *   node scripts/litefinu/smoke.mjs dist/legacy      (CHROME=/path/to/chrome)
 *
 * No dependencies: talks to Chrome over its DevTools WebSocket.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(process.argv[2] || 'dist/legacy');
const chrome = process.env.CHROME || 'google-chrome';
const UA =
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Version/5.0 TV Safari/537.36';

/** Runs in the page before the app: just enough of the TV's own APIs. */
function fakeTv() {
    // A phone video: MP4 headers saying 1920x1080, turned 90 degrees
    const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const box = (type, body) => [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
    const matrix = [0, 65536, 0, -65536, 0, 0, 0, 0, 0x40000000];
    const tkhd = [...Array(40).fill(0), ...matrix.flatMap(u32), ...u32(1920 * 65536), ...u32(1080 * 65536)];
    const mp4 = [...box('ftyp', Array(8).fill(0)), ...box('mdat', Array(99).fill(7)), ...box('moov', box('trak', box('tkhd', tkhd)))];
    const stream = { position: 0, readBytes(n) { return mp4.slice(this.position, this.position + n); }, close() {} };
    const file = (name) => ({ name, isDirectory: false, fileSize: mp4.length, openStream: (mode, ok) => setTimeout(ok, 0, stream), toURI: () => `file:///opt/media/USB/${name}` });
    const folders = {
        removable_sda1: [{ name: 'Films', isDirectory: true, toURI: () => 'file:///opt/media/USB/Films' }],
        'removable_sda1/Films': [file('Smoke Test.mp4'), file('notes.txt')]
    };
    window.__opened = [];
    window.__rect = '';
    window.tizen = {
        filesystem: {
            listStorages: (ok) => setTimeout(ok, 0, [
                { label: 'internal', type: 'INTERNAL', state: 'MOUNTED' },
                { label: 'removable_sda1', type: 'EXTERNAL', state: 'MOUNTED' }
            ]),
            resolve: (p, ok, fail) => setTimeout(() => /\.mp4$/.test(p)
                ? ok(file('Smoke Test.mp4'))
                : folders[p] ? ok({ isDirectory: true, listFiles: (done) => setTimeout(done, 0, folders[p]) })
                : fail({ message: 'not found' }), 0),
            addStorageStateChangeListener: () => 1,
            removeStorageStateChangeListener() {}
        },
        tvinputdevice: { registerKey() {}, registerKeyBatch() {}, getSupportedKeys: () => [] }
    };
    let state = 'NONE';
    const avplay = {
        open(url) { window.__opened.push(url); state = 'IDLE'; },
        prepareAsync(ok) { state = 'READY'; setTimeout(ok, 0); },
        setDisplayRect(...rect) { window.__rect = rect.join(); },
        setDisplayMethod(method) { window.__method = method; },
        play() { state = 'PLAYING'; },
        pause() { state = 'PAUSED'; },
        stop() { state = 'IDLE'; },
        close() { state = 'NONE'; },
        getState: () => state,
        getDuration: () => 60000,
        getCurrentTime: () => 1000,
        getTotalTrackInfo: () => [],
        getCurrentStreamInfo: () => []
    };
    window.webapis = { avplay: new Proxy(avplay, { get: (t, k) => t[k] || (() => {}) }) };
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const target = path.join(root, rel === '/' ? 'index.html' : rel);
    try {
        if (!target.startsWith(root + path.sep)) throw new Error('outside');
        const body = await readFile(target);
        res.writeHead(200, { 'content-type': TYPES[path.extname(target)] || 'application/octet-stream' }).end(body);
    } catch {
        res.writeHead(404).end();
    }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const profile = await mkdtemp(path.join(tmpdir(), 'litefinu-smoke-'));
const browser = spawn(chrome, ['--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
    '--window-size=1920,1080', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

const errors = [];
// Whatever happens, never hang the workflow
setTimeout(() => {
    console.error(`FAILED at: ${step} (gave up after 90 s)`);
    browser.kill('SIGKILL');
    process.exit(1);
}, 90000).unref();
let step = 'starting Chrome';
let send;
try {
    const endpoint = await new Promise((resolve, reject) => {
        let text = '';
        browser.on('error', reject);
        browser.on('exit', () => reject(new Error('Chrome closed: ' + text)));
        browser.stderr.on('data', (d) => {
            text += d;
            const m = /DevTools listening on (ws:\S+)/.exec(text);
            if (m) resolve(m[1]);
        });
        setTimeout(() => reject(new Error('Chrome did not start: ' + text)), 30000).unref();
    });
    const { port } = new URL(endpoint);
    const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const waiting = new Map();
    let id = 0;
    ws.onmessage = ({ data }) => {
        const m = JSON.parse(data);
        if (m.method === 'Runtime.exceptionThrown') {
            const d = m.params.exceptionDetails;
            errors.push(d.exception?.description || d.text);
        }
        if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    };
    send = (method, params = {}) => new Promise((resolve, reject) => {
        waiting.set(++id, resolve);
        setTimeout(() => reject(new Error(`no answer to ${method}`)), 15000).unref();
        ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) =>
        (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
    const until = async (what, expression) => {
        step = what;
        for (let i = 0; i < 80; i++) {
            if (await evaluate(expression)) { console.log(`ok   ${what}`); return; }
            await new Promise((r) => setTimeout(r, 250));
        }
        throw new Error('timed out');
    };
    const click = (selector) => `(() => { const el = [...document.querySelectorAll('${selector}')]
        .find((e) => e.offsetParent); if (!el) return false; el.click(); return true; })()`;

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Emulation.setUserAgentOverride', { userAgent: UA, platform: 'Linux armv7l' });
    // The page size of a TV app; full Chrome's own window is shorter than --window-size
    await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${fakeTv})()` });
    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/index.html` });

    await until('start screen offers Browse USB', click('.browse-usb-btn'));
    await until('the USB drive is listed', click('.usb-item[data-name="USB 1 (sda1)"]'));
    // Upstream has its own webOS-only USB item, whose rules once hid this one.
    // Without a server the sidebar itself is hidden, so look at the item's own style.
    await until('USB is in the sidebar',
        `(() => { const el = document.getElementById('sidebar-usb'); return !!el && el.style.display !== 'none' && el.dataset.path === '/usb'; })()`);
    await until('its folder is listed', click('.usb-item[data-name="Films"]'));
    await until('only playable files are shown',
        `document.querySelectorAll('.usb-item').length === 1 && !!document.querySelector('[data-name="Smoke Test.mp4"]')`);
    await until('the file opens in the player', click('.usb-item'));
    await until('the TV player gets the right file', `window.__opened.some((u) => /Smoke(%20| )Test\\.mp4$/.test(u))`);
    await until('a vertical phone video gets an upright picture',
        `window.__rect === '656,0,608,1080' && window.__method === 'PLAYER_DISPLAY_MODE_FULL_SCREEN'`);
    await until('player controls are there, with Rotate', `!!document.querySelector('.player-osd [data-action="rotate"]')`);
    console.log('Smoke test passed');
} catch (err) {
    process.exitCode = 1;
    console.error(`FAILED at: ${step} (${err.message})`);
    if (send) {
        const expression = 'JSON.stringify([innerWidth, innerHeight, window.__opened, window.__rect, window.__method])';
        const seen = await send('Runtime.evaluate', { expression, returnByValue: true }).catch(() => null);
        console.error('Screen, files opened, picture rectangle, method:', seen?.result?.result?.value);
    }
    if (errors.length) console.error('Page errors:\n' + errors.slice(0, 5).join('\n'));
    if (send && process.env.SMOKE_SHOT) {
        const shot = await send('Page.captureScreenshot');
        if (shot.result) await writeFile(process.env.SMOKE_SHOT, Buffer.from(shot.result.data, 'base64'));
    }
} finally {
    const gone = new Promise((r) => browser.once('exit', r));
    browser.kill();
    if (browser.exitCode === null) await gone;
    server.close();
    server.closeAllConnections();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    process.exit();
}
