'use strict';

// Let macOS complete its original termination request whenever possible.
module.exports = function macQuit({ needsCleanup, cleanup, quit, exit, timeout = 8000 }) {
  let phase = 'idle';
  return event => {
    if (phase === 'ready') return;
    if (phase === 'idle' && !needsCleanup()) return;
    event.preventDefault();
    if (phase === 'cleaning') return;
    phase = 'cleaning';

    // Keep the deadline active until Electron actually terminates.
    const deadline = setTimeout(() => {
      phase = 'ready';
      exit();
    }, timeout);
    deadline.unref();

    // Leave the native before-quit callback before requesting termination again.
    setImmediate(async () => {
      try {
        await cleanup();
      } catch {
        console.error('Network cleanup failed during quit');
      }
      if (phase === 'ready') return;
      phase = 'ready';
      quit();
    });
  };
};
