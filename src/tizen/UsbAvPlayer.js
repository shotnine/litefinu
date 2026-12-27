/*
 * ============================================================================
 * UsbAvPlayer - Samsung AVPlay for local files, shaped for the Litefin OSD
 * ============================================================================
 *
 * Plays a file from a USB drive with webapis.avplay and exposes the subset of
 * the JellyfinPlayer interface that OSDController and its menus use:
 * positions and durations in ticks, play/pause, seek with 'seek'/'seeked'
 * events, audio and subtitle tracks in Jellyfin stream shape, subtitle
 * offset, playback speed, aspect ratio. On top of that it can rotate the
 * picture.
 *
 * AVPlay refuses most calls between seekTo() and its callback, and track
 * and subtitle calls in the READY state. Play/pause and track changes made
 * while a seek is in flight are therefore remembered and applied when it
 * lands; seeks made meanwhile collapse into one.
 * ============================================================================
 */

import { logger } from '../utils/Logger.js';
import { i18n } from '../utils/i18n.js';
import { fitRect, isSideways, readUsbVideoShape, shownAspect, verticalAspect } from './VideoShape.js';

const log = logger.create('UsbAvPlayer');

const AVPLAY_OBJECT_ID = 'litefin-usb-avplayer';
const TICKS_PER_MS = 10000;

/** Subtitle stream index given to a sidecar subtitle file. */
export const SIDECAR_SUBTITLE_INDEX = 1000;

const DISPLAY_MODES = {
    auto: 'PLAYER_DISPLAY_MODE_LETTER_BOX',
    stretch: 'PLAYER_DISPLAY_MODE_FULL_SCREEN',
    video_aspect_ratio: 'PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO',
    // Fills a rectangle of the right shape, see _applyDisplay()
    vertical: 'PLAYER_DISPLAY_MODE_FULL_SCREEN'
};

const ROTATIONS = {
    0: 'PLAYER_DISPLAY_ROTATION_NONE',
    90: 'PLAYER_DISPLAY_ROTATION_90',
    180: 'PLAYER_DISPLAY_ROTATION_180',
    270: 'PLAYER_DISPLAY_ROTATION_270'
};

const SUPPORTED_SPEEDS = [1, 2, 4, 8];

/**
 * Parse AVPlay track extra_info (a JSON string on most firmwares).
 * @param {*} info
 * @returns {Object}
 */
export function parseExtraInfo(info) {
    if (!info) return {};
    if (typeof info === 'object') return info;
    try {
        return JSON.parse(info);
    } catch (_) {
        return {};
    }
}

/**
 * Turn AVPlay's getTotalTrackInfo() list into Jellyfin-shaped streams.
 * @param {Array} tracks - AVPlay track infos
 * @returns {{audio: Array<Object>, text: Array<Object>}}
 */
export function mapTracks(tracks) {
    const audio = [];
    const text = [];
    for (let i = 0; i < (tracks || []).length; i++) {
        const t = tracks[i];
        if (!t) continue;
        const info = parseExtraInfo(t.extra_info);
        if (t.type === 'AUDIO') {
            const lang = info.language || '';
            const codec = String(info.fourCC || '').trim();
            const channels = parseInt(info.channels, 10) || 0;
            const parts = [lang ? lang.toUpperCase() : '', codec, channels ? channels + 'ch' : ''].filter(Boolean);
            audio.push({
                Index: t.index,
                Type: 'Audio',
                Language: lang,
                Codec: codec,
                Channels: channels,
                DisplayTitle: parts.join(' ') || i18n.t('UsbTrackNumber', [String(audio.length + 1)])
            });
        } else if (t.type === 'TEXT') {
            const lang = info.track_lang || info.language || '';
            const codec = String(info.subtitle_type || info.fourCC || '').trim();
            text.push({
                Index: t.index,
                Type: 'Subtitle',
                Language: lang,
                Codec: codec,
                IsExternal: false,
                DisplayTitle: (lang ? lang.toUpperCase() : '') || i18n.t('UsbTrackNumber', [String(text.length + 1)])
            });
        }
    }
    return { audio, text };
}

