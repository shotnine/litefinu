/**
 * ============================================================================
 * Litefin Tizen - USB Player Page
 * ============================================================================
 * Plays a video or audio file from a USB drive with Samsung's native AVPlay
 * engine, or HTML5 <video> for speeds AVPlay cannot do (UsbPlayer), under the same player OSD as server playback
 * (UsbOSDController): seek bar, skip buttons, audio and subtitle menus,
 * aspect ratio, speed, subtitle offset and appearance, plus Rotate.
 *
 * Route: /usb/play?dir=<virtual folder>&file=<file name>
 *
 * Previous/Next (OSD buttons, Channel Up/Down, the remote's track keys) walk
 * the files of the same kind in the folder. The position of an unfinished
 * file and its rotation are remembered. A subtitle file next to the video
 * with the same base name (Movie.srt, Movie.en.srt, ...) is loaded too.
 * ============================================================================
 */

import '../styles/player-page.css';
import '../styles/player-osd.css';
import '../styles/player-modals.css';
import '../styles/usb.css';

import Page from './Page.js';
import { router } from '../core/Router.js';
import { eventBus } from '../core/EventBus.js';
import { focusManager } from '../ui/FocusManager.js';
import { globalClock } from '../ui/GlobalClock.js';
import { toast } from '../ui/Toast.js';
import { i18n } from '../utils/i18n.js';
import { logger } from '../utils/Logger.js';
import { storage } from '../utils/StorageService.js';
import { PlayerSettings } from '../utils/PlayerSettings.js';
import SubtitleStyles from '../utils/SubtitleStyles.js';
import FontLoader from '../utils/FontLoader.js';
import { sanitizeSubtitleText } from '../utils/Utils.js';
import { tizenAdapter } from '../tizen/TizenAdapter.js';
import { usbStorage, uriToPath, stripExtension } from '../tizen/UsbStorage.js';
import { UsbPlayer } from '../tizen/UsbPlayer.js';
import UsbOSDController from '../player/osd/UsbOSDController.js';

const log = logger.create('UsbPlayerPage');

const RESUME_KEY_PREFIX = 'usb:resume:';
const ROTATION_KEY_PREFIX = 'usb:rotation:';
const VERTICAL_KEY_PREFIX = 'usb:vertical:';
/** Files watched for less than this start from the beginning next time */
const RESUME_MIN_MS = 30000;
/** Files within this of the end count as finished */
const RESUME_END_MARGIN_MS = 60000;
const TICKS_PER_MS = 10000;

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

class UsbPlayerPage extends Page {
    constructor() {
        super();
        this.title = i18n.t('UsbStorage');

        this._player = null;
        this._osd = null;
        this._playlist = [];
        this._subtitleFiles = [];
        this._index = -1;
        this._current = null;
        this._isAudio = false;
        this._destroyed = false;
        this._exiting = false;
        this._loadToken = 0;

        this._subtitleData = null;
        this._subtitleTimer = null;

        // Read by OSDController
        this._isSwitching = false;

        this._onVisibilityChange = this._onVisibilityChange.bind(this);
    }

    get osd() {
        return this._osd;
    }

    render() {
        return `
            <div class="page player-page usb-player-page">
                <div id="player-container" class="player-container"></div>
                <div class="usb-audio-card hidden" id="usb-audio-card">
                    <div class="usb-audio-icon">
                        <svg width="160" height="160" viewBox="0 0 24 24"><path fill="currentColor" d="M12 13.535V3h8v3h-6v11a4 4 0 1 1-2-3.465M10 19a2 2 0 1 0 0-4a2 2 0 0 0 0 4"/></svg>
                    </div>
                    <div class="usb-audio-name" id="usb-audio-name"></div>
                </div>
                <div class="usb-spinner hidden" id="usb-spinner"><div class="loading-spinner"></div></div>
                <div id="osd-overlay" class="player-osd"></div>
                <div id="subtitle-overlay" class="subtitle-overlay pos-bottom hidden"></div>
                <div id="subtitle-top-overlay" class="subtitle-overlay pos-top hidden"></div>
            </div>
        `;
    }

