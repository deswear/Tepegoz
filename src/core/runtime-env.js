"use strict";

function isOsSideEffectsDisabled() {
  return (
    process.env.ARGUS_DISABLE_SIDE_EFFECTS === "1" ||
    process.env.ARGUS_NO_OS_SIDE_EFFECTS === "1"
  );
}

function isTestMode() {
  return process.env.ARGUS_TEST_MODE === "1";
}

module.exports = {
  isOsSideEffectsDisabled,
  isTestMode,
};
