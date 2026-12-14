/**
 * ============================================================================
 * Litefin Tizen - USB Player Page
 * ============================================================================
 * Plays a video or audio file from a USB drive with Samsung's native AVPlay
 * engine. Kept separate from PlayerPage / JellyfinPlayer, which are built
 * around Jellyfin items, PlaybackInfo and server progress reports.
 *
 * Route: /usb/play?dir=<virtual folder>&file=<file name>
 *
 * Remote:
 *   OK / Play / Pause     Play or pause
 *   Left / Right          Seek -10 s / +30 s (presses add up)
 *   Rewind / FastForward  Seek -60 s / +60 s
 *   Up                    Next audio track
 *   Down                  Next subtitle (off, sidecar file or embedded tracks)
 *   Prev / Next track     Previous / next file in the folder
 *   Stop / Back           Leave the player
 *
 * The position of an unfinished file is remembered and resumed next time.
 * A subtitle file next to the video with the same base name (Movie.srt,
 * Movie.en.srt, ...) is loaded automatically.
 * ============================================================================
 */

import '../styles/usb.css';

import Page from './Page.js';
import { router } from '../core/Router.js';
import { eventBus } from '../core/EventBus.js';
import { focusManager } from '../ui/FocusManager.js';
import { toast } from '../ui/Toast.js';
import { i18n } from '../utils/i18n.js';
import { logger } from '../utils/Logger.js';
import { storage } from '../utils/StorageService.js';
import { escapeHtml, sanitizeSubtitleText } from '../utils/Utils.js';
import { tizenAdapter } from '../tizen/TizenAdapter.js';
import { usbStorage, uriToPath, stripExtension } from '../tizen/UsbStorage.js';

const log = logger.create('UsbPlayerPage');

const AVPLAY_OBJECT_ID = 'litefin-usb-avplayer';
const RESUME_KEY_PREFIX = 'usb:resume:';
const OSD_HIDE_MS = 4000;
const SEEK_COMMIT_MS = 700;
const SEEK_SMALL_BACK_MS = 10000;
const SEEK_SMALL_FWD_MS = 30000;
const SEEK_LARGE_MS = 60000;
/** Do not offer to resume a file watched for less than this. */
const RESUME_MIN_MS = 30000;
/** Treat a file as finished once this close to the end. */
const RESUME_END_MARGIN_MS = 60000;

const KEY_PREVIOUS = 10232;
const KEY_NEXT = 10233;

/**
 * Format milliseconds as h:mm:ss or m:ss.
 * @param {number} ms
 * @returns {string}
 */
function formatTime(ms) {
    const total = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const ss = s < 10 ? '0' + s : String(s);
    if (h > 0) return h + ':' + (m < 10 ? '0' + m : m) + ':' + ss;
    return m + ':' + ss;
}

/**
 * Parse AVPlay track extra_info (a JSON string on most firmwares).
 * @param {*} info
 * @returns {Object}
 */
function parseExtraInfo(info) {
    if (!info) return {};
    if (typeof info === 'object') return info;
    try {
        return JSON.parse(info);
    } catch (_) {
        return {};
    }
}

class UsbPlayerPage extends Page {
    constructor() {
        super();
        this.title = i18n.t('UsbStorage');

        this._avplay = null;
        this._objectEl = null;
        this._playlist = [];
        this._subtitleFiles = [];
        this._index = -1;
        this._current = null;
        this._isAudio = false;

        this._duration = 0;
        this._position = 0;
        this._paused = false;
        this._started = false;
        this._destroyed = false;
        this._openToken = 0;
        this._triedUri = false;

        this._pendingSeekMs = null;
        this._seekTimer = null;
        // No AVPlay call is allowed between seekTo() and its callback
        this._seekInFlight = false;
        this._osdTimer = null;
        this._subtitleTimer = null;
        this._resumeMs = 0;
        this._sidecar = null;
        this._osdVisible = false;

        this._audioTracks = [];
        this._audioPos = 0;
        this._subtitleOptions = [];
        this._subtitlePos = 0;

        this._unsubs = [];
        this._onVisibilityChange = this._onVisibilityChange.bind(this);
    }

