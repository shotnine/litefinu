import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.document = {
    getElementById: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, canPlayType: () => '' })
};

const { UsbPlayer } = await import('../src/tizen/UsbPlayer.js');

/** Fake engine with the UsbAvPlayer/UsbHtmlPlayer interface. */
function fakeEngine(kind, speeds, { failLoad = false } = {}) {
    const e = {
        kind, loads: [], speed: 1, ms: 0, paused: false, started: false, detached: 0, listeners: {},
        on(ev, h) { (this.listeners[ev] = this.listeners[ev] || []).push(h); },
        emit(ev, d) { (this.listeners[ev] || []).forEach((h) => h(d)); },
        isSupported: () => true,
        isStarted() { return this.started; },
        load(src) {
            this.loads.push(src);
            if (failLoad) return Promise.reject(new Error('cannot open'));
            this.started = true; this.ms = src.startMs || 0; this.speed = 1; this.paused = false;
            return Promise.resolve();
        },
        stop() { this.started = false; },
        destroy() {},
        isPlaybackSpeedSupported: (s) => speeds(s),
        setPlaybackSpeed(s) { this.speed = s; },
        getPlaybackSpeed() { return this.speed; },
        getCurrentPositionTicks() { return this.ms * 10000; },
        isPaused() { return this.paused; },
        pause() { this.paused = true; },
        getCurrentSubtitleStreamIndex: () => -1,
        setSubtitleStreamIndex() {},
        getSubtitleTracks: () => [],
        getSubtitleOffset: () => 0,
        setSubtitleOffset() {},
        getAspectRatio: () => 'auto',
        setAspectRatio() {},
        getRotation: () => 0,
        getCurrentAudioStreamIndex: () => -1,
        getBackendType: () => (kind === 'avplay' ? 'tizen' : 'html5'),
        _removeObject() { this.detached++; },
        removeVideoElement() { this.detached++; }
    };
    return e;
}

function makePlayer(opts = {}) {
    const p = new UsbPlayer();
    const av = fakeEngine('avplay', (s) => [1, 2, 4, 8].includes(s), opts.av);
    const html = fakeEngine('html5', (s) => s >= 0.25 && s <= 4, opts.html);
    p._engines = { avplay: av, html5: html };
    p._kind = opts.kind || 'avplay';
    return { p, av, html };
}

test('UsbPlayer: a fractional speed reopens the file in HTML5 at the same position', async () => {
    const { p, av, html } = makePlayer();
    const changes = [];
    p.on('enginechange', (d) => changes.push(d));
    await p.load({ path: '/a.mkv', startMs: 0 });
    av.ms = 125000;
    av.paused = true;

    p.setPlaybackSpeed(1.3);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(p._kind, 'html5');
    assert.equal(html.loads[0].startMs, 125000);
    assert.equal(html.speed, 1.3);
    assert.equal(html.paused, true);
    assert.equal(p.getPlaybackSpeed(), 1.3);
    assert.equal(av.started, false);
    assert.ok(av.detached > 0);
    assert.deepEqual(changes, [{ engine: 'html5', reason: 'speed' }]);
});

test('UsbPlayer: an integer speed stays on AVPlay', async () => {
    const { p, av, html } = makePlayer();
    await p.load({ path: '/a.mkv' });
    p.setPlaybackSpeed(2);
    assert.equal(p._kind, 'avplay');
    assert.equal(av.speed, 2);
    assert.equal(html.loads.length, 0);
});

test('UsbPlayer: 8x from HTML5 goes back to AVPlay', async () => {
    const { p, av } = makePlayer({ kind: 'html5' });
    await p.load({ path: '/a.mkv' });
    p.setPlaybackSpeed(8);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(p._kind, 'avplay');
    assert.equal(av.speed, 8);
});

test('UsbPlayer: HTML5 that cannot open the file falls back to AVPlay', async () => {
    const { p, av } = makePlayer({ kind: 'html5', html: { failLoad: true } });
    const changes = [];
    p.on('enginechange', (d) => changes.push(d));
    await p.load({ path: '/a.mkv' });
    assert.equal(p._kind, 'avplay');
    assert.equal(av.loads.length, 1);
    assert.deepEqual(changes, [{ engine: 'avplay', reason: 'fallback' }]);
});

test('UsbPlayer: a failed switch reopens in AVPlay at 1x', async () => {
    const { p, av } = makePlayer({ html: { failLoad: true } });
    const changes = [];
    p.on('enginechange', (d) => changes.push(d));
    await p.load({ path: '/a.mkv' });
    av.ms = 60000;
    p.setPlaybackSpeed(1.5);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(p._kind, 'avplay');
    assert.equal(av.loads[1].startMs, 60000);
    assert.equal(p.getPlaybackSpeed(), 1);
    assert.deepEqual(changes, [{ engine: 'avplay', reason: 'switchfailed' }]);
});

test('UsbPlayer: speed is kept for the next file when the engine can play it', async () => {
    const { p, html } = makePlayer({ kind: 'html5' });
    await p.load({ path: '/a.mkv' });
    p.setPlaybackSpeed(1.2);
    await p.load({ path: '/b.mkv' });
    assert.equal(html.speed, 1.2);
});
