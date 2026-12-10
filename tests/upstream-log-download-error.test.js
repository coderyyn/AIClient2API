import { EventEmitter } from 'node:events';
import { createReadStream } from 'fs';
import { handleDownloadTodayLog } from '../src/ui-modules/system-api.js';
jest.mock('fs', () => ({ ...jest.requireActual('fs'), existsSync: jest.fn(() => true), createReadStream: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    currentLogFile: 'fake.log', error: jest.fn()
} }));
test('a log read failure destroys the download without an unhandled error or second headers', async () => {
    const stream = new EventEmitter();
    stream.pipe = jest.fn();
    createReadStream.mockReturnValue(stream);
    const res = { writeHead: jest.fn(), destroy: jest.fn() };
    await handleDownloadTodayLog({}, res);
    const error = new Error('fake read failure');
    expect(() => stream.emit('error', error)).not.toThrow();
    expect(res.destroy).toHaveBeenCalledWith(error);
    expect(res.writeHead).toHaveBeenCalledTimes(1);
});
