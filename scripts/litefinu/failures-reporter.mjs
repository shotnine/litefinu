/* node --test reporter: one line per result, "ok|FAIL <file> :: <test name>". */
import path from 'node:path';

export default async function* (source) {
    for await (const { type, data } of source) {
        if (type !== 'test:pass' && type !== 'test:fail') continue;
        if (data.skip !== undefined || data.todo !== undefined) continue;
        const file = data.file ? path.relative(process.cwd(), data.file) : '';
        const name = path.isAbsolute(data.name) ? path.relative(process.cwd(), data.name) : data.name;
        yield `${type === 'test:pass' ? 'ok' : 'FAIL'} ${file} :: ${name.replace(/\s+/g, ' ')}\n`;
    }
}
