import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = globalThis;
globalThis.innerWidth = 1920;
globalThis.innerHeight = 1080;
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.document = {
    _els: {},
    getElementById(id) {
        return this._els[id] || null;
    },
    createElement() {
        return { style: {}, setAttribute() {} };
    },
    body: {
        appendChild(el) {
            globalThis.document._els[el.id] = el;
            el.parentNode = { removeChild: () => delete globalThis.document._els[el.id] };
        }
    }
};

// ============================================================================
// Mock AVPlay: records calls, refuses calls while a seek is in flight the
// way the real one does, and lets the test land seeks by hand
// ============================================================================
function createAvplay({ refuse = [] } = {}) {
    const av = {
        calls: [],
        state: 'NONE',
        listener: null,
        seekCallbacks: [],
        rotationSupported: true,
        open(url) {
            av.calls.push(['open', url]);
            if (refuse.includes(url)) throw new Error('PLAYER_ERROR_INVALID_URI');
            av.state = 'IDLE';
        },
        close() {
            av.state = 'NONE';
        },
        stop() {
            av.state = 'IDLE';
        },
        setListener(l) {
            av.listener = l;
        },
        setDisplayRect() {},
        setDisplayMethod(m) {
            av.calls.push(['setDisplayMethod', m]);
        },
        setDisplayRotation(r) {
            if (!av.rotationSupported) throw new Error('NotSupportedError');
            av.calls.push(['setDisplayRotation', r]);
        },
        setExternalSubtitlePath(p) {
            av.calls.push(['setExternalSubtitlePath', p]);
        },
        prepareAsync(ok) {
            av.state = 'READY';
            setTimeout(ok, 0);
        },
        getDuration: () => 600000,
        play() {
            av.guard('play');
            av.state = 'PLAYING';
        },
        pause() {
            av.guard('pause');
            av.state = 'PAUSED';
        },
        getState: () => av.state,
        seekTo(ms, ok, err) {
            av.guard('seekTo');
            av.seeking = true;
            av.calls.push(['seekTo', ms]);
            av.seekCallbacks.push(() => {
                av.seeking = false;
                ok();
            });
        },
        landSeek() {
            av.seekCallbacks.shift()();
        },
        guard(name) {
            if (av.seeking) throw new Error(name + ' during seek');
        },
        getTotalTrackInfo: () => [
            { index: 0, type: 'VIDEO', extra_info: '{}' },
            { index: 1, type: 'AUDIO', extra_info: '{"language":"eng","channels":"6","fourCC":"AC3"}' },
            { index: 2, type: 'AUDIO', extra_info: '{"language":"jpn","channels":"2","fourCC":"AAC"}' },
            { index: 3, type: 'TEXT', extra_info: '{"track_lang":"eng","subtitle_type":"srt"}' }
        ],
        getCurrentStreamInfo: () => [{ index: 1, type: 'AUDIO' }],
        setSelectTrack(type, index) {
            av.guard('setSelectTrack');
            if (av.state === 'READY') throw new Error('setSelectTrack in READY');
            av.calls.push(['setSelectTrack', type, index]);
        },
        setSilentSubtitle(silent) {
            av.guard('setSilentSubtitle');
            if (av.state === 'READY') throw new Error('setSilentSubtitle in READY');
            av.calls.push(['setSilentSubtitle', silent]);
        },
        setSubtitlePosition(ms) {
            av.calls.push(['setSubtitlePosition', ms]);
        },
        setSpeed(s) {
            av.calls.push(['setSpeed', s]);
        },
        suspend() {},
        restore() {}
    };
    return av;
}

const { UsbAvPlayer, mapTracks, SIDECAR_SUBTITLE_INDEX } = await import('../src/tizen/UsbAvPlayer.js');

function newPlayer(options) {
    const av = createAvplay(options);
    globalThis.webapis = { avplay: av };
    return { av, player: new UsbAvPlayer() };
}

const source = {
    path: '/opt/media/USBDriveA1/Movie.mkv',
    uri: 'file:///opt/media/USBDriveA1/Movie.mkv'
};

test('maps AVPlay tracks to Jellyfin-shaped streams', () => {
    const { audio, text } = mapTracks(createAvplay().getTotalTrackInfo());
    assert.deepEqual(
        audio.map((a) => [a.Index, a.DisplayTitle]),
        [
            [1, 'ENG AC3 6ch'],
            [2, 'JPN AAC 2ch']
        ]
    );
    assert.equal(text.length, 1);
    assert.equal(text[0].Index, 3);
    assert.equal(text[0].Language, 'eng');
});

