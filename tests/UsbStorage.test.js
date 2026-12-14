import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

// ============================================================================
// Mock Tizen filesystem with one USB stick and one internal storage
// ============================================================================
function file(name, isDirectory, size = 0) {
    return {
        name,
        isDirectory,
        isFile: !isDirectory,
        fileSize: size,
        toURI: () => 'file:///opt/media/USBDriveA1/Movies/' + encodeURI(name)
    };
}

const tree = {
    removable_sda1: { isDirectory: true, files: [file('Movies', true)] },
    'removable_sda1/Movies': {
        isDirectory: true,
        files: [
            file('Episode 10.mkv', false, 2 * 1024 * 1024 * 1024),
            file('Episode 2.mkv', false, 1000),
            file('Episode 2.srt', false, 10),
            file('notes.txt', false, 10),
            file('.hidden.mp4', false, 10),
            file('System Volume Information', true),
            file('Extras', true),
            file('song.flac', false, 10)
        ]
    }
};

globalThis.tizen = {
    filesystem: {
        listStorages(ok) {
            ok([
                { label: 'internal0', type: 'INTERNAL', state: 'MOUNTED' },
                { label: 'removable_sda1', type: 'EXTERNAL', state: 'MOUNTED' },
                { label: 'removable_sdb1', type: 'EXTERNAL', state: 'REMOVED' }
            ]);
        },
        resolve(path, ok, err) {
            const node = tree[path];
            if (!node) {
                err({ message: 'NotFoundError' });
                return;
            }
            ok({ isDirectory: node.isDirectory, listFiles: (cb) => cb(node.files) });
        }
    }
};

const { usbStorage, compareNatural, getMediaKind, uriToPath, stripExtension, isRemovableStorage } =
    await import('../src/tizen/UsbStorage.js');

test('lists only mounted external drives with friendly names', async () => {
    const drives = await usbStorage.listDrives();
    assert.deepEqual(drives, [{ label: 'removable_sda1', name: 'USB 1 (sda1)' }]);
});

test('lists folders first, then playable files in natural order', async () => {
    const entries = await usbStorage.listDirectory('removable_sda1/Movies');
    assert.deepEqual(
        entries.map((e) => e.name),
        ['Extras', 'Episode 2.mkv', 'Episode 2.srt', 'Episode 10.mkv', 'song.flac']
    );
    const ep2 = entries.find((e) => e.name === 'Episode 2.mkv');
    assert.equal(ep2.path, 'removable_sda1/Movies/Episode 2.mkv');
    assert.equal(ep2.kind, 'video');
    assert.equal(entries.find((e) => e.name === 'Episode 2.srt').kind, 'subtitle');
    assert.equal(entries.find((e) => e.name === 'song.flac').kind, 'audio');
});

test('rejects for a missing folder', async () => {
    await assert.rejects(usbStorage.listDirectory('removable_sda1/Nope'));
});

test('helpers', () => {
    assert.equal(getMediaKind('A.MKV'), 'video');
    assert.equal(getMediaKind('readme'), null);
    assert.equal(stripExtension('Movie.en.srt'), 'Movie.en');
    assert.equal(uriToPath('file:///opt/media/USBDriveA1/My%20Movie.mkv'), '/opt/media/USBDriveA1/My Movie.mkv');
    assert.ok(compareNatural('Ep 9', 'Ep 10') < 0);
    assert.ok(compareNatural('b', 'A') > 0);
});

test('recognises removable storage across firmware variants', () => {
    assert.ok(isRemovableStorage({ label: 'removable_sda1', type: 'EXTERNAL', state: 'MOUNTED' }));
    assert.ok(isRemovableStorage({ label: 'removable/usb1', type: 'EXTERNAL', state: 'UNMOUNTED' }));
    assert.ok(isRemovableStorage({ label: 'removable_sdb1', type: 'INTERNAL', state: 'MOUNTED' }));
    assert.ok(!isRemovableStorage({ label: 'removable_sdc1', type: 'EXTERNAL', state: 'REMOVED' }));
    assert.ok(!isRemovableStorage({ label: 'internal0', type: 'INTERNAL', state: 'MOUNTED' }));
    assert.ok(!isRemovableStorage({ label: 'wgt-package', type: 'INTERNAL', state: 'MOUNTED' }));
});
