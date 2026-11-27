const { execFile } = require("child_process");
const { isOsSideEffectsDisabled } = require("../core/runtime-env");

const queue = [];
let isSpeaking = false;
let totalSpoken = 0;

// Zero-overhead server alert: avoid compiling System.Speech in PowerShell on every chat reply.
// Browser UI handles voice via native window.speechSynthesis (0ms CPU overhead).
// Headless alarms only emit a quick lightweight tone without heavy CLR/WPF compilation.
function processNext() {
  if (isSpeaking || queue.length === 0) return;
  if (isOsSideEffectsDisabled()) {
    queue.shift();
    totalSpoken++;
    processNext();
    return;
  }
  isSpeaking = true;
  queue.shift();

  execFile(
    "powershell.exe",
    ["-NoProfile", "-Command", "[console]::beep(880, 140)"],
    { timeout: 3000 },
    () => {
      isSpeaking = false;
      totalSpoken++;
      processNext();
    }
  );
}

function enqueueSpeech(message, headlessOnly = false) {
  if (!message) return;
  if (!headlessOnly) {
    // Chat replies are spoken natively by browser SpeechSynthesis (zero PowerShell spawn)
    totalSpoken++;
    return;
  }
  if (queue.length >= 2) {
    queue.shift();
  }
  queue.push(message);
  processNext();
}

function getSpeechStats() {
  return {
    queued: queue.length,
    isSpeaking,
    totalSpoken,
  };
}

module.exports = {
  enqueueSpeech,
  getSpeechStats,
};
