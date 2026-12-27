/*
 * ============================================================================
 * UsbPlayer - picks the engine for USB playback and swaps it on the fly
 * ============================================================================
 *
 * The USB page and its OSD talk to this object; it forwards every call to
 * one of two engines with the same interface:
 *   - UsbAvPlayer   (Samsung AVPlay): plays the most formats, embedded
 *                   subtitles and audio tracks, but only 1x/2x/4x/8x speed
 *   - UsbHtmlPlayer (<video>): any speed from 0.25x to 4x
 *
 * The engine starts as AVPlay, or HTML5 when the Player backend setting is
 * HTML5. Picking a speed the current engine cannot play reopens the file in
 * the other one at the same position. If HTML5 cannot open a file, AVPlay
 * takes over.
 * ============================================================================
 */

import { logger } from '../utils/Logger.js';
import { PlayerSettings } from '../utils/PlayerSettings.js';
import { UsbAvPlayer, SIDECAR_SUBTITLE_INDEX } from './UsbAvPlayer.js';
import { UsbHtmlPlayer } from './UsbHtmlPlayer.js';

const log = logger.create('UsbPlayer');
const TICKS_PER_MS = 10000;

/** Calls passed straight to the active engine. */
const DELEGATED = [
    'getCurrentPositionTicks', 'getDurationTicks', 'getCurrentTime', 'getDuration',
    'isPaused', 'isSeeking', 'play', 'pause', 'unpause', 'togglePlay', 'seek', 'seekRelative',
    'getAudioTracks', 'getSubtitleTracks', 'getCurrentAudioStreamIndex', 'getCurrentSubtitleStreamIndex',
    'getCurrentSecondarySubtitleStreamIndex', 'setAudioStreamIndex', 'setSubtitleStreamIndex',
    'setSecondarySubtitleStreamIndex', 'setSubtitleOffset', 'getSubtitleOffset', 'refreshSubtitles',
    'getSubtitleRendererName', 'getChapters', 'nextChapter', 'previousChapter',
    'getAspectRatio', 'setRotation', 'getRotation',
    'getVolume', 'setVolume', 'isMuted', 'setMuted', 'toggleMute', 'isFullscreen', 'toggleFullscreen',
    'isCurrentMediaHDR', 'isCurrentMediaDolbyVision', 'getCurrentMediaSource', 'getMaxBitrate',
    'getBackendType', 'suspend', 'restore'
];

/** Events forwarded from whichever engine is active. */
const EVENTS = [
    'buffering', 'timeupdate', 'ended', 'subtitlechange', 'subtitlerefresh', 'error', 'durationchange',
    'loadedmetadata', 'play', 'playing', 'pause', 'seek', 'seeked', 'mediastreamschange', 'volumechange'
];

export class UsbPlayer {
    constructor() {
        this.queuesPostSeekPlay = true;
        // Read by AspectRatioMenu
        this.offersVertical = true;
        this._listeners = {};
        this._engines = { avplay: new UsbAvPlayer(), html5: new UsbHtmlPlayer() };
        this._kind = PlayerSettings.get('playerBackend') === 'html5' || !this._engines.avplay.isSupported()
            ? 'html5'
            : 'avplay';
        this._source = null;
        this._speed = 1;
        this._started = false;
        this._switching = null;

        Object.keys(this._engines).forEach((kind) => {
            const engine = this._engines[kind];
            EVENTS.forEach((ev) => {
                engine.on(ev, (data) => {
                    if (kind !== this._kind) return;
                    // An engine that fails while being swapped in is handled by switchEngine
                    if (ev === 'error' && this._switching) return;
                    this.emit(ev, data);
                });
            });
        });
    }

    /** @returns {UsbAvPlayer|UsbHtmlPlayer} */
    get engine() {
        return this._engines[this._kind];
    }

    get backendType() {
        return this.engine.getBackendType();
    }

    get useTizenPlayer() {
        return this._kind === 'avplay';
    }

    isSupported() {
        return this._engines.avplay.isSupported() || this._engines.html5.isSupported();
    }

    isStarted() {
        return this._started && this.engine.isStarted();
    }

    // ========================================================================
    // Events
    // ========================================================================

    on(event, handler) {
        (this._listeners[event] = this._listeners[event] || []).push(handler);
        return () => this.off(event, handler);
    }

    off(event, handler) {
        const list = this._listeners[event];
        if (!list) return;
        const i = list.indexOf(handler);
        if (i !== -1) list.splice(i, 1);
    }

    removeListener(event, handler) {
        this.off(event, handler);
    }

    removeAllListeners(event) {
        if (event) delete this._listeners[event];
        else this._listeners = {};
    }

    emit(event, data) {
        const list = (this._listeners[event] || []).slice();
        for (let i = 0; i < list.length; i++) {
            try {
                list[i](data);
            } catch (err) {
                log.error(`Listener for ${event} failed`, err);
            }
        }
    }

    // ========================================================================
    // Loading
    // ========================================================================

    /**
     * Open a file with the current engine; HTML5 falls back to AVPlay.
     * @param {Object} source - See UsbAvPlayer.load()
     * @returns {Promise<void>}
     */
    load(source) {
        this._source = source;
        this._started = false;
        const token = (this._loadToken = (this._loadToken || 0) + 1);
        const other = this._kind === 'html5' ? 'avplay' : 'html5';
        this._engines[other].stop();
        this._detach(other);

        return this.engine
            .load(source)
            .catch((err) => {
                if (token !== this._loadToken || this._kind !== 'html5' || !this._engines.avplay.isSupported()) {
                    throw err;
                }
                log.warn('HTML5 could not open the file, using AVPlay', err && err.message);
                this._engines.html5.stop();
                this._detach('html5');
                this._kind = 'avplay';
                this.emit('enginechange', { engine: 'avplay', reason: 'fallback' });
                return this.engine.load(source);
            })
            .then(() => {
                if (token !== this._loadToken) return;
                this._started = true;
                this._applySpeed();
            });
    }

