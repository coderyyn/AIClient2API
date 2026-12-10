import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('local hardening still permits atomic plugin writes through a path, not a file descriptor', () => {
    const root = process.cwd();
    const fixtureDir = path.join(root, '.tmp-upstream', 'security-write-fixture', 'src', 'plugins', 'probe');
    fs.mkdirSync(fixtureDir, { recursive: true });
    const fixture = path.join(fixtureDir, 'index.mjs');
    const target = path.join(root, 'configs', '.upstream-write-regression.json');
    fs.writeFileSync(fixture, `
        import { atomicWriteFileSync, atomicWriteFile } from ${JSON.stringify(pathToFileURL(path.join(root, 'src/utils/file-lock.js')).href)};
        export async function run(target) {
            atomicWriteFileSync(target, '{"step":1}');
            await atomicWriteFile(target, '{"step":2}');
        }
    `);
    const script = `
        await import(${JSON.stringify(pathToFileURL(path.join(root, 'src/core/security-hardening.js')).href)});
        const fixture = await import(${JSON.stringify(pathToFileURL(fixture).href)});
        await fixture.run(${JSON.stringify(target)});
        console.log('write-ok');
    `;
    try {
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' });
        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
        expect(result.stdout).toContain('write-ok');
        expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ step: 2 });
    } finally {
        // Exact fixture files only; never recursively traverse a dependency link.
        if (fs.existsSync(target)) fs.unlinkSync(target);
        fs.unlinkSync(fixture);
    }
});
