import fs from 'node:fs';

describe('multi-worker Redis memory safety configuration', () => {
    test.each(['docker/docker-compose.yml', 'docker/docker-compose.build.yml'])(
        '%s keeps coordination data noeviction with explicit headroom',
        file => {
            const source = fs.readFileSync(file, 'utf8');
            expect(source).toContain('--maxmemory", "768mb"');
            expect(source).toContain('--maxmemory-policy", "noeviction"');
            expect(source).toMatch(/mem_limit:\s*1g/);
            expect(source).toContain('--appendonly", "yes"');
            expect(source).toContain('--appendfsync", "everysec"');
            expect(source).toContain('--dir", "/data"');
            expect(source).toContain('--appenddirname", "appendonlydir"');
            expect(source).not.toContain('--appendonly", "no"');
            expect(source).toContain('- redis-data:/data');
            expect(source).toMatch(/volumes:\s*redis-data: \{\}/);
            expect(source).not.toContain('${REDIS_DATA_VOLUME:?');
            expect(source).toContain('docker-compose.redis-existing.yml');
            expect(source).toContain('RUNTIME_BIG_OBJECT_BUDGET_BYTES=2147483648');
        }
    );
    test('existing-instance overlay refuses an unspecified or empty external volume name', () => {
        const source = fs.readFileSync('docker/docker-compose.redis-existing.yml', 'utf8');
        expect(source).toMatch(/redis-data:\s*external: true\s*name: \$\{REDIS_DATA_VOLUME:\?/);
        expect(source).toContain('after backup + isolated restore checks');
    });
});