    async onInit() {
        // The OSD drives the remote itself; keep the focus engine out of it
        focusManager.suspend();
        // The OSD has its own clock
        globalClock.setVisibility(false);
        document.body.classList.add('player-active');
        document.documentElement.classList.add('player-active');
        document.addEventListener('visibilitychange', this._onVisibilityChange);

        this._player = new UsbPlayer();
        if (!this._player.isSupported()) {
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
            // Previous/Next walk through the episodes of a season
            this._playlist = entries.filter((e) => !e.isDirectory && e.kind === selected.kind);
            this._subtitleFiles = entries.filter((e) => e.kind === 'subtitle');
            this._index = this._playlist.indexOf(selected);
            this._isAudio = selected.kind === 'audio';
        } catch (err) {
            log.error('Failed to read USB folder for playback', err);
            this._fail(i18n.t('UsbReadError'));
            return;
        }

        this._bindPlayerEvents();
        this._mountOsd();
        this._bindKeys();

        this.markReady();
        this._openCurrent();
    }

    onBack() {
        // The OSD closes menus, then hides itself, then emits 'exit'
        if (this._osd && this._osd.handleBack()) return true;
        this._exit();
        return true;
    }

    destroy() {
        this._destroyed = true;
        this._loadToken++;
        this._saveResume();
        clearTimeout(this._subtitleTimer);
        document.removeEventListener('visibilitychange', this._onVisibilityChange);

        if (this._player) this._player.stop();

        document.body.classList.remove('player-active');
        document.documentElement.classList.remove('player-active');

        eventBus.emit('player:stopped');
        globalClock.setVisibility(true);
        focusManager.resume();

        // Takes the OSD (a child component) down with the page
        super.destroy();

        if (this._player) this._player.destroy();
        this._player = null;
        try {
            // Present from Litefin 2.12; older bases simply skip the compositor reset
            if (typeof tizenAdapter.resetCompositorLayer === 'function') tizenAdapter.resetCompositorLayer();
        } catch (_) {
            // Not on Tizen
        }
    }

    // ========================================================================
    // Setup
    // ========================================================================

    _mountOsd() {
        const container = this.$('#osd-overlay');
        this._osd = new UsbOSDController(this._player, {
            item: this._itemFor(this._playlist[this._index]),
            isAudio: this._isAudio,
            playerPage: this,
            hasPrevious: () => this._index > 0,
            hasNext: () => this._index < this._playlist.length - 1,
            onRotate: () => this._rotate()
        });
        this._osd.mount(container);
        this.addChild(this._osd);
    }

    _bindPlayerEvents() {
        const player = this._player;
        player.on('subtitlechange', (data) => this._renderSubtitle(data));
        player.on('subtitlerefresh', () => this._renderSubtitle(this._subtitleData));
        player.on('buffering', (on) => this._showSpinner(on));
        player.on('playing', () => eventBus.emit('player:playing'));
        player.on('pause', () => {
            eventBus.emit('player:paused');
            this._saveResume();
        });
        player.on('ended', () => {
            this._clearResume(this._current);
            if (this._index < this._playlist.length - 1) this._playRelative(1);
            else this._exit();
        });
        player.on('aspectchange', ({ mode }) => {
            if (!this._current) return;
            const key = VERTICAL_KEY_PREFIX + this._current.path;
            if (mode === 'vertical') storage.setItem(key, '1');
            else storage.removeItem(key);
        });
        player.on('error', () => this._fail(i18n.t('UsbPlaybackError')));
        player.on('enginechange', ({ engine, reason }) => {
            const key = reason === 'fallback' ? 'UsbEngineFallback'
                : reason === 'switchfailed' ? 'UsbEngineSwitchFailed'
                    : engine === 'html5' ? 'UsbEngineHtml5' : 'UsbEngineAvplay';
            toast.show(i18n.t(key), 3000);
            if (this._osd) this._osd.syncTracks();
        });
    }

