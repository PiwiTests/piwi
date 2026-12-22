// Loaded through NODE_OPTIONS by `cli.spec.ts`: a warm runner takes four seconds more to load.
if (process.argv[1]?.endsWith('warm-runner.js')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
