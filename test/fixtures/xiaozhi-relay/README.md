# Xiaozhi relay fixture

The gzip files preserve the exact input blobs used by Sunny's first relay
patch. `app.js` is Parrot 1.0.0 at `9bed4821491a6c526a2445c27e7889d4eb848ec4`
with Sunny's prior Hermes Live v6 integration. `providers/hermes-live.js` is
the provider from that integration. The Parrot license is included.

Decompress each file with `gzip -dc` to inspect it. The tests verify each
Git blob ID before applying the four patches and run the resulting connection
handler and adapter with simulated WebSocket and Opus buffers.
