// Keep framework logging quiet during tests unless VERBOSE_TESTS is set.
if (!process.env.VERBOSE_TESTS) {
  process.env.LOG_LEVEL = 'error';
}
