const { parentPort, workerData: {schema, text} } = require('node:worker_threads');
let result = 'worker_error';
try {
    const dialect = schema.$schema || '';
    const Ajv = dialect.includes('draft-07') ? require('ajv')
        : dialect.includes('2019-09') ? require('ajv/dist/2019') : require('ajv/dist/2020');
    // Synchronous compile only. No remote resolver, async extensions or data mutation.
    const ajv = new Ajv({strict:false, ownProperties:true, logger:false, inlineRefs:false, validateFormats:true});
    require('ajv-formats')(ajv);
    result = 'invalid_schema';
    const validate = ajv.compile(schema);
    if (!validate.$async) {
        result = 'evaluation_error';
        result = text === undefined || validate(JSON.parse(text)) === true ? 'passed' : 'mismatch';
    }
} catch { /* No input data or validator exceptions leave the worker. */ }
parentPort.postMessage(result);
