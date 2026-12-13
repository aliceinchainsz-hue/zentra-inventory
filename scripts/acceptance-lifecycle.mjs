const errorMessage = error => error instanceof Error ? error.message : String(error);

// Called only after lock acquisition succeeds; release never removes a foreign lock.
export async function runAcceptanceLifecycle({ summary, execute, cleanupSteps, releaseLock, writeSummary, reportError = message => console.error(message) }) {
  function cleanupFailure(step, error) {
    const message = errorMessage(error);
    summary.status = 'failed';
    summary.error ??= message;
    summary.cleanupErrors ??= [];
    summary.cleanupErrors.push({ step, message });
    if (step === 'lock-release') summary.lockError = message;
    // Diagnostic output must not prevent the remaining cleanup or lock release.
    try { reportError(`Acceptance ${step} failed: ${message}`); } catch { /* Output may also be unavailable. */ }
  }
  try {
    await execute();
    summary.status = 'passed';
  } catch (error) {
    summary.status = 'failed';
    summary.error = errorMessage(error);
  } finally {
    try {
      for (const step of cleanupSteps()) {
        try { await step.run(); } catch (error) { cleanupFailure(step.name, error); }
      }
    } catch (error) {
      cleanupFailure('cleanup-plan', error);
    } finally {
      try { await releaseLock(); } catch (error) { cleanupFailure('lock-release', error); }
    }
    summary.completedAt = new Date().toISOString();
    try { await writeSummary(summary); } catch (error) { cleanupFailure('summary-write', error); }
  }
  return summary;
}
