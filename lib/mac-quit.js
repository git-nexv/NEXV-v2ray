// Repeated Dock or system quit requests must share one cleanup and deadline.
module.exports = function macQuit(cleanup, exit, timeout = 8000) {
  let started = false;
  let finished = false;
  return event => {
    event.preventDefault();
    if (started) return;
    started = true;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      exit();
    };
    const timer = setTimeout(finish, timeout);
    Promise.resolve().then(cleanup).then(finish, error => {
      console.error('Quit cleanup failed:', error);
      finish();
    });
  };
};