    /**
     * Remote keys the OSD leaves to the page (it handles OK, arrows, Info
     * and Options itself). Registered with this.on so they go with the page.
     */
    _bindKeys() {
        this.on('key:playPause', () => this._onRemotePlayPause());
        this.on('key:play', () => {
            if (this._player.isPaused()) this._onRemotePlayPause();
        });
        this.on('key:pause', () => {
            if (!this._player.isPaused()) this._onRemotePlayPause();
        });
        this.on('key:stop', () => this._exit());
        this.on('key:rewind', () => this._osd && this._osd._executeAction('rewind'));
        this.on('key:fastForward', () => this._osd && this._osd._executeAction('fastForward'));
        this.on('key:channelUp', () => this._playRelative(1));
        this.on('key:channelDown', () => this._playRelative(-1));
        this.on('key:any', (data) => {
            const code = data && data.keyCode;
            if (code === KEY_NEXT) this._playRelative(1);
            else if (code === KEY_PREVIOUS) this._playRelative(-1);
        });

        // Emitted by the OSD
        this.on('exit', () => this._exit());
        this.on('next', () => this._playRelative(1));
        this.on('previous', () => this._playRelative(-1));
    }

    // ========================================================================
    // Playback
    // ========================================================================

    _itemFor(entry) {
        const type = this._isAudio ? 'Audio' : 'Video';
        return {
            Id: 'usb:' + (entry ? entry.path : ''),
            Name: entry ? stripExtension(entry.name) : '',
            Type: type,
            MediaType: type
        };
    }

    _openCurrent() {
        const entry = this._playlist[this._index];
        if (!entry) {
            this._exit();
            return;
        }
        const token = ++this._loadToken;
        this._current = entry;
        this._isSwitching = true;
        this._renderSubtitle(null);

        const name = this.$('#usb-audio-name');
        if (name) name.textContent = stripExtension(entry.name);
        const card = this.$('#usb-audio-card');
        if (card) card.classList.toggle('hidden', !this._isAudio);
        this._showSpinner(true);
        this._osd.updateItem(this._itemFor(entry));

        // "Vertical" belongs to one file; the other picture settings carry over
        const vertical = storage.getItem(VERTICAL_KEY_PREFIX + entry.path) === '1';
        if (vertical) this._player.setAspectRatio('vertical');
        else if (this._player.getAspectRatio() === 'vertical') this._player.setAspectRatio('auto');

        const resumeMs = this._loadResume(entry);
        const sidecar = this._findSidecarSubtitle();
        log.info('Opening USB file', { path: uriToPath(entry.uri), index: this._index, count: this._playlist.length });

        this._player
            .load({
                path: uriToPath(entry.uri),
                uri: entry.uri,
                entryPath: entry.path,
                subtitlePath: sidecar ? uriToPath(sidecar.uri) : null,
                subtitleName: sidecar ? sidecar.name : null,
                subtitleEntryPath: sidecar ? sidecar.path : null,
                isVideo: !this._isAudio,
                startMs: resumeMs,
                rotation: this._loadRotation(entry)
            })
            .then(() => {
                if (token !== this._loadToken || this._destroyed) return;
                this._isSwitching = false;
                this._showSpinner(false);
                this._osd.syncTracks();
                if (resumeMs > 0) toast.show(i18n.t('UsbResumedAt', [formatTime(resumeMs)]), 3000);
            })
            .catch((err) => {
                if (token !== this._loadToken || this._destroyed) return;
                this._isSwitching = false;
                log.warn('Could not play file', err && (err.name || err.message));
                this._fail(i18n.t('UsbPlaybackError'));
            });
    }

    _playRelative(step) {
        const next = this._index + step;
        if (next < 0 || next >= this._playlist.length) return;
        this._saveResume();
        this._index = next;
        this._openCurrent();
    }

