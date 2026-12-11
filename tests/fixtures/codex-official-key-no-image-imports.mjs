import { registerHooks } from 'node:module';

// The readonly statistics worker must not boot provider routing or image code.
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'sharp' || /(?:gpt-mixed-routing|native-image)\.js$/.test(specifier)) {
            throw Object.assign(new Error(`Unexpected official Key worker dependency: ${specifier}`), {
                code: 'OFFICIAL_KEY_WORKER_UNRELATED_DEPENDENCY'
            });
        }
        return nextResolve(specifier, context);
    }
});
