/**
 * ============================================================================
 * Litefin Tizen - USB Browser Page
 * ============================================================================
 * Lists the removable drives plugged into a Samsung TV and lets the user walk
 * their folders and play video / audio files with the native AVPlay engine.
 *
 * Routes:
 *   /usb              → drive list
 *   /usb?dir=<path>   → contents of a virtual folder ("removable_sda1/Movies")
 *
 * Each folder is its own history entry, so the remote's Back key walks up the
 * tree for free. Works without a Jellyfin server.
 * ============================================================================
 */

import '../styles/usb.css';

import Page from './Page.js';
import { router } from '../core/Router.js';
import { state } from '../core/StateManager.js';
import { focusManager } from '../ui/FocusManager.js';
import { i18n } from '../utils/i18n.js';
import { logger } from '../utils/Logger.js';
import { escapeHtml } from '../utils/Utils.js';
import { usbStorage } from '../tizen/UsbStorage.js';

const log = logger.create('UsbBrowserPage');

const SECTION = 'usb-list';
const RESCAN_MS = 3000;

const ICONS = {
    drive: '<svg width="40" height="40" viewBox="0 0 24 24"><path fill="currentColor" d="M8 2h8v6h1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1h1zm2 2v4h4V4zm-2 6v10h8V10z"/></svg>',
    folder: '<svg width="40" height="40" viewBox="0 0 24 24"><path fill="currentColor" d="M12.414 5H21a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h7.414zM4 5v14h16V7h-8.414l-2-2z"/></svg>',
    video: '<svg width="40" height="40" viewBox="0 0 24 24"><path fill="currentColor" d="M2 3.993A1 1 0 0 1 2.992 3h18.016c.548 0 .992.445.992.993v16.014a1 1 0 0 1-.992.993H2.992A.993.993 0 0 1 2 20.007zM4 5v14h16V5zm6.622 3.415l4.879 3.252a.4.4 0 0 1 0 .666l-4.88 3.252a.4.4 0 0 1-.621-.332V8.747a.4.4 0 0 1 .622-.332"/></svg>',
    audio: '<svg width="40" height="40" viewBox="0 0 24 24"><path fill="currentColor" d="M12 13.535V3h8v3h-6v11a4 4 0 1 1-2-3.465M10 19a2 2 0 1 0 0-4a2 2 0 0 0 0 4"/></svg>'
};

/**
 * Human readable file size.
 * @param {number} bytes
 * @returns {string}
 */
function formatSize(bytes) {
    if (!bytes) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return (unit >= 3 ? value.toFixed(1) : Math.round(value)) + ' ' + units[unit];
}

class UsbBrowserPage extends Page {
    constructor() {
        super();
        this.title = i18n.t('UsbStorage');
        // Navigation state is restored by this page itself once the listing loads
        this._isAsyncPage = true;
        this._entries = [];
        this._restoreName = null;
        this._loadToken = 0;
        this._rescanTimer = null;
        this._destroyed = false;
        this._onListClick = this._onListClick.bind(this);
        this._onStorageChange = this._onStorageChange.bind(this);
    }

    /** Virtual path of the folder shown, or '' for the drive list. */
    get _dir() {
        return this.params.dir || '';
    }

    render() {
        return `
            <div class="page usb-page">
                <div class="usb-header">
                    <h1 class="usb-title">${escapeHtml(i18n.t('UsbStorage'))}</h1>
                    <div class="usb-path" id="usb-path"></div>
                </div>
                <div class="usb-list" id="usb-list"></div>
                <div class="usb-empty hidden" id="usb-empty"></div>
            </div>
        `;
    }

    onInit() {
        this._renderPath();
        this.$('#usb-list').addEventListener('click', this._onListClick);
        // At the drive list, refresh when a stick is plugged in or pulled out
        if (!this._dir) usbStorage.watch(this._onStorageChange);
        this._load();
    }

    getNavigationState() {
        const focused = focusManager.getFocused();
        if (focused && this.el && this.el.contains(focused) && focused.dataset) {
            return { focusName: focused.dataset.name || null };
        }
        return null;
    }

    setNavigationState(state) {
        this._restoreName = state && state.focusName ? state.focusName : null;
    }

    destroy() {
        this._destroyed = true;
        clearTimeout(this._rescanTimer);
        this._loadToken++;
        usbStorage.unwatch();
        const list = this.$('#usb-list');
        if (list) list.removeEventListener('click', this._onListClick);
        super.destroy();
    }

    // ========================================================================
    // Loading
    // ========================================================================