test('loads, reads tracks after play and starts with embedded subtitles off', async () => {
    const { av, player } = newPlayer();
    const events = [];
    player.on('playing', () => events.push('playing'));
    await player.load({ ...source });
    assert.equal(av.state, 'PLAYING');
    assert.deepEqual(events, ['playing']);
    assert.equal(player.getDurationTicks(), 600000 * 10000);
    assert.equal(player.getAudioTracks().length, 2);
    assert.equal(player.getCurrentAudioStreamIndex(), 1);
    assert.equal(player.getCurrentSubtitleStreamIndex(), -1);
    assert.ok(av.calls.some((c) => c[0] === 'setSilentSubtitle' && c[1] === true));
});

test('falls back to the file:// URI when the path is refused', async () => {
    const { av, player } = newPlayer({ refuse: [source.path] });
    await player.load({ ...source });
    const opens = av.calls.filter((c) => c[0] === 'open').map((c) => c[1]);
    assert.deepEqual(opens, [source.path, source.uri]);
    assert.equal(av.state, 'PLAYING');
});

test('a sidecar subtitle file is the only subtitle and starts on', async () => {
    const { av, player } = newPlayer();
    await player.load({ ...source, subtitlePath: '/opt/media/USBDriveA1/Movie.srt', subtitleName: 'Movie.srt' });
    assert.ok(av.calls.some((c) => c[0] === 'setExternalSubtitlePath'));
    const subs = player.getSubtitleTracks();
    assert.equal(subs.length, 1);
    assert.equal(subs[0].Index, SIDECAR_SUBTITLE_INDEX);
    assert.equal(subs[0].DisplayTitle, 'Movie.srt');
    assert.equal(player.getCurrentSubtitleStreamIndex(), SIDECAR_SUBTITLE_INDEX);
});

test('seeks collapse while one is in flight; pause and track changes wait for it', async () => {
    const { av, player } = newPlayer();
    await player.load({ ...source });
    const seeked = [];
    player.on('seeked', (e) => seeked.push(e.positionTicks));

    player.pause();
    player.seek(100000 * 10000);
    assert.equal(player.isSeeking(), true);
    player.seek(200000 * 10000);
    player.seek(300000 * 10000);
    player.unpause();
    player.setAudioStreamIndex(2);
    player.setSubtitleStreamIndex(3);
    assert.equal(player.getCurrentPositionTicks(), 300000 * 10000);

    av.landSeek();
    assert.equal(player.isSeeking(), true, 'queued seek starts next');
    av.landSeek();
    assert.equal(player.isSeeking(), false);

    assert.deepEqual(
        av.calls.filter((c) => c[0] === 'seekTo').map((c) => c[1]),
        [100000, 300000]
    );
    assert.deepEqual(seeked, [300000 * 10000]);
    assert.equal(av.state, 'PLAYING');
    assert.equal(player.getCurrentAudioStreamIndex(), 2);
    assert.equal(player.getCurrentSubtitleStreamIndex(), 3);
    assert.ok(av.calls.some((c) => c[0] === 'setSelectTrack' && c[1] === 'TEXT' && c[2] === 3));
});

test('resume position seeks after start', async () => {
    const { av, player } = newPlayer();
    await player.load({ ...source, startMs: 90000 });
    assert.deepEqual(
        av.calls.filter((c) => c[0] === 'seekTo').map((c) => c[1]),
        [90000]
    );
});

test('rotation cycles through AVPlay rotations and reports unsupported TVs', async () => {
    const { av, player } = newPlayer();
    await player.load({ ...source, rotation: 90 });
    assert.ok(av.calls.some((c) => c[0] === 'setDisplayRotation' && c[1] === 'PLAYER_DISPLAY_ROTATION_90'));
    assert.equal(player.setRotation(180), true);
    assert.equal(player.getRotation(), 180);
    av.rotationSupported = false;
    assert.equal(player.setRotation(270), false);
    assert.equal(player.getRotation(), 180);
});

test('aspect ratio, speed and subtitle offset map to AVPlay calls', async () => {
    const { av, player } = newPlayer();
    await player.load({ ...source });
    player.setAspectRatio('stretch');
    assert.equal(player.getAspectRatio(), 'stretch');
    assert.ok(av.calls.some((c) => c[0] === 'setDisplayMethod' && c[1] === 'PLAYER_DISPLAY_MODE_FULL_SCREEN'));
    assert.equal(player.isPlaybackSpeedSupported(1.5), false);
    player.setPlaybackSpeed(2);
    assert.equal(player.getPlaybackSpeed(), 2);
    player.setSubtitleOffset(-1.5);
    assert.ok(av.calls.some((c) => c[0] === 'setSubtitlePosition' && c[1] === -1500));
});