    render() {
        return `
            <div class="page usb-player-page">
                <div class="usb-audio-card hidden" id="usb-audio-card">
                    <div class="usb-audio-icon">
                        <svg width="160" height="160" viewBox="0 0 24 24"><path fill="currentColor" d="M12 13.535V3h8v3h-6v11a4 4 0 1 1-2-3.465M10 19a2 2 0 1 0 0-4a2 2 0 0 0 0 4"/></svg>
                    </div>
                    <div class="usb-audio-name" id="usb-audio-name"></div>
                </div>
                <div class="usb-subtitle" id="usb-subtitle"></div>
                <div class="usb-spinner hidden" id="usb-spinner"><div class="loading-spinner"></div></div>
                <div class="usb-osd" id="usb-osd">
                    <div class="usb-osd-title" id="usb-osd-title"></div>
                    <div class="usb-osd-bar"><div class="usb-osd-fill" id="usb-osd-fill"></div></div>
                    <div class="usb-osd-row">
                        <span class="usb-osd-state" id="usb-osd-state"></span>
                        <span class="usb-osd-time" id="usb-osd-time">0:00 / 0:00</span>
                    </div>
                    <div class="usb-osd-row usb-osd-tracks">
                        <span id="usb-osd-audio"></span>
                        <span id="usb-osd-sub"></span>
                    </div>
                    <div class="usb-osd-hint">${escapeHtml(i18n.t('UsbPlayerHint'))}</div>
                </div>
            </div>
        `;
    }

    async onInit() {
        // The player drives the remote itself; keep the focus engine out of it
        focusManager.suspend();

        document.body.classList.add('player-active');
        document.documentElement.classList.add('player-active');

        this._bindKeys();
        document.addEventListener('visibilitychange', this._onVisibilityChange);

        try {
            this._avplay = typeof webapis !== 'undefined' && webapis.avplay ? webapis.avplay : null;
        } catch (_) {
            this._avplay = null;
        }
        if (!this._avplay) {
            this._fail(i18n.t('UsbNotSupported'));
            return;
        }

        const dir = this.params.dir || '';
        const file = this.params.file || '';
        try {
            const entries = await usbStorage.listDirectory(dir);
            if (this._destroyed) return;
            const selected = entries.find((e) => e.name === file);
            if (!selected) throw new Error('File not found: ' + file);

            // The playlist is every file of the same kind in the folder, so
            // Next/Previous walk through the episodes of a season.
            this._playlist = entries.filter((e) => !e.isDirectory && e.kind === selected.kind);
            this._subtitleFiles = entries.filter((e) => e.kind === 'subtitle');
            this._index = this._playlist.indexOf(selected);
        } catch (err) {
            log.error('Failed to read USB folder for playback', err);
            this._fail(i18n.t('UsbReadError'));
            return;
        }

        this.markReady();
        this._openCurrent();
    }

    onBack() {
        // Let the router go back; destroy() tears the player down
        return false;
    }

    destroy() {
        this._destroyed = true;
        this._openToken++;
        this._saveResume();
        this._closePlayer();

        clearTimeout(this._seekTimer);
        clearTimeout(this._osdTimer);
        clearTimeout(this._subtitleTimer);

        for (let i = 0; i < this._unsubs.length; i++) {
            try {
                this._unsubs[i]();
            } catch (_) {
                // Already unsubscribed
            }
        }
        this._unsubs = [];
        document.removeEventListener('visibilitychange', this._onVisibilityChange);

        this._removeObject();
        document.body.classList.remove('player-active');
        document.documentElement.classList.remove('player-active');
        try {
            // Present from Litefin 2.12; older bases simply skip the compositor reset
            if (typeof tizenAdapter.resetCompositorLayer === 'function') tizenAdapter.resetCompositorLayer();
        } catch (_) {
            // Not on Tizen
        }

        eventBus.emit('player:stopped');
        focusManager.resume();
        super.destroy();
    }

    // ========================================================================
    // Playback
    // ========================================================================

