// The single "current image" loading chain for Pixelate.
//
// Every call to load() starts a new generation and supersedes every request
// started before it. Decoding is asynchronous (createImageBitmap), so the first
// request can settle after a later one. The chain commits only the result whose
// generation is still the newest: a late result from a superseded request is
// released (ImageBitmap.close()) and never touches page state. A failure of the
// newest request routes through `reset`, so the canvas, status, button, original
// size and file name all return to the no-picture state together.
//
// This module knows nothing about the DOM. Each request carries its own `decode`
// (a () => Promise<resource>, e.g. createImageBitmap for a File or the example
// image), and the chain is constructed with the commit/reset/release sinks,
// which keeps the ordering/cancellation logic unit testable.

// Releases a decoded resource. ImageBitmap has close(); plain image sources do
// not, and a double close is tolerated by the browser.
function defaultRelease(resource) {
  if (resource && typeof resource.close === 'function') {
    try {
      resource.close();
    } catch {
      // Cleanup must never mask the real load outcome.
    }
  }
}

export function createImageLoadChain({ commit, reset, release = defaultRelease } = {}) {
  // Monotonic generation token. The newest generation owns the current image.
  let latestGeneration = 0;

  // Runs one load request. `request.decode` performs the async decode and the
  // rest of `request` is passed straight to the sinks so the caller can attach
  // a name, kind and any message policy.
  async function load(request) {
    const generation = ++latestGeneration;
    let resource;
    try {
      resource = await request.decode(request, generation);
    } catch (error) {
      // A stale request rejecting (or failing to decode) must not wipe the
      // image belonging to the newer request that superseded it.
      if (generation !== latestGeneration) {
        return { outcome: 'superseded', generation };
      }
      reset?.(request, error);
      return { outcome: 'failed', generation, error };
    }

    if (generation !== latestGeneration) {
      // Late result from an older request: discard it and free the bitmap so it
      // can never overwrite the newer picture or leak GPU memory.
      release(resource);
      return { outcome: 'superseded', generation };
    }

    try {
      commit?.(resource, request);
      return { outcome: 'committed', generation };
    } catch (error) {
      // The image decoded but applying it (drawing / reading pixels) threw.
      // Fall back to the empty state instead of leaving a half-applied picture.
      reset?.(request, error);
      return { outcome: 'failed', generation, error };
    } finally {
      // The committed bitmap was drawn synchronously, so it can be released now.
      release(resource);
    }
  }

  // Cancels every in-flight request (their late results are discarded) and moves
  // the page to the empty state via `reset`. Used for files that are not images
  // and any other explicit return-to-empty action.
  function clear(request = null, error = null) {
    latestGeneration += 1;
    reset?.(request, error);
    return { outcome: 'cleared', generation: latestGeneration };
  }

  return {
    load,
    clear,
    get latestGeneration() {
      return latestGeneration;
    },
  };
}