    stop() {
        this._loadToken = (this._loadToken || 0) + 1;
        this._started = false;
        this._engines.avplay.stop();
        this._engines.html5.stop();
    }

    destroy() {
        this.stop();
        this._engines.avplay.destroy();
        this._engines.html5.destroy();
        this.removeAllListeners();
    }

    /** Take an engine's surface off the screen so it does not hide the other one. */
    _detach(kind) {
        if (kind === 'avplay') this._engines.avplay._removeObject();
        else this._engines.html5.removeVideoElement();
    }

    /**
     * Reopen the current file in the other engine at the same position,
     * keeping pause state, subtitle choice and offset, aspect and rotation.
     * @param {'avplay'|'html5'} kind
     * @returns {Promise<boolean>} Whether the switch went through
     */
    switchEngine(kind) {
        if (kind === this._kind || !this._source || !this._engines[kind].isSupported()) {
            return Promise.resolve(false);
        }
        const from = this.engine;
        const fromKind = this._kind;
        const state = {
            ms: Math.round(from.getCurrentPositionTicks() / TICKS_PER_MS),
            paused: from.isPaused(),
            subtitleOn: from.getCurrentSubtitleStreamIndex() !== -1,
            subtitleIndex: from.getCurrentSubtitleStreamIndex(),
            offset: from.getSubtitleOffset(),
            aspect: from.getAspectRatio(),
            rotation: from.getRotation()
        };
        const source = Object.assign({}, this._source, { startMs: state.ms, rotation: state.rotation });
        const token = (this._loadToken = (this._loadToken || 0) + 1);

        from.stop();
        this._detach(fromKind);
        this._kind = kind;
        this._switching = token;
        this.emit('buffering', true);

        const finish = () => {
            const to = this.engine;
            to.setAspectRatio(state.aspect);
            to.setSubtitleOffset(state.offset);
            const tracks = to.getSubtitleTracks();
            if (!state.subtitleOn) {
                to.setSubtitleStreamIndex(-1);
            } else if (state.subtitleIndex === SIDECAR_SUBTITLE_INDEX || tracks.some((t) => t.Index === state.subtitleIndex)) {
                to.setSubtitleStreamIndex(state.subtitleIndex);
            }
            if (state.paused) to.pause();
            this.emit('buffering', false);
            this.emit('durationchange');
            this.emit('mediastreamschange', {
                audioStreamIndex: to.getCurrentAudioStreamIndex(),
                subtitleStreamIndex: to.getCurrentSubtitleStreamIndex(),
                secondarySubtitleStreamIndex: -1
            });
        };

        return this.engine
            .load(source)
            .then(() => {
                if (token !== this._loadToken) return false;
                this._switching = null;
                this._started = true;
                finish();
                this.emit('enginechange', { engine: kind, reason: 'speed' });
                return true;
            })
            .catch((err) => {
                if (token !== this._loadToken) return false;
                log.warn(`Switch to ${kind} failed, back to ${fromKind}`, err && err.message);
                this.engine.stop();
                this._detach(kind);
                this._kind = fromKind;
                return this.engine.load(source).then(
                    () => {
                        this._switching = null;
                        finish();
                        this.emit('enginechange', { engine: fromKind, reason: 'switchfailed' });
                        return false;
                    },
                    (err2) => {
                        this._switching = null;
                        this.emit('error', { type: (err2 && err2.message) || 'reopen failed' });
                        return false;
                    }
                );
            });
    }

    setAspectRatio(mode) {
        // Both, so it holds when the engine is swapped
        this._engines.avplay.setAspectRatio(mode);
        this._engines.html5.setAspectRatio(mode);
        this.emit('aspectchange', { mode: this.engine.getAspectRatio() });
    }

    // ========================================================================
    // Speed
    // ========================================================================

    isPlaybackSpeedSupported(speed) {
        return this._engines.avplay.isPlaybackSpeedSupported(speed) || this._engines.html5.isPlaybackSpeedSupported(speed);
    }

    getPlaybackSpeed() {
        return this._speed;
    }

    setPlaybackSpeed(speed) {
        if (!this.isPlaybackSpeedSupported(speed)) return;
        this._speed = speed;
        if (this.engine.isPlaybackSpeedSupported(speed)) {
            this.engine.setPlaybackSpeed(speed);
            return;
        }
        const other = this._kind === 'html5' ? 'avplay' : 'html5';
        this.switchEngine(other).then((ok) => {
            if (!ok) this._speed = this.engine.getPlaybackSpeed();
            this._applySpeed();
        });
    }

    /** Give the engine the chosen speed, or 1x when it cannot play it. */
    _applySpeed() {
        if (!this.engine.isPlaybackSpeedSupported(this._speed)) this._speed = 1;
        if (this._speed !== 1 || this.engine.getPlaybackSpeed() !== 1) this.engine.setPlaybackSpeed(this._speed);
        this.emit('speedchange', { speed: this._speed });
    }
}

DELEGATED.forEach((name) => {
    UsbPlayer.prototype[name] = function (...args) {
        const engine = this.engine;
        return typeof engine[name] === 'function' ? engine[name](...args) : undefined;
    };
});
