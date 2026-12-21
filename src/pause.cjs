const fs = require('node:fs');
const path = require('node:path');

function paused(root) {
  return fs.existsSync(path.join(root, 'inbox-paused'));
}

// Each agent is a separate process. Keep its lock while paused. Check the
// flag at every delivery boundary and fetch the backlog once on resume.
function pauseGate(root, resume) {
  let waiting = paused(root);
  function blocked() {
    if (!paused(root)) return false;
    waiting = true;
    return true;
  }
  const timer = setInterval(() => {
    if (!blocked() && waiting) {
      waiting = false;
      resume();
    }
  }, 500);
  timer.unref();
  return {blocked, close: () => clearInterval(timer)};
}
module.exports = {paused, pauseGate};
