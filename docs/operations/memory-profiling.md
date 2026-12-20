# Sustained WebSocket memory profiling

The indexer memory profile is part of the release-readiness checks for issue
\#1083. Run the service with Node's inspector and force a GC between churn
rounds:

```sh
NODE_OPTIONS=--expose-gc node --inspect=127.0.0.1:9229 services/indexer/dist/index.js
```

Capture a heap snapshot before the first connection and after each round of
WebSocket connect/close churn. Compare retained listener, socket, and request
objects; a completed round must release its listeners and timers. Never put
credentials, message bodies, or raw provider payloads in a profile or log.