export class UsbAvPlayer {
    constructor() {
        this.backendType = 'tizen';
        this.useTizenPlayer = true;
        // unpause() during a seek is honoured once the seek lands
        this.queuesPostSeekPlay = true;

        this._listeners = {};
        this._avplay = null;
        try {
            this._avplay = typeof webapis !== 'undefined' && webapis.avplay ? webapis.avplay : null;
        } catch (_) {
            this._avplay = null;
        }

        this._token = 0;
        this._source = null;
        this._started = false;
        this._paused = false;
        this._positionMs = 0;
        this._durationMs = 0;
        this._isVideo = true;

        this._seekInFlight = false;
        this._queuedSeekMs = null;
        this._pendingAudioIndex = null;
        this._pendingSubtitleIndex = null;

        this._audioTracks = [];
        this._subtitleTracks = [];
        this._audioIndex = -1;
        this._subtitleIndex = -1;
        this._subtitleOffsetSec = 0;

        this._aspectRatio = 'auto';
        this._rotation = 0;
        /** Width / height as shown without our own rotation, 0 when unknown */
        this._videoAspect = 0;
        this._speed = 1;
        this._suspended = false;
    }

    /** @returns {boolean} Whether AVPlay is present */
    isSupported() {
        return !!this._avplay;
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
     * Open and start a file.
     * @param {Object} source
     * @param {string} source.path - Absolute path, e.g. /opt/media/USBDriveA1/a.mkv
     * @param {string} [source.uri] - file:// URI, tried when the path is refused
     * @param {string} [source.subtitlePath] - Sidecar subtitle file path
     * @param {boolean} [source.isVideo=true]
     * @param {number} [source.startMs=0] - Resume position
     * @param {number} [source.rotation=0] - Initial rotation in degrees
     * @param {string} [source.entryPath] - Path for the Tizen filesystem API, to read the video's shape
     * @returns {Promise<void>} Resolves once playback has started
     */
    load(source) {
        this._closeNative();
        const token = ++this._token;
        this._source = source;
        this._started = false;
        this._paused = false;
        this._positionMs = 0;
        this._durationMs = 0;
        this._isVideo = source.isVideo !== false;
        this._seekInFlight = false;
        this._queuedSeekMs = null;
        this._pendingAudioIndex = null;
        this._pendingSubtitleIndex = null;
        this._audioTracks = [];
        this._subtitleTracks = [];
        this._audioIndex = -1;
        this._subtitleIndex = -1;
        this._speed = 1;
        this._rotation = ROTATIONS[source.rotation] ? source.rotation : 0;
        this._videoAspect = 0;
        this.emit('subtitlechange', { text: '' });

        if (!this._avplay) return Promise.reject(new Error('AVPlay is not available'));
        this._ensureObject();

        const candidates = [source.path];
        if (source.uri && source.uri !== source.path) candidates.push(source.uri);

        const attempt = (i) =>
            this._openAndPrepare(candidates[i], token).catch((err) => {
                if (token !== this._token) throw err;
                if (i + 1 < candidates.length) {
                    log.warn('AVPlay refused', candidates[i], '- trying', candidates[i + 1]);
                    this._closeNative();
                    return attempt(i + 1);
                }
                throw err;
            });

        return attempt(0).then(() => {
            if (token !== this._token) return;
            this._startPlayback(source.startMs || 0);
        });
    }

    _openAndPrepare(url, token) {
        return new Promise((resolve, reject) => {
            const av = this._avplay;
            try {
                av.open(url);
                av.setListener(this._createListener(token));
                this._applyDisplay();
                if (this._source.subtitlePath) {
                    try {
                        av.setExternalSubtitlePath(this._source.subtitlePath);
                    } catch (err) {
                        log.warn('setExternalSubtitlePath failed', err && err.message);
                    }
                }
                av.prepareAsync(
                    () => resolve(),
                    (err) => reject(err instanceof Error ? err : new Error((err && err.name) || 'prepare failed'))
                );
            } catch (err) {
                reject(err instanceof Error ? err : new Error(String((err && err.name) || err)));
            }
        });
    }

    _startPlayback(startMs) {
        const av = this._avplay;
        try {
            this._durationMs = av.getDuration() || 0;
        } catch (_) {
            this._durationMs = 0;
        }
        av.play();
        this._started = true;
        this.emit('durationchange');
        this.emit('loadedmetadata');

        // Track and subtitle calls are refused in READY, so only now
        this._readTracks();
        this._readShape();
        this.emit('play');
        this.emit('playing');

        if (startMs > 0) this.seek(startMs * TICKS_PER_MS);
    }

    /** Find out whether the video is vertical, and size it accordingly. */
    _readShape() {
        if (!this._isVideo) return;
        try {
            const current = this._avplay.getCurrentStreamInfo() || [];
            for (let i = 0; i < current.length; i++) {
                if (current[i].type !== 'VIDEO') continue;
                const info = parseExtraInfo(current[i].extra_info);
                const w = Number(info.Width || info.width) || 0;
                const h = Number(info.Height || info.height) || 0;
                if (w && h) this._videoAspect = w / h;
            }
        } catch (_) {
            // The file itself may tell
        }
        if (this._videoAspect && this._videoAspect < 1) this._applyDisplay();

        const token = this._token;
        readUsbVideoShape(this._source.entryPath).then((shape) => {
            if (!shape || token !== this._token) return;
            log.info('Video shape', shape);
            const aspect = shape.width / shape.height;
            this._videoAspect = isSideways(shape.rotation) ? 1 / aspect : aspect;
            this._applyDisplay();
        });
    }

    _readTracks() {
        let tracks = [];
        try {
            tracks = this._avplay.getTotalTrackInfo() || [];
        } catch (_) {
            tracks = [];
        }
        const mapped = mapTracks(tracks);
        this._audioTracks = mapped.audio;

        // AVPlay cannot mix a sidecar file with embedded text tracks: with a
        // sidecar loaded it is the only subtitle on offer
        if (this._source.subtitlePath) {
            const name = this._source.subtitleName || this._source.subtitlePath.split('/').pop();
            this._subtitleTracks = [
                {
                    Index: SIDECAR_SUBTITLE_INDEX,
                    Type: 'Subtitle',
                    Codec: (name.split('.').pop() || '').toLowerCase(),
                    IsExternal: true,
                    DisplayTitle: name
                }
            ];
        } else {
            this._subtitleTracks = mapped.text;
        }

        this._audioIndex = this._audioTracks.length ? this._audioTracks[0].Index : -1;
        try {
            const current = this._avplay.getCurrentStreamInfo() || [];
            for (let i = 0; i < current.length; i++) {
                if (current[i].type === 'AUDIO') this._audioIndex = current[i].index;
            }
        } catch (_) {
            // Keep the first track
        }

        // A sidecar file is an explicit choice, so it starts on; embedded
        // subtitles start off
        this._applySubtitle(this._source.subtitlePath ? SIDECAR_SUBTITLE_INDEX : -1);
        this._emitStreams();
    }

    _createListener(token) {
        const live = () => token === this._token;
        return {
            onbufferingstart: () => {
                if (live()) this.emit('buffering', true);
            },
            onbufferingcomplete: () => {
                if (live()) this.emit('buffering', false);
            },
            oncurrentplaytime: (ms) => {
                if (!live() || this._seekInFlight) return;
                this._positionMs = ms;
                this.emit('timeupdate');
            },
            onstreamcompleted: () => {
                if (!live()) return;
                this._positionMs = this._durationMs;
                this.emit('ended');
            },
            onsubtitlechange: (duration, text) => {
                if (!live() || this._subtitleIndex === -1) return;
                this.emit('subtitlechange', { text: text || '', duration: parseInt(duration, 10) || 0 });
            },
            onerror: (type) => {
                if (!live()) return;
                log.error('AVPlay error', type);
                this.emit('error', { type });
            },
            onevent: () => {},
            ondrmevent: () => {}
        };
    }

    // ========================================================================
    // Transport
    // ========================================================================

    getCurrentPositionTicks() {
        return Math.round((this._queuedSeekMs !== null ? this._queuedSeekMs : this._positionMs) * TICKS_PER_MS);
    }

    getDurationTicks() {
        return Math.round(this._durationMs * TICKS_PER_MS);
    }

    getCurrentTime() {
        return this._positionMs / 1000;
    }

    getDuration() {
        return this._durationMs / 1000;
    }

    isPaused() {
        return this._paused;
    }

    isSeeking() {
        return this._seekInFlight;
    }

    isStarted() {
        return this._started;
    }

    play() {
        this.unpause();
    }

    pause() {
        if (!this._started || this._paused) return;
        this._paused = true;
        if (!this._seekInFlight) this._syncPlayState();
        this.emit('pause');
    }

    unpause() {
        if (!this._started || !this._paused) return;
        this._paused = false;
        if (!this._seekInFlight) this._syncPlayState();
        this.emit('play');
        this.emit('playing');
    }

    togglePlay() {
        if (this._paused) this.unpause();
        else this.pause();
    }

    /** Bring AVPlay to the wanted play/pause state. */
    _syncPlayState() {
        try {
            const state = this._avplay.getState();
            if (this._paused && state === 'PLAYING') this._avplay.pause();
            else if (!this._paused && state === 'PAUSED') this._avplay.play();
        } catch (err) {
            log.warn('Play/pause failed', err && err.message);
        }
    }

    /**
     * Seek to an absolute position.
     * @param {number} positionTicks
     */
    seek(positionTicks) {
        if (!this._started) return;
        let ms = Math.round((positionTicks || 0) / TICKS_PER_MS);
        if (ms < 0) ms = 0;
        if (this._durationMs && ms > this._durationMs - 1000) ms = Math.max(0, this._durationMs - 1000);
        this.emit('subtitlechange', { text: '' });
        this.emit('seek', { positionTicks: ms * TICKS_PER_MS });
        if (this._seekInFlight) {
            this._queuedSeekMs = ms;
            return;
        }
        this._doSeek(ms);
    }

    seekRelative(deltaMs) {
        this.seek((this._positionMs + deltaMs) * TICKS_PER_MS);
    }

    _doSeek(ms) {
        const token = this._token;
        this._seekInFlight = true;
        const landed = (ok) => {
            if (token !== this._token) return;
            if (ok) this._positionMs = ms;
            if (this._queuedSeekMs !== null) {
                const next = this._queuedSeekMs;
                this._queuedSeekMs = null;
                this._doSeek(next);
                return;
            }
            this._seekInFlight = false;
            this._afterSeek();
            this.emit('seeked', { positionTicks: this._positionMs * TICKS_PER_MS });
            this.emit('timeupdate');
        };
        try {
            this._avplay.seekTo(
                ms,
                () => landed(true),
                (err) => {
                    log.warn('seekTo failed', err && err.message);
                    landed(false);
                }
            );
        } catch (err) {
            log.warn('seekTo threw', err && err.message);
            landed(false);
        }
    }

    /** Apply what was asked for while the seek was in flight. */
    _afterSeek() {
        this._syncPlayState();
        if (this._pendingAudioIndex !== null) {
            const idx = this._pendingAudioIndex;
            this._pendingAudioIndex = null;
            this.setAudioStreamIndex(idx);
        }
        if (this._pendingSubtitleIndex !== null) {
            const idx = this._pendingSubtitleIndex;
            this._pendingSubtitleIndex = null;
            this.setSubtitleStreamIndex(idx);
        }
    }

    stop() {
        this._token++;
        this._closeNative();
        this._started = false;
    }

    // ========================================================================
    // Tracks
    // ========================================================================

    getAudioTracks() {
        return this._audioTracks.slice();
    }

    getSubtitleTracks() {
        return this._subtitleTracks.slice();
    }

    getCurrentAudioStreamIndex() {
        return this._audioIndex;
    }

    getCurrentSubtitleStreamIndex() {
        return this._subtitleIndex;
    }

    getCurrentSecondarySubtitleStreamIndex() {
        return -1;
    }

    setAudioStreamIndex(index) {
        if (!this._started || index === this._audioIndex || index === -1) return;
        if (this._seekInFlight) {
            this._pendingAudioIndex = index;
            return;
        }
        try {
            this._avplay.setSelectTrack('AUDIO', index);
            this._audioIndex = index;
        } catch (err) {
            log.warn('Audio track switch failed', err && err.message);
        }
        this._emitStreams();
    }

    setSubtitleStreamIndex(index) {
        if (!this._started) return;
        if (this._seekInFlight) {
            this._pendingSubtitleIndex = index;
            return;
        }
        this._applySubtitle(index);
        this._emitStreams();
    }

    setSecondarySubtitleStreamIndex() {
        // AVPlay renders one subtitle stream
    }

    _applySubtitle(index) {
        this.emit('subtitlechange', { text: '' });
        try {
            if (index === -1 || index === undefined || index === null) {
                this._avplay.setSilentSubtitle(true);
                this._subtitleIndex = -1;
                return;
            }
            if (index !== SIDECAR_SUBTITLE_INDEX) this._avplay.setSelectTrack('TEXT', index);
            this._avplay.setSilentSubtitle(false);
            this._subtitleIndex = index;
            if (this._subtitleOffsetSec) this.setSubtitleOffset(this._subtitleOffsetSec);
        } catch (err) {
            log.warn('Subtitle switch failed', err && err.message);
        }
    }

    _emitStreams() {
        this.emit('mediastreamschange', {
            audioStreamIndex: this._audioIndex,
            subtitleStreamIndex: this._subtitleIndex,
            secondarySubtitleStreamIndex: -1
        });
    }

    /**
     * Shift subtitles against the picture.
     * @param {number} seconds - Positive shows them later
     */
    setSubtitleOffset(seconds) {
        this._subtitleOffsetSec = Number(seconds) || 0;
        if (!this._started || this._seekInFlight) return;
        try {
            this._avplay.setSubtitlePosition(Math.round(this._subtitleOffsetSec * 1000));
        } catch (err) {
            log.warn('setSubtitlePosition failed', err && err.message);
        }
    }

    getSubtitleOffset() {
        return this._subtitleOffsetSec;
    }

    /** Re-render the cue on screen, e.g. after a subtitle style change. */
    refreshSubtitles() {
        this.emit('subtitlerefresh');
    }

    getSubtitleRendererName() {
        return 'AVPlay';
    }

    getChapters() {
        return [];
    }

    nextChapter() {}

    previousChapter() {}

    // ========================================================================
    // Display
    // ========================================================================

    setAspectRatio(mode) {
        this._aspectRatio = DISPLAY_MODES[mode] ? mode : 'auto';
        if (this._started) this._applyDisplay();
    }

    getAspectRatio() {
        return this._aspectRatio;
    }

    /**
     * Rotate the picture.
     * @param {number} degrees - 0, 90, 180 or 270
     * @returns {boolean} Whether the TV accepted it
     */
    setRotation(degrees) {
        if (!ROTATIONS[degrees]) return false;
        const previous = this._rotation;
        this._rotation = degrees;
        if (!this._started) return true;
        try {
            this._avplay.setDisplayRotation(ROTATIONS[degrees]);
            // Turning it swaps which way round the picture is
            this._applyDisplay();
            return true;
        } catch (err) {
            log.warn('setDisplayRotation failed', err && (err.name || err.message));
            this._rotation = previous;
            return false;
        }
    }

    getRotation() {
        return this._rotation;
    }

    _applyDisplay() {
        if (!this._avplay || !this._isVideo) return;
        // First: turning moves the origin, so the rectangle has to be set after it
        if (this._rotation) {
            try {
                this._avplay.setDisplayRotation(ROTATIONS[this._rotation]);
            } catch (err) {
                log.warn('setDisplayRotation failed', err && (err.name || err.message));
            }
        }
        try {
            const w = window.innerWidth || 1920;
            const h = window.innerHeight || 1080;
            const vertical = verticalAspect(this._aspectRatio, shownAspect(this._videoAspect, this._rotation));
            if (vertical) {
                const r = fitRect(vertical, w, h);
                this._avplay.setDisplayRect(r.x, r.y, r.width, r.height);
                this._avplay.setDisplayMethod('PLAYER_DISPLAY_MODE_FULL_SCREEN');
            } else {
                this._avplay.setDisplayRect(0, 0, w, h);
                this._avplay.setDisplayMethod(DISPLAY_MODES[this._aspectRatio]);
            }
        } catch (err) {
            log.warn('Display setup failed', err && err.message);
        }
    }

    _ensureObject() {
        if (document.getElementById(AVPLAY_OBJECT_ID)) return;
        const el = document.createElement('object');
        el.id = AVPLAY_OBJECT_ID;
        el.type = 'application/avplayer';
        el.setAttribute('aria-hidden', 'true');
        el.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:0;';
        document.body.appendChild(el);
    }

    _removeObject() {
        const el = document.getElementById(AVPLAY_OBJECT_ID);
        if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    // ========================================================================
    // Speed & volume
    // ========================================================================

    isPlaybackSpeedSupported(speed) {
        return SUPPORTED_SPEEDS.indexOf(speed) !== -1;
    }

    setPlaybackSpeed(speed) {
        // Other rates are played by UsbHtmlPlayer (UsbPlayer switches engines)
        if (!this.isPlaybackSpeedSupported(speed) || !this._started) return;
        try {
            this._avplay.setSpeed(speed);
            this._speed = speed;
        } catch (err) {
            log.warn('setSpeed failed', err && err.message);
        }
    }

    getPlaybackSpeed() {
        return this._speed;
    }

    getBackendType() {
        return 'tizen';
    }

    _audioControl() {
        try {
            return typeof tizen !== 'undefined' && tizen.tvaudiocontrol ? tizen.tvaudiocontrol : null;
        } catch (_) {
            return null;
        }
    }

    getVolume() {
        const ctl = this._audioControl();
        try {
            return ctl ? ctl.getVolume() : 100;
        } catch (_) {
            return 100;
        }
    }

    setVolume(volume) {
        const ctl = this._audioControl();
        try {
            if (ctl) ctl.setVolume(Math.max(0, Math.min(100, Math.round(volume))));
        } catch (_) {
            // Volume is the TV's
        }
        this.emit('volumechange');
    }

    isMuted() {
        const ctl = this._audioControl();
        try {
            return ctl ? ctl.isMute() : false;
        } catch (_) {
            return false;
        }
    }

    setMuted(muted) {
        const ctl = this._audioControl();
        try {
            if (ctl) ctl.setMute(!!muted);
        } catch (_) {
            // Volume is the TV's
        }
        this.emit('volumechange');
    }

    toggleMute() {
        this.setMuted(!this.isMuted());
    }

    isFullscreen() {
        return true;
    }

    toggleFullscreen() {}

    isCurrentMediaHDR() {
        return false;
    }

    isCurrentMediaDolbyVision() {
        return false;
    }

    getCurrentMediaSource() {
        return null;
    }

    getMaxBitrate() {
        return 0;
    }

    // ========================================================================
    // Background
    // ========================================================================

    /** AVPlay must be suspended while the app is hidden, or the decoder errors out. */
    suspend() {
        if (!this._started || this._suspended) return;
        try {
            this._avplay.suspend();
            this._suspended = true;
        } catch (err) {
            log.warn('AVPlay suspend failed', err && err.message);
        }
    }

    restore() {
        if (!this._suspended) return;
        this._suspended = false;
        try {
            this._avplay.restore();
            if (this._paused) this._avplay.pause();
        } catch (err) {
            log.warn('AVPlay restore failed', err && err.message);
        }
    }

    _closeNative() {
        if (!this._avplay) return;
        try {
            const state = this._avplay.getState();
            if (state === 'PLAYING' || state === 'PAUSED') this._avplay.stop();
        } catch (_) {
            // Not opened
        }
        try {
            this._avplay.close();
        } catch (_) {
            // Already closed
        }
    }

    destroy() {
        this.stop();
        this._removeObject();
        this.removeAllListeners();
    }
}
