# API Error Codes Reference

Reference mapping HTTP status codes and `StellarCred` error codes to their causes and recommended client actions.

## Response Shape

Error responses return a consistent JSON payload so clients can branch on `errorCode` rather than parsing human-readable messages:

```json
{
  "error": "Challenge nonce has already been used or expired",
  "errorCode": "challenge_replayed",
  "requestId": "req_01J9..."
}