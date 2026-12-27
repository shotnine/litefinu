/* Give upstream's config.xml the LiteFinU identity, so both apps can be installed. */
import { readFileSync, writeFileSync } from 'node:fs';

let xml = readFileSync('config.xml', 'utf8');
const swaps = [
    ['id="http://jellyfin.org/jellyfin"', 'id="http://jellyfin.org/litefinu"'],
    ['id="LitefinApp.Litefin" package="LitefinApp"', 'id="LiteFinUsb.LiteFinU" package="LiteFinUsb"'],
    ['<name>Litefin</name>', '<name>LiteFinU</name>'],
    ['id="LitefinApp.ytresolver"', 'id="LiteFinUsb.ytresolver"']
];
for (const [from, to] of swaps) {
    if (xml.split(from).length !== 2) throw new Error(`config.xml changed upstream: expected exactly one ${from}`);
    xml = xml.replace(from, to);
}
if (/LitefinApp/.test(xml)) throw new Error('config.xml still mentions LitefinApp');
if (!/privilege\/filesystem\.read"/.test(xml)) throw new Error('config.xml lost the filesystem.read privilege USB needs');
writeFileSync('config.xml', xml);
