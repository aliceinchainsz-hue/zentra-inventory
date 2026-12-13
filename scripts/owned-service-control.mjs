// Private inherited IPC only. This never opens a TCP/HTTP shutdown endpoint.
export function installOwnedServiceControl(runtime, descriptor) {
  let closeService, closePromise, stopping = false, requested = false, parentDisconnected = false;
  const envelope = type => ({ protocol: descriptor.protocol, type, runId: descriptor.runId, name: descriptor.name, nonce: descriptor.nonce, pid: runtime.pid });
  function report(type) {
    if (!runtime.connected) return Promise.resolve(false);
    return new Promise(resolve => {
      try { runtime.send(envelope(type), error => resolve(!error)); }
      catch { resolve(false); }
    });
  }
  const closeOnce = () => closePromise ??= Promise.resolve().then(() => closeService());
  async function stop(disconnected = false) {
    if (!closeService) return;
    if (stopping) {
      // Parent loss while its ACK is pending must still close the SAME owned
      // resource callback once; no second shutdown or signal is introduced.
      if (disconnected) void closeOnce().catch(() => { runtime.exitCode = 1; });
      return;
    }
    stopping = true;
    try {
      const acknowledged = disconnected ? false : await report('stopping');
      if (!acknowledged && runtime.connected) throw new Error('Owned stop acknowledgement could not be sent.');
      await closeOnce();
      await report('stopped');
      if (runtime.connected) runtime.disconnect();
    } catch {
      // Leave the owned service present and its channel intact for inspection.
      await report('error'); runtime.exitCode = 1;
    }
  }
  runtime.on('message', message => {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.protocol !== descriptor.protocol || message.type !== 'stop'
      || message.runId !== descriptor.runId || message.name !== descriptor.name || message.nonce !== descriptor.nonce || message.pid !== runtime.pid
      || Object.keys(message).sort().join(',') !== 'name,nonce,pid,protocol,runId,type') return;
    requested = true; void stop();
  });
  runtime.on('disconnect', () => { parentDisconnected = true; requested = true; void stop(true); });
  return {
    register(close) {
      if (closeService || typeof close !== 'function') throw new Error('Owned shutdown callback must be registered exactly once.');
      closeService = close; void report('ready');
      if (requested) void stop(parentDisconnected);
    },
  };
}