    /**
     * @param {boolean} [silent=false] - Background re-check: no spinner, and
     *   the page is left untouched unless a drive has appeared
     */
    async _load(silent = false) {
        const token = ++this._loadToken;
        if (!silent) this.setLoading(true);
        try {
            let entries;
            if (!usbStorage.isSupported()) {
                entries = null;
            } else if (this._dir) {
                // Subtitle files are picked up by the player next to their video
                entries = (await usbStorage.listDirectory(this._dir)).filter((e) => e.kind !== 'subtitle');
            } else {
                const drives = await usbStorage.listDrives();
                entries = drives.map((d) => ({
                    name: d.name,
                    path: d.label,
                    isDirectory: true,
                    isDrive: true,
                    kind: null,
                    size: 0,
                    uri: ''
                }));
            }
            if (token !== this._loadToken) return;
            if (silent && (!entries || entries.length === 0)) return;
            this._entries = entries || [];
            this._renderList(entries === null ? i18n.t('UsbNotSupported') : null);
        } catch (err) {
            if (token !== this._loadToken || silent) return;
            log.error('Failed to list USB folder', this._dir, err);
            this._entries = [];
            this._renderList(i18n.t('UsbReadError'));
        } finally {
            if (token === this._loadToken) {
                this.setLoading(false);
                this.markReady();
                this._scheduleRescan();
            }
        }
    }

    /**
     * Some firmwares never fire the storage-change event for a drive plugged
     * in while the app is open, so re-check while the drive list is empty.
     */
    _scheduleRescan() {
        clearTimeout(this._rescanTimer);
        if (this._dir || this._entries.length > 0 || this._destroyed) return;
        this._rescanTimer = setTimeout(() => this._load(true), RESCAN_MS);
    }

    _onStorageChange() {
        log.info('USB storage changed, refreshing drive list');
        this._load();
    }

    // ========================================================================
    // Rendering
    // ========================================================================

    _renderPath() {
        const el = this.$('#usb-path');
        if (!el) return;
        if (!this._dir) {
            el.textContent = i18n.t('UsbSelectDrive');
            return;
        }
        // Hide the raw storage label ("removable_sda1") behind a friendly root
        const parts = this._dir.split('/');
        parts[0] = 'USB';
        el.textContent = parts.join(' / ');
    }

    _renderList(errorMessage) {
        const list = this.$('#usb-list');
        const empty = this.$('#usb-empty');
        if (!list || !empty) return;

        let html = '';
        for (let i = 0; i < this._entries.length; i++) {
            const e = this._entries[i];
            const icon = e.isDrive ? ICONS.drive : e.isDirectory ? ICONS.folder : ICONS[e.kind] || ICONS.video;
            html += `
                <button class="usb-item" tabindex="0" data-index="${i}" data-name="${escapeHtml(e.name)}">
                    <span class="usb-item-icon">${icon}</span>
                    <span class="usb-item-name">${escapeHtml(e.name)}</span>
                    <span class="usb-item-size">${escapeHtml(formatSize(e.size))}</span>
                </button>`;
        }
        list.innerHTML = html;

        let message =
            errorMessage || (this._entries.length === 0 ? i18n.t(this._dir ? 'UsbFolderEmpty' : 'UsbNoDrives') : '');
        // No drive found: list what the TV reported, so a firmware that names
        // its USB storage differently can be diagnosed from a photo of the screen
        if (!this._dir && this._entries.length === 0 && usbStorage.lastStorages.length) {
            message +=
                '\n\n' + usbStorage.lastStorages.map((s) => `${s.label}  ·  ${s.type}  ·  ${s.state}`).join('\n');
        }
        empty.textContent = message;
        empty.classList.toggle('hidden', !message);

        // The sidebar is hidden when no server is signed in (USB used standalone)
        const hasSidebar = !!state.get('user:authenticated');
        this.registerFocusSection(SECTION, list, {
            orientation: 'vertical',
            selector: '.usb-item',
            leaveLeft: hasSidebar ? 'sidebar' : null
        });
        focusManager.invalidateCache(SECTION);

        if (this._entries.length === 0) {
            if (hasSidebar) this.setActiveSection('sidebar');
            return;
        }

        let target = null;
        if (this._restoreName) {
            const items = list.querySelectorAll('.usb-item');
            for (let i = 0; i < items.length; i++) {
                if (items[i].getAttribute('data-name') === this._restoreName) {
                    target = items[i];
                    break;
                }
            }
            this._restoreName = null;
        }
        if (target) {
            focusManager.focusElement(target, { sectionName: SECTION, instantScroll: true });
        } else {
            this.setActiveSection(SECTION);
        }
    }

    // ========================================================================
    // Actions
    // ========================================================================

    _onListClick(e) {
        let el = e.target;
        while (el && el !== e.currentTarget && !(el.classList && el.classList.contains('usb-item'))) {
            el = el.parentNode;
        }
        if (!el || el === e.currentTarget) return;

        const entry = this._entries[parseInt(el.getAttribute('data-index'), 10)];
        if (!entry) return;

        if (entry.isDirectory) {
            router.navigate('/usb?dir=' + encodeURIComponent(entry.path));
            return;
        }
        router.navigate('/usb/play?dir=' + encodeURIComponent(this._dir) + '&file=' + encodeURIComponent(entry.name));
    }
}

export default UsbBrowserPage;
