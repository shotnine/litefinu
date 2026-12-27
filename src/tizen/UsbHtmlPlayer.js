/*
 * ============================================================================
 * UsbHtmlPlayer - an HTML5 <video> engine for USB files
 * ============================================================================
 *
 * Same interface as UsbAvPlayer, but plays through the web engine's <video>
 * element. Its reason to exist is playback speed: AVPlay only takes 1x, 2x,
 * 4x and 8x, while <video>.playbackRate takes any rate (0.25x to 4x here).
 *
 * What it gives up against AVPlay: embedded subtitle tracks (only a sidecar
 * file next to the video, parsed here and drawn by the page), and audio track
 * switching where the web engine has no video.audioTracks. Some containers
 * and codecs AVPlay handles may not play at all; UsbPlayer then falls back.
 * ============================================================================
 */

import { fitRect, verticalAspect } from './VideoShape.js';
import { logger } from '../utils/Logger.js';
import { SubtitleParser } from '../player/core/SubtitleParser.js';
import { SIDECAR_SUBTITLE_INDEX } from './UsbAvPlayer.js';
import { readUsbText } from './UsbStorage.js';

const log = logger.create('UsbHtmlPlayer');

const VIDEO_ID = 'litefin-usb-video';
const TICKS_PER_MS = 10000;
const MIN_SPEED = 0.25;
const MAX_SPEED = 4;

const OBJECT_FIT = {
    auto: 'contain',
    stretch: 'fill',
    video_aspect_ratio: 'contain',
    vertical: 'fill'
};

export class UsbHtmlPlayer {
    constructor() {
        this.backendType = 'html5';
        this.useTizenPlayer = false;
        this.queuesPostSeekPlay = true;

        this._listeners = {};
        this._video = null;
        this._token = 0;
        this._source = null;
        this._started = false;
        this._seeking = false;
        this._speed = 1;
        this._aspectRatio = 'auto';
        this._rotation = 0;

        this._cues = [];
        this._cueIndex = -1;
        this._subtitleIndex = -1;
        this._subtitleOffsetSec = 0;
        this._subtitleTracks = [];
        this._audioIndex = -1;
        this._domHandlers = null;
    }

