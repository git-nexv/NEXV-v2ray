'use strict';

// Dock, Cmd+Q and the menu bar must share a single shutdown. Never re-enter
// app.quit() from before-quit. app.exit() skips will-quit, so finish updates here.
module.exports = function macQuit({ cleanup, applyUpdate, exit, timeout = 8000 }) {
  let started = false;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    exit();
  };
  return event => {
    event.preventDefault();
    if (started) return;
    started = true;
    const deadline = setTimeout(finish, timeout);
    setImmediate(async () => {
      try {
        await cleanup();
      } catch {
        console.error('Network cleanup failed during quit');
      }
      if (finished) return;
      try {
        await applyUpdate();
      } catch {
        console.error('Update launch failed during quit');
      } finally {
        clearTimeout(deadline);
        finish();
      }
    });
  };
};
