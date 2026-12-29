'use strict';

// Let macOS complete its original termination request whenever possible.
module.exports = function macQuit({ needsCleanup, cleanup, quit, exit, timeout = 8000 }) {
  let phase = 'idle';
  return event => {
    if (phase === 'ready') return;
    if (phase === 'cleaning') return event.preventDefault();

    // Keep the deadline active until Electron actually terminates.
    const deadline = setTimeout(() => {
      phase = 'ready';
      exit();
    }, timeout);
    deadline.unref();
    if (!needsCleanup()) {
      phase = 'ready';
      return;
    }
    event.preventDefault();
    phase = 'cleaning';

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