    _openCurrent() {
        const entry = this._playlist[this._index];
        if (!entry) {
            router.back();
            return;
        }

        this._saveResume();
        this._closePlayer();

        const token = ++this._openToken;
        this._current = entry;
        this._isAudio = entry.kind === 'audio';
        this._duration = 0;
        this._position = 0;
        this._paused = false;
        this._started = false;
        this._pendingSeekMs = null;
        this._seekInFlight = false;
        this._audioTracks = [];
        this._subtitleOptions = [];
        this._resumeMs = this._loadResume(entry);
        this._clearSubtitle();

        this.$('#usb-osd-title').textContent = entry.name;
        this.$('#usb-audio-name').textContent = entry.name;
        this.$('#usb-audio-card').classList.toggle('hidden', !this._isAudio);
        this._showSpinner(true);
        this._showOsd(true);
        this._updateOsd();

        this._ensureObject();
        const path = uriToPath(entry.uri);
        log.info('Opening USB file', { path, index: this._index, count: this._playlist.length });
        this._triedUri = false;
        this._openSource(path, token);
    }

    /**
     * open → listener → display → sidecar subtitle → prepareAsync → play.
     * Some firmwares want the absolute path, others the file:// URI: try the
     * path first and fall back to the URI once.
     */
    _openSource(source, token) {
        const av = this._avplay;
        try {
            av.open(source);
            av.setListener(this._createListener(token));
            this._applyDisplay();

            const sidecar = this._findSidecarSubtitle();
            if (sidecar) {
                try {
                    av.setExternalSubtitlePath(uriToPath(sidecar.uri));
                    log.info('Loaded sidecar subtitle', sidecar.name);
                } catch (err) {
                    log.warn('setExternalSubtitlePath failed', err && err.message);
                }
            }
            this._sidecar = sidecar;

            av.prepareAsync(
                () => {
                    if (token !== this._openToken || this._destroyed) return;
                    this._onPrepared();
                },
                (err) => {
                    if (token !== this._openToken || this._destroyed) return;
                    this._onOpenError(err, token);
                }
            );
        } catch (err) {
            this._onOpenError(err, token);
        }
    }

    _onOpenError(err, token) {
        log.warn('AVPlay could not open file', err && (err.name || err.message));
        const entry = this._current;
        if (!this._triedUri && entry && entry.uri && entry.uri !== uriToPath(entry.uri)) {
            this._triedUri = true;
            this._closePlayer();
            this._openSource(entry.uri, token);
            return;
        }
        this._fail(i18n.t('UsbPlaybackError'));
    }

    _onPrepared() {
        const av = this._avplay;
        try {
            this._duration = av.getDuration() || 0;
        } catch (_) {
            this._duration = 0;
        }
        try {
            av.play();
        } catch (err) {
            this._fail(i18n.t('UsbPlaybackError'));
            return;
        }
        this._started = true;
        // Track and subtitle calls are refused in the READY state, so only
        // once play() has moved AVPlay to PLAYING
        this._readTracks();
        this._showSpinner(false);
        eventBus.emit('player:playing');

        if (this._resumeMs > 0 && (!this._duration || this._resumeMs < this._duration - RESUME_END_MARGIN_MS)) {
            toast.show(i18n.t('UsbResumedAt', [formatTime(this._resumeMs)]), 3000);
            this._seekTo(this._resumeMs);
        }
        this._updateOsd();
        this._scheduleOsdHide();
    }

    _createListener(token) {
        const live = () => token === this._openToken && !this._destroyed;
        return {
            onbufferingstart: () => {
                if (live()) this._showSpinner(true);
            },
            onbufferingcomplete: () => {
                if (live()) this._showSpinner(false);
            },
            oncurrentplaytime: (ms) => {
                if (!live()) return;
                this._position = ms;
                if (this._osdVisible) this._updateOsd();
            },
            onstreamcompleted: () => {
                if (!live()) return;
                this._clearResume(this._current);
                this._resumeMs = 0;
                if (this._index < this._playlist.length - 1) {
                    this._index++;
                    this._openCurrent();
                } else {
                    router.back();
                }
            },
            onsubtitlechange: (duration, text) => {
                if (live()) this._showSubtitle(text, duration);
            },
            onerror: (type) => {
                if (!live()) return;
                log.error('AVPlay error', type);
                this._fail(i18n.t('UsbPlaybackError'));
            },
            onevent: () => {},
            ondrmevent: () => {}
        };
    }

