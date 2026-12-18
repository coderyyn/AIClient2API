import plugin from '../src/plugins/request-audit/index.js';
import { setOfficialKeyRequestStore } from '../src/services/codex-official-key-scan.js';

jest.mock('../src/services/codex-official-key-scan.js', () => ({
    setOfficialKeyRequestStore: jest.fn()
}));

test('audit shutdown unregisters the source and waits for pending readers before closing SQLite', async () => {
    const order = [];
    let stopped;
    const drain = new Promise(resolve => { stopped = resolve; });
    setOfficialKeyRequestStore.mockImplementation(source => {
        if (source) return;
        order.push('unregistered');
        return drain.then(() => order.push('reader exited'));
    });
    await plugin.init({
        REQUEST_AUDIT_ENABLED: true, REQUEST_AUDIT_ANALYZER_ENABLED: false,
        _requestAuditStore: { cleanup: async () => {} },
        _gptRequestStore: { close: () => order.push('db closed') },
        _gptDiagnosticsRunner: {}, _requestAuditAnalysisStore: {}
    });
    const closing = plugin.destroy();
    try {
        await new Promise(resolve => setImmediate(resolve));
        expect(order).toEqual(['unregistered']);
    } finally {
        stopped();
        await closing;
    }
    expect(order).toEqual(['unregistered', 'reader exited', 'db closed']);
});