    /** Mirrors PlayerPage: confirm a pending scrub, else toggle, with OSD feedback. */
    _onRemotePlayPause() {
        const osd = this._osd;
        if (osd && osd.hasPendingSeekConfirmation()) {
            osd.confirmPendingSeek('playPause');
            return;
        }
        const wasPaused = this._player.isPaused();
        this._player.togglePlay();
        if (!osd) return;
        if (PlayerSettings.get('osdLayout') === 'hidden' && !osd.isOsdVisible) {
            osd.showStealthHud(wasPaused ? 'play' : 'pause');
        } else {
            osd.showAndFocusPlayPause();
            osd.updatePlayPauseButton();
        }
    }

    _rotate() {
        if (!this._current || !this._player.isStarted()) return;
        const next = (this._player.getRotation() + 90) % 360;
        if (!this._player.setRotation(next)) {
            toast.error(i18n.t('UsbRotateUnsupported'), 3000);
            return;
        }
        const key = ROTATION_KEY_PREFIX + this._current.path;
        if (next) storage.setItem(key, String(next));
        else storage.removeItem(key);
        toast.show(i18n.t('UsbRotation', [String(next)]), 1500);
    }

    _loadRotation(entry) {
        const deg = parseInt(storage.getItem(ROTATION_KEY_PREFIX + entry.path), 10);
        return deg === 90 || deg === 180 || deg === 270 ? deg : 0;
    }

    _exit() {
        if (this._exiting || this._destroyed) return;
        this._exiting = true;
        router.back();
    }

    _fail(message) {
        this._showSpinner(false);
        toast.error(message, 4000);
        // Leave once the current navigation settles
        setTimeout(() => this._exit(), 0);
    }

    _showSpinner(show) {
        const el = this.$('#usb-spinner');
        if (el) el.classList.toggle('hidden', !show);
    }

    // ========================================================================
    // Subtitles
    // ========================================================================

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

    /**
     * Draw an AVPlay cue in the player's subtitle overlay with the user's
     * subtitle appearance settings.
     * @param {{text: string, duration: number}|null} data
     */
    _renderSubtitle(data) {
        clearTimeout(this._subtitleTimer);
        const overlay = document.getElementById('subtitle-overlay');
        if (!overlay) return;
        const text = data && typeof data.text === 'string' ? data.text.trim() : '';
        if (!text) {
            this._subtitleData = null;
            overlay.innerHTML = '';
            overlay.classList.add('hidden');
            return;
        }
        this._subtitleData = data;
        overlay.innerHTML = `<span class="subtitle-line">${sanitizeSubtitleText(text).replace(/\r?\n/g, '<br>')}</span>`;
        overlay.classList.remove('hidden');
        SubtitleStyles.applyStyles(overlay, SubtitleStyles.getWindowStyles());
        const styles = SubtitleStyles.getTextStyles(false);
        const span = overlay.querySelector('.subtitle-line');
        SubtitleStyles.applyStyles(span, styles);

        const fontId = SubtitleStyles.getCurrentFontId();
        if (fontId && !FontLoader.isFontLoaded(fontId) && !FontLoader.hasFontFailed(fontId)) {
            FontLoader.loadFont(fontId).then((loaded) => {
                if (loaded && span.isConnected) SubtitleStyles.applyStyles(span, styles);
            });
        }

        if (data.duration > 0) {
            this._subtitleTimer = setTimeout(() => this._renderSubtitle(null), data.duration);
        }
    }

    // ========================================================================
    // Lifecycle
    // ========================================================================

    /**
     * AVPlay must be suspended while the app is in the background and
     * restored when it comes back, or the hardware decoder errors out.
     */
    _onVisibilityChange() {
        if (!this._player || !this._player.isStarted()) return;
        if (document.hidden) {
            this._saveResume();
            this._player.suspend();
        } else {
            this._player.restore();
            if (this._osd) this._osd.show();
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
        const player = this._player;
        if (!entry || !player || !player.isStarted()) return;
        const pos = player.getCurrentPositionTicks() / TICKS_PER_MS;
        const duration = player.getDurationTicks() / TICKS_PER_MS;
        if (pos < RESUME_MIN_MS || (duration && pos > duration - RESUME_END_MARGIN_MS)) {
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
