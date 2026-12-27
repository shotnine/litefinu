import assert from 'node:assert/strict';
import test from 'node:test';
import {
    fitRect,
    isSideways,
    nextRotation,
    readMp4Shape,
    readUsbVideoShape,
    shownAspect,
    verticalAspect
} from '../src/tizen/VideoShape.js';

const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const box = (type, body) => [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
const MATRIX = { 0: [65536, 0, 0, 0, 65536], 90: [0, 65536, 0, -65536, 0], 270: [0, -65536, 0, 65536, 0] };
const tkhd = (w, h, turn = 0, version = 0) =>
    box('tkhd', [
        version,
        ...Array(version ? 51 : 39).fill(0),
        ...[...MATRIX[turn], 0, 0, 0, 0x40000000].flatMap(u32),
        ...u32(w * 65536),
        ...u32(h * 65536)
    ]);
const shapeOf = (bytes) => readMp4Shape((at, n) => bytes.slice(at, at + n), bytes.length);

test('reads size and rotation from MP4 headers, wherever the header is', () => {
    const video = (turn, version) => box('moov', [...box('mvhd', Array(100).fill(0)), ...box('trak', tkhd(1920, 1080, turn, version))]);
    const media = box('mdat', Array(500).fill(9));
    assert.deepEqual(shapeOf([...video(90, 0), ...media]), { width: 1920, height: 1080, rotation: 90 });
    assert.deepEqual(shapeOf([...media, ...video(270, 1)]), { width: 1920, height: 1080, rotation: 270 });
    assert.deepEqual(shapeOf(video(0, 0)), { width: 1920, height: 1080, rotation: 0 });
});

test('skips audio tracks and 64-bit boxes', () => {
    const big = [...u32(1), ...[...'mdat'].map((c) => c.charCodeAt(0)), ...u32(0), ...u32(26), ...Array(10).fill(0)];
    const moov = box('moov', [...box('trak', tkhd(0, 0)), ...box('trak', tkhd(720, 1280))]);
    assert.deepEqual(shapeOf([...big, ...moov]), { width: 720, height: 1280, rotation: 0 });
});

test('gives up quietly on files that are not MP4', async () => {
    assert.equal(shapeOf([]), null);
    assert.equal(shapeOf(Array(300).fill(0)), null);
    assert.equal(shapeOf(Array(300).fill(255)), null);
    assert.equal(await readUsbVideoShape('removable_sda1/a.mkv'), null);
    assert.equal(await readUsbVideoShape('removable_sda1/a.mp4'), null, 'no Tizen API here');
});

test('only vertical video is taken out of the hands of the TV', () => {
    assert.equal(verticalAspect('auto', 16 / 9), 0);
    assert.equal(verticalAspect('auto', 0), 0);
    assert.equal(verticalAspect('auto', 0.5625), 0.5625);
    assert.equal(verticalAspect('stretch', 0.5625), 0);
    assert.equal(verticalAspect('video_aspect_ratio', 0.5625), 0);
    // "Vertical" is always upright, whatever the file claims
    assert.equal(verticalAspect('vertical', 0), 0.5625);
    assert.equal(verticalAspect('vertical', 4 / 3), 0.75);
    assert.equal(verticalAspect('vertical', 0.75), 0.75);
});

test('fits a shape in the middle of the screen', () => {
    assert.deepEqual(fitRect(9 / 16, 1920, 1080), { x: 656, y: 0, width: 608, height: 1080 });
    assert.deepEqual(fitRect(2.4, 1920, 1080), { x: 0, y: 140, width: 1920, height: 800 });
    assert.deepEqual([90, -90, 270, 0, 180, undefined].map(isSideways), [true, true, true, false, false, false]);
});

function avplay(video) {
    const av = {
        rect: null, method: null, state: 'NONE',
        open() { av.state = 'IDLE'; },
        prepareAsync: (ok) => ok(),
        play() { av.state = 'PLAYING'; },
        getState: () => av.state,
        getDuration: () => 1000,
        getTotalTrackInfo: () => [],
        getCurrentStreamInfo: () => [{ type: 'VIDEO', index: 0, extra_info: JSON.stringify(video) }],
        setDisplayRect: (...r) => { av.rect = r; },
        setDisplayMethod: (m) => { av.method = m; }
    };
    return new Proxy(av, { get: (t, k) => t[k] ?? (() => {}), set: (t, k, v) => ((t[k] = v), true) });
}

test('USB player sizes vertical video itself, also after Rotate', async () => {
    globalThis.window = globalThis;
    globalThis.innerWidth = 1920;
    globalThis.innerHeight = 1080;
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.document = { addEventListener() {}, documentElement: {}, getElementById: () => ({}), createElement: () => ({ style: {} }), body: {} };
    const { UsbAvPlayer } = await import('../src/tizen/UsbAvPlayer.js');
    const UPRIGHT = [656, 0, 608, 1080];
    const FULL = [0, 0, 1920, 1080];

    globalThis.webapis = { avplay: avplay({ Width: '1080', Height: '1920' }) };
    let player = new UsbAvPlayer();
    await player.load({ path: '/a.mkv' });
    assert.deepEqual(webapis.avplay.rect, UPRIGHT);
    assert.equal(webapis.avplay.method, 'PLAYER_DISPLAY_MODE_FULL_SCREEN');

    globalThis.webapis = { avplay: avplay({ Width: '1920', Height: '1080' }) };
    player = new UsbAvPlayer();
    await player.load({ path: '/b.mkv' });
    assert.deepEqual(webapis.avplay.rect, FULL);
    assert.equal(webapis.avplay.method, 'PLAYER_DISPLAY_MODE_LETTER_BOX');
    player.setRotation(90);
    assert.deepEqual(webapis.avplay.rect, UPRIGHT);
    player.setRotation(180);
    assert.deepEqual(webapis.avplay.rect, FULL);
    player.setAspectRatio('vertical');
    assert.deepEqual(webapis.avplay.rect, UPRIGHT);
});

test('server player uses the rotation Jellyfin reports', async () => {
    const { TizenAVPlayer } = await import('../src/player/core/TizenAVPlayer.js');
    const show = (stream, mode, live) => {
        const av = avplay(live || {});
        const player = Object.create(TizenAVPlayer.prototype);
        Object.assign(player, {
            _avplay: av, _aspectRatio: mode, container: null,
            _currentPlayOptions: { mediaSource: { MediaStreams: [{ Type: 'Video', ...stream }] } }
        });
        av.state = 'READY';
        player._applyDisplayGeometry();
        return [av.rect[2], av.rect[3], av.method.replace('PLAYER_DISPLAY_MODE_', '')];
    };
    const phone = { Width: 1920, Height: 1080, AspectRatio: '16:9', Rotation: -90 };
    assert.deepEqual(show(phone, 'auto'), [608, 1080, 'FULL_SCREEN']);
    // Transcoded: the server already turned it
    assert.deepEqual(show(phone, 'auto', { Width: 1080, Height: 1920 }), [608, 1080, 'FULL_SCREEN']);
    assert.deepEqual(show({ Width: 1080, Height: 1920, AspectRatio: '9:16' }, 'auto'), [608, 1080, 'FULL_SCREEN']);
    assert.deepEqual(show({ Width: 1920, Height: 1080, AspectRatio: '16:9' }, 'auto'), [1920, 1080, 'LETTER_BOX']);
    assert.deepEqual(show({ Width: 1920, Height: 1080, AspectRatio: '16:9' }, 'vertical'), [608, 1080, 'FULL_SCREEN']);
    assert.deepEqual(show(phone, 'stretch'), [1920, 1080, 'FULL_SCREEN']);
});

test('Rotate starts with the turn the file asks for and then goes round', () => {
    assert.equal(nextRotation(0, 0), 90);
    assert.equal(nextRotation(0, -90), 90);
    assert.equal(nextRotation(0, 90), 270);
    assert.equal(nextRotation(270, 90), 0);
    assert.equal(nextRotation(90, 90), 180);
    // A vertical video is turned to stand upright; a landscape one swaps
    assert.equal(shownAspect(0.5, 90), 0.5);
    assert.equal(shownAspect(2, 90), 0.5);
    assert.equal(shownAspect(2, 180), 2);
});

test('server player: Rotate stands a sideways vertical video up and remembers it', async () => {
    const saved = new Map();
    globalThis.localStorage = {
        getItem: (k) => (saved.has(k) ? saved.get(k) : null),
        setItem: (k, v) => saved.set(k, String(v)),
        removeItem: (k) => saved.delete(k)
    };
    const { TizenAVPlayer } = await import('../src/player/core/TizenAVPlayer.js');
    const open = (id, stream) => {
        const calls = [];
        const av = {
            getState: () => 'PLAYING',
            setDisplayRotation: (r) => calls.push(r.replace('PLAYER_DISPLAY_ROTATION_', '')),
            setDisplayRect: (...r) => calls.push(r.join()),
            setDisplayMethod: () => {}
        };
        const player = Object.assign(Object.create(TizenAVPlayer.prototype), {
            _avplay: av, _aspectRatio: 'auto', container: null,
            _currentPlayOptions: { item: { Id: id }, mediaSource: { MediaStreams: [{ Type: 'Video', ...stream }] } }
        });
        player._applyDisplayGeometry();
        return { player, av, calls };
    };
    const tall = { Width: 1083, Height: 2320, AspectRatio: '27:58', Codec: 'h264' };
    const upright = '709,0,503,1080';

    const a = open('a', tall);
    assert.deepEqual(a.calls, [upright]);
    assert.equal(a.player.rotate(), 90);
    assert.deepEqual(a.calls.slice(1), ['90', upright], 'turned first, then sized');

    assert.deepEqual(open('a', tall).calls, ['90', upright], 'remembered');
    assert.deepEqual(open('b', tall).calls, ['90', upright], 'same kind of video');
    assert.deepEqual(open('c', { Width: 1920, Height: 1080, Codec: 'h264' }).calls, ['0,0,1920,1080'], 'films are left alone');

    const again = open('a', tall);
    assert.deepEqual([again.player.rotate(), again.player.rotate(), again.player.rotate()], [180, 270, 0]);
    assert.equal(again.calls.at(-2), 'NONE');

    const old = open('d', tall);
    old.av.setDisplayRotation = () => { throw new Error('NotSupportedError'); };
    const before = [...saved];
    assert.equal(old.player.rotate(), null);
    assert.deepEqual([...saved], before, 'nothing remembered when the TV refuses');
});