    _closePlayer() {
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

    _togglePause() {
        if (!this._started || this._seekInFlight) return;
        try {
            if (this._paused) {
                this._avplay.play();
                this._paused = false;
                eventBus.emit('player:playing');
            } else {
                this._avplay.pause();
                this._paused = true;
                eventBus.emit('player:paused');
                this._saveResume();
            }
        } catch (err) {
            log.warn('Play/pause failed', err && err.message);
        }
        this._showOsd();
    }

    /**
     * Queue a relative seek. Repeated presses accumulate and are committed
     * once the remote goes quiet, so holding Right does a single native seek.
     */
    _seekBy(deltaMs) {
        if (!this._started) return;
        const base = this._pendingSeekMs !== null ? this._pendingSeekMs : this._position;
        let target = base + deltaMs;
        if (target < 0) target = 0;
        if (this._duration && target > this._duration - 2000) target = Math.max(0, this._duration - 2000);
        this._pendingSeekMs = target;
        this._showOsd();
        this._scheduleSeekCommit();
    }

    _scheduleSeekCommit() {
        clearTimeout(this._seekTimer);
        this._seekTimer = setTimeout(() => {
            if (this._seekInFlight) {
                this._scheduleSeekCommit();
                return;
            }
            const ms = this._pendingSeekMs;
            this._pendingSeekMs = null;
            if (ms !== null) this._seekTo(ms);
        }, SEEK_COMMIT_MS);
    }

    _seekTo(ms) {
        const target = Math.round(ms);
        const token = this._openToken;
        this._clearSubtitle();
        this._seekInFlight = true;
        const done = () => {
            if (token !== this._openToken) return;
            this._seekInFlight = false;
            this._updateOsd();
        };
        try {
            this._avplay.seekTo(
                target,
                () => {
                    this._position = target;
                    done();
                },
                (err) => {
                    log.warn('seekTo failed', err && err.message);
                    done();
                }
            );
        } catch (err) {
            log.warn('seekTo threw', err && err.message);
            this._seekInFlight = false;
        }
    }

    _playRelative(step) {
        const next = this._index + step;
        if (next < 0 || next >= this._playlist.length) return;
        this._index = next;
        this._openCurrent();
    }

    _fail(message) {
        this._showSpinner(false);
        toast.error(message, 4000);
        // Leave once the current navigation settles
        setTimeout(() => {
            if (!this._destroyed) router.back();
        }, 0);
    }

    // ========================================================================
    // Tracks & Subtitles
    // ========================================================================

    _readTracks() {
        let tracks = [];
        try {
            tracks = this._avplay.getTotalTrackInfo() || [];
        } catch (_) {
            tracks = [];
        }

        const audio = [];
        const text = [];
        for (let i = 0; i < tracks.length; i++) {
            const t = tracks[i];
            const info = parseExtraInfo(t.extra_info);
            if (t.type === 'AUDIO') {
                const lang = info.language || '';
                const channels = info.channels ? info.channels + 'ch' : '';
                audio.push({ index: t.index, label: [lang, channels].filter(Boolean).join(' ') });
            } else if (t.type === 'TEXT') {
                text.push({ index: t.index, label: info.track_lang || info.language || '' });
            }
        }
        this._audioTracks = audio;
        this._audioPos = 0;

        // Subtitle choices: Off, then the sidecar file if there is one
        // (AVPlay cannot switch between a sidecar and embedded tracks),
        // otherwise the embedded text tracks.
        const options = [{ type: 'off', label: i18n.t('Off') }];
        if (this._sidecar) {
            options.push({ type: 'sidecar', label: this._sidecar.name });
        } else {
            for (let i = 0; i < text.length; i++) {
                options.push({
                    type: 'embedded',
                    index: text[i].index,
                    label: text[i].label || i18n.t('UsbTrackNumber', [String(i + 1)])
                });
            }
        }
        this._subtitleOptions = options;

        // A sidecar file is an explicit choice: show it. Embedded tracks start off.
        this._applySubtitleOption(this._sidecar ? 1 : 0);
    }

    _cycleAudio() {
        if (this._seekInFlight || this._audioTracks.length < 2) {
            this._showOsd();
            return;
        }
        this._audioPos = (this._audioPos + 1) % this._audioTracks.length;
        try {
            this._avplay.setSelectTrack('AUDIO', this._audioTracks[this._audioPos].index);
        } catch (err) {
            log.warn('Audio track switch failed', err && err.message);
        }
        this._showOsd();
    }

    _cycleSubtitle() {
        if (this._seekInFlight || this._subtitleOptions.length < 2) {
            this._showOsd();
            return;
        }
        this._applySubtitleOption((this._subtitlePos + 1) % this._subtitleOptions.length);
        this._showOsd();
    }

    _applySubtitleOption(pos) {
        const option = this._subtitleOptions[pos];
        if (!option) return;
        this._subtitlePos = pos;
        this._clearSubtitle();
        try {
            if (option.type === 'off') {
                this._avplay.setSilentSubtitle(true);
            } else {
                if (option.type === 'embedded') this._avplay.setSelectTrack('TEXT', option.index);
                this._avplay.setSilentSubtitle(false);
            }
        } catch (err) {
            log.warn('Subtitle switch failed', err && err.message);
        }
    }

    /**
     * Subtitle file in the same folder whose name starts with the video's
     * base name: "Movie.srt" first, then "Movie.en.srt" and the like.
     */
    _findSidecarSubtitle() {
        if (this._isAudio || !this._current) return null;
        const base = stripExtension(this._current.name).toLowerCase();
        let partial = null;
        for (let i = 0; i < this._subtitleFiles.length; i++) {
            const sub = this._subtitleFiles[i];
            const subBase = stripExtension(sub.name).toLowerCase();
            if (subBase === base) return sub;
            if (!partial && subBase.indexOf(base + '.') === 0) partial = sub;
        }
        return partial;
    }

    _showSubtitle(text, duration) {
        if (this._subtitlePos === 0) return;
        const el = this.$('#usb-subtitle');
        if (!el) return;
        el.innerHTML = sanitizeSubtitleText(text).replace(/\r?\n/g, '<br>');
        clearTimeout(this._subtitleTimer);
        const ms = parseInt(duration, 10);
        if (ms > 0) {
            this._subtitleTimer = setTimeout(() => this._clearSubtitle(), ms);
        }
    }

    _clearSubtitle() {
        clearTimeout(this._subtitleTimer);
        const el = this.$('#usb-subtitle');
        if (el) el.innerHTML = '';
    }

    // ========================================================================
    // Display & OSD
    // ========================================================================

    _ensureObject() {
        let el = document.getElementById(AVPLAY_OBJECT_ID);
        if (!el) {
            el = document.createElement('object');
            el.id = AVPLAY_OBJECT_ID;
            el.type = 'application/avplayer';
            el.setAttribute('aria-hidden', 'true');
            el.style.position = 'fixed';
            el.style.top = '0px';
            el.style.left = '0px';
            el.style.width = '100%';
            el.style.height = '100%';
            el.style.pointerEvents = 'none';
            el.style.zIndex = '0';
            document.body.appendChild(el);
        }
        this._objectEl = el;
    }

    _removeObject() {
        const el = this._objectEl || document.getElementById(AVPLAY_OBJECT_ID);
        if (el && el.parentNode) el.parentNode.removeChild(el);
        this._objectEl = null;
    }

    _applyDisplay() {
        if (this._isAudio) return;
        try {
            const w = window.innerWidth || 1920;
            const h = window.innerHeight || 1080;
            this._avplay.setDisplayRect(0, 0, w, h);
            this._avplay.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');
        } catch (err) {
            log.warn('Display setup failed', err && err.message);
        }
    }

    _showSpinner(show) {
        const el = this.$('#usb-spinner');
        if (el) el.classList.toggle('hidden', !show);
    }

    _showOsd(sticky) {
        const el = this.$('#usb-osd');
        if (!el) return;
        el.classList.remove('hidden');
        this.el.classList.add('osd-visible');
        this._osdVisible = true;
        this._updateOsd();
        if (!sticky) this._scheduleOsdHide();
    }

    _scheduleOsdHide() {
        clearTimeout(this._osdTimer);
        this._osdTimer = setTimeout(() => {
            // Keep the OSD up while paused, seeking or playing music
            if (this._paused || this._pendingSeekMs !== null || this._isAudio) {
                this._scheduleOsdHide();
                return;
            }
            const el = this.$('#usb-osd');
            if (el) el.classList.add('hidden');
            if (this.el) this.el.classList.remove('osd-visible');
            this._osdVisible = false;
        }, OSD_HIDE_MS);
    }

    _updateOsd() {
        if (!this.el) return;
        const pos = this._pendingSeekMs !== null ? this._pendingSeekMs : this._position;
        const pct = this._duration ? Math.min(100, (pos / this._duration) * 100) : 0;
        this.$('#usb-osd-fill').style.width = pct.toFixed(2) + '%';
        this.$('#usb-osd-time').textContent = formatTime(pos) + ' / ' + formatTime(this._duration);

        let stateText = '';
        if (this._pendingSeekMs !== null) stateText = i18n.t('UsbSeeking');
        else if (this._paused) stateText = i18n.t('UsbPaused');
        if (this._playlist.length > 1) {
            stateText += (stateText ? '  ·  ' : '') + (this._index + 1) + ' / ' + this._playlist.length;
        }
        this.$('#usb-osd-state').textContent = stateText;

        const audio = this._audioTracks[this._audioPos];
        this.$('#usb-osd-audio').textContent =
            this._audioTracks.length > 1
                ? i18n.t('Audio') +
                  ': ' +
                  (audio.label || this._audioPos + 1) +
                  ` (${this._audioPos + 1}/${this._audioTracks.length})`
                : '';
        const sub = this._subtitleOptions[this._subtitlePos];
        this.$('#usb-osd-sub').textContent =
            this._subtitleOptions.length > 1 && sub ? i18n.t('Subtitles') + ': ' + sub.label : '';
    }

    // ========================================================================
    // Input & Lifecycle
    // ========================================================================

    _bindKeys() {
        const on = (name, fn) => {
            this._unsubs.push(
                eventBus.on(name, (e) => {
                    if (e && typeof e.preventDefault === 'function') e.preventDefault();
                    fn(e);
                })
            );
        };
        on('key:enter', () => this._togglePause());
        on('key:playPause', () => this._togglePause());
        on('key:play', () => {
            if (this._paused) this._togglePause();
            else this._showOsd();
        });
        on('key:pause', () => {
            if (!this._paused) this._togglePause();
        });
        on('key:left', () => this._seekBy(-SEEK_SMALL_BACK_MS));
        on('key:right', () => this._seekBy(SEEK_SMALL_FWD_MS));
        on('key:rewind', () => this._seekBy(-SEEK_LARGE_MS));
        on('key:fastForward', () => this._seekBy(SEEK_LARGE_MS));
        on('key:up', () => this._cycleAudio());
        on('key:down', () => this._cycleSubtitle());
        on('key:info', () => this._showOsd());
        on('key:stop', () => router.back());
        on('key:channelUp', () => this._playRelative(1));
        on('key:channelDown', () => this._playRelative(-1));
        this._unsubs.push(
            eventBus.on('key:any', (data) => {
                const code = data && data.keyCode;
                if (code === KEY_NEXT) this._playRelative(1);
                else if (code === KEY_PREVIOUS) this._playRelative(-1);
            })
        );
    }

    /**
     * AVPlay must be suspended while the app is in the background and
     * restored when it comes back, or the hardware decoder errors out.
     */
    _onVisibilityChange() {
        if (!this._avplay || !this._started) return;
        try {
            if (document.hidden) {
                this._saveResume();
                this._avplay.suspend();
            } else {
                this._avplay.restore();
                if (this._paused) this._avplay.pause();
                this._showOsd();
            }
        } catch (err) {
            log.warn('AVPlay suspend/restore failed', err && err.message);
        }
    }

    // ========================================================================
    // Resume positions
    // ========================================================================

    _resumeKey(entry) {
        return RESUME_KEY_PREFIX + entry.path + '|' + entry.size;
    }

    _loadResume(entry) {
        const ms = parseInt(storage.getItem(this._resumeKey(entry)), 10);
        return ms > 0 ? ms : 0;
    }

    _saveResume() {
        const entry = this._current;
        if (!entry || !this._started) return;
        const pos = this._position;
        if (pos < RESUME_MIN_MS || (this._duration && pos > this._duration - RESUME_END_MARGIN_MS)) {
            this._clearResume(entry);
            return;
        }
        storage.setItem(this._resumeKey(entry), String(Math.round(pos)));
    }

    _clearResume(entry) {
        if (entry) storage.removeItem(this._resumeKey(entry));
    }
}

export default UsbPlayerPage;
