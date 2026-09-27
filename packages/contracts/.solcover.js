module.exports = {
  skipFiles: ["test/"],
  // viaIR builds need the IR optimizer during instrumentation to avoid stack-too-deep.
  configureYulOptimizer: true,
  mocha: { grep: "@skip-coverage", invert: true },
};