    isSupported() {
        return typeof document !== 'undefined' && typeof document.createElement('video').canPlayType === 'function';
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
     * Open and start a file. Same source shape as UsbAvPlayer.load().
     * @param {Object} source
     * @returns {Promise<void>} Resolves once playback has started
     */
    load(source) {
        this._teardownVideo();
        const token = ++this._token;
        this._source = source;
        this._started = false;
        this._seeking = false;
        this._cues = [];
        this._cueIndex = -1;
        this._subtitleIndex = -1;
        this._subtitleTracks = [];
        this._audioIndex = -1;
        this._rotation = source.rotation === 90 || source.rotation === 180 || source.rotation === 270 ? source.rotation : 0;
        this.emit('subtitlechange', { text: '' });

        const video = this._createVideo();
        const candidates = [];
        if (source.uri) candidates.push(source.uri);
        if (source.path && candidates.indexOf('file://' + source.path) === -1) candidates.push('file://' + source.path);

        const attempt = (i) =>
            this._open(video, candidates[i], token).catch((err) => {
                if (token !== this._token) throw err;
                if (i + 1 < candidates.length) {
                    log.warn('<video> refused', candidates[i], '- trying', candidates[i + 1]);
                    return attempt(i + 1);
                }
                throw err;
            });

        return attempt(0).then(() => {
            if (token !== this._token) return;
            return this._start(video, source, token);
        });
    }

    _createVideo() {
        let video = document.getElementById(VIDEO_ID);
        if (!video) {
            video = document.createElement('video');
            video.id = VIDEO_ID;
            video.setAttribute('aria-hidden', 'true');
            video.setAttribute('playsinline', '');
            video.style.cssText =
                'position:fixed;top:0;left:0;width:100%;height:100%;background:#000;pointer-events:none;z-index:0;';
            const container = document.getElementById('player-container');
            (container || document.body).appendChild(video);
        }
        this._video = video;
        this._applyDisplay();
        return video;
    }

    _open(video, url, token) {
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                video.removeEventListener('loadedmetadata', onMeta);
                video.removeEventListener('error', onError);
            };
            const onMeta = () => {
                cleanup();
                resolve();
            };
            const onError = () => {
                cleanup();
                const code = video.error ? video.error.code : 0;
                reject(new Error('<video> error ' + code));
            };
            if (token !== this._token) {
                reject(new Error('superseded'));
                return;
            }
            video.addEventListener('loadedmetadata', onMeta);
            video.addEventListener('error', onError);
            video.src = url;
            video.load();
        });
    }

    _start(video, source, token) {
        this._bindVideo(video, token);
        this._readTracks(video);
        // The size is known now
        this._applyDisplay();
        const startSec = (source.startMs || 0) / 1000;
        if (startSec > 0) {
            try {
                video.currentTime = startSec;
            } catch (_) {
                // Start from the beginning
            }
        }
        video.playbackRate = this._speed;
        this._started = true;
        this.emit('durationchange');
        this.emit('loadedmetadata');

        const loadSidecar = source.subtitlePath ? this._loadSidecar(source, token) : Promise.resolve();
        const playing = Promise.resolve(video.play()).catch((err) => {
            // Autoplay refusals leave the file paused rather than failing it
            log.warn('play() refused', err && err.message);
        });
        return Promise.all([loadSidecar, playing]).then(() => {
            if (token !== this._token) return;
            this._emitStreams();
        });
    }

    _loadSidecar(source, token) {
        const name = source.subtitleName || source.subtitlePath.split('/').pop();
        return readUsbText(source.subtitleEntryPath, 'file://' + source.subtitlePath)
            .then((text) => {
                if (token !== this._token) return;
                this._cues = SubtitleParser.parse(text) || [];
                if (!this._cues.length) return;
                this._subtitleTracks = [
                    {
                        Index: SIDECAR_SUBTITLE_INDEX,
                        Type: 'Subtitle',
                        Codec: (name.split('.').pop() || '').toLowerCase(),
                        IsExternal: true,
                        DisplayTitle: name
                    }
                ];
                this._subtitleIndex = SIDECAR_SUBTITLE_INDEX;
            })
            .catch((err) => log.warn('Sidecar subtitle could not be read', err && err.message));
    }

    _readTracks(video) {
        const tracks = video.audioTracks;
        this._audioTracks = [];
        if (!tracks || !tracks.length) return;
        for (let i = 0; i < tracks.length; i++) {
            const t = tracks[i];
            const lang = t.language || '';
            this._audioTracks.push({
                Index: i,
                Type: 'Audio',
                Language: lang,
                Codec: '',
                Channels: 0,
                DisplayTitle: t.label || (lang ? lang.toUpperCase() : 'Track ' + (i + 1))
            });
            if (t.enabled) this._audioIndex = i;
        }
        if (this._audioIndex === -1) this._audioIndex = 0;
    }

    _bindVideo(video, token) {
        this._unbindVideo();
        const live = () => token === this._token;
        const h = {
            timeupdate: () => {
                if (!live() || this._seeking) return;
                this._tickSubtitles();
                this.emit('timeupdate');
            },
            waiting: () => live() && this.emit('buffering', true),
            playing: () => {
                if (!live()) return;
                this.emit('buffering', false);
                this.emit('play');
                this.emit('playing');
            },
            pause: () => live() && this.emit('pause'),
            seeked: () => {
                if (!live()) return;
                this._seeking = false;
                this._cueIndex = -1;
                this._tickSubtitles();
                this.emit('seeked', { positionTicks: this.getCurrentPositionTicks() });
                this.emit('timeupdate');
            },
            ended: () => live() && this.emit('ended'),
            durationchange: () => live() && this.emit('durationchange'),
            error: () => {
                if (!live()) return;
                log.error('<video> error', video.error && video.error.code);
                this.emit('error', { type: 'html5' });
            }
        };
        Object.keys(h).forEach((ev) => video.addEventListener(ev, h[ev]));
        this._domHandlers = { video, h };
    }

    _unbindVideo() {
        if (!this._domHandlers) return;
        const { video, h } = this._domHandlers;
        Object.keys(h).forEach((ev) => video.removeEventListener(ev, h[ev]));
        this._domHandlers = null;
    }

    // ========================================================================
    // Transport
    // ========================================================================

    getCurrentPositionTicks() {
        return Math.round(this.getCurrentTime() * 1000 * TICKS_PER_MS);
    }

    getDurationTicks() {
        return Math.round(this.getDuration() * 1000 * TICKS_PER_MS);
    }

    getCurrentTime() {
        return this._video ? this._video.currentTime || 0 : 0;
    }

    getDuration() {
        const d = this._video ? this._video.duration : 0;
        return isFinite(d) && d > 0 ? d : 0;
    }

    isPaused() {
        return this._video ? this._video.paused : true;
    }

    isSeeking() {
        return this._seeking;
    }

    isStarted() {
        return this._started;
    }

    play() {
        this.unpause();
    }

    pause() {
        if (this._started && this._video && !this._video.paused) this._video.pause();
    }

    unpause() {
        if (!this._started || !this._video || !this._video.paused) return;
        Promise.resolve(this._video.play()).catch((err) => log.warn('play() failed', err && err.message));
    }

    togglePlay() {
        if (this.isPaused()) this.unpause();
        else this.pause();
    }

    seek(positionTicks) {
        if (!this._started || !this._video) return;
        let sec = (positionTicks || 0) / TICKS_PER_MS / 1000;
        const dur = this.getDuration();
        if (sec < 0) sec = 0;
        if (dur && sec > dur - 1) sec = Math.max(0, dur - 1);
        this.emit('subtitlechange', { text: '' });
        this.emit('seek', { positionTicks: Math.round(sec * 1000 * TICKS_PER_MS) });
        this._seeking = true;
        try {
            this._video.currentTime = sec;
        } catch (err) {
            this._seeking = false;
            log.warn('Seek failed', err && err.message);
        }
    }

    seekRelative(deltaMs) {
        this.seek((this.getCurrentTime() * 1000 + deltaMs) * TICKS_PER_MS);
    }

    stop() {
        this._token++;
        this._teardownVideo();
        this._started = false;
    }

    _teardownVideo() {
        this._unbindVideo();
        const video = this._video || document.getElementById(VIDEO_ID);
        if (!video) return;
        try {
            video.pause();
            video.removeAttribute('src');
            video.load();
        } catch (_) {
            // Already empty
        }
    }

    // ========================================================================
    // Tracks
    // ========================================================================

    getAudioTracks() {
        return (this._audioTracks || []).slice();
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
        const tracks = this._video && this._video.audioTracks;
        if (!tracks || index < 0 || index >= tracks.length) return;
        for (let i = 0; i < tracks.length; i++) tracks[i].enabled = i === index;
        this._audioIndex = index;
        this._emitStreams();
    }

    setSubtitleStreamIndex(index) {
        this._subtitleIndex = index === SIDECAR_SUBTITLE_INDEX && this._cues.length ? index : -1;
        this._cueIndex = -1;
        this.emit('subtitlechange', { text: '' });
        this._tickSubtitles();
        this._emitStreams();
    }

    setSecondarySubtitleStreamIndex() {}

    _emitStreams() {
        this.emit('mediastreamschange', {
            audioStreamIndex: this._audioIndex,
            subtitleStreamIndex: this._subtitleIndex,
            secondarySubtitleStreamIndex: -1
        });
    }

    /** Show the sidecar cue for the current time, when it changed. */
    _tickSubtitles() {
        if (this._subtitleIndex === -1 || !this._cues.length) return;
        const t = this.getCurrentTime() - this._subtitleOffsetSec;
        let found = -1;
        for (let i = 0; i < this._cues.length; i++) {
            const c = this._cues[i];
            if (t >= c.start && t < c.end) {
                found = i;
                break;
            }
            if (c.start > t) break;
        }
        if (found === this._cueIndex) return;
        this._cueIndex = found;
        this.emit('subtitlechange', { text: found === -1 ? '' : this._cues[found].text });
    }

    setSubtitleOffset(seconds) {
        this._subtitleOffsetSec = Number(seconds) || 0;
        this._cueIndex = -1;
        this._tickSubtitles();
    }

    getSubtitleOffset() {
        return this._subtitleOffsetSec;
    }

    refreshSubtitles() {
        this.emit('subtitlerefresh');
    }

    getSubtitleRendererName() {
        return 'HTML5';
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
        this._aspectRatio = OBJECT_FIT[mode] ? mode : 'auto';
        this._applyDisplay();
    }

    getAspectRatio() {
        return this._aspectRatio;
    }

    setRotation(degrees) {
        if (degrees !== 0 && degrees !== 90 && degrees !== 180 && degrees !== 270) return false;
        this._rotation = degrees;
        this._applyDisplay();
        return true;
    }

    getRotation() {
        return this._rotation;
    }

    _applyDisplay() {
        const video = this._video;
        if (!video) return;
        video.style.objectFit = OBJECT_FIT[this._aspectRatio];
        const sideways = this._rotation === 90 || this._rotation === 270;
        const w = window.innerWidth || 1920;
        const h = window.innerHeight || 1080;
        if (this._aspectRatio === 'vertical') {
            const own = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 0;
            const r = fitRect(verticalAspect('vertical', own), w, h);
            // The box is laid out before it is turned
            const boxW = sideways ? r.height : r.width;
            const boxH = sideways ? r.width : r.height;
            video.style.width = boxW + 'px';
            video.style.height = boxH + 'px';
            video.style.top = (h - boxH) / 2 + 'px';
            video.style.left = (w - boxW) / 2 + 'px';
        } else if (sideways) {
            // Swap the box so the turned picture fills the screen height
            video.style.width = h + 'px';
            video.style.height = w + 'px';
            video.style.top = (h - w) / 2 + 'px';
            video.style.left = (w - h) / 2 + 'px';
        } else {
            video.style.width = '100%';
            video.style.height = '100%';
            video.style.top = '0';
            video.style.left = '0';
        }
        video.style.transform = this._rotation ? 'rotate(' + this._rotation + 'deg)' : '';
    }

    // ========================================================================
    // Speed & volume
    // ========================================================================

    isPlaybackSpeedSupported(speed) {
        return speed >= MIN_SPEED && speed <= MAX_SPEED;
    }

    setPlaybackSpeed(speed) {
        if (!this.isPlaybackSpeedSupported(speed)) return;
        this._speed = speed;
        if (this._video) this._video.playbackRate = speed;
    }

    getPlaybackSpeed() {
        return this._speed;
    }

    getBackendType() {
        return 'html5';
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
            return ctl ? ctl.getVolume() : Math.round((this._video ? this._video.volume : 1) * 100);
        } catch (_) {
            return 100;
        }
    }

    setVolume(volume) {
        const v = Math.max(0, Math.min(100, Math.round(volume)));
        const ctl = this._audioControl();
        try {
            if (ctl) ctl.setVolume(v);
            else if (this._video) this._video.volume = v / 100;
        } catch (_) {
            // Volume is the TV's
        }
        this.emit('volumechange');
    }

    isMuted() {
        const ctl = this._audioControl();
        try {
            return ctl ? ctl.isMute() : !!(this._video && this._video.muted);
        } catch (_) {
            return false;
        }
    }

    setMuted(muted) {
        const ctl = this._audioControl();
        try {
            if (ctl) ctl.setMute(!!muted);
            else if (this._video) this._video.muted = !!muted;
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

    suspend() {
        if (!this._started || !this._video) return;
        this._resumePlaying = !this._video.paused;
        this._video.pause();
    }

    restore() {
        if (this._resumePlaying) this.unpause();
        this._resumePlaying = false;
    }

    /** Take the <video> off the page, e.g. so AVPlay's plane behind it shows. */
    removeVideoElement() {
        const video = document.getElementById(VIDEO_ID);
        if (video && video.parentNode) video.parentNode.removeChild(video);
        this._video = null;
    }

    destroy() {
        this.stop();
        this.removeVideoElement();
        this.removeAllListeners();
    }
}
