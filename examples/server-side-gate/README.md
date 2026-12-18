# Server-Side Gate Example

Reference backend example showing how to protect an API route with `StellarCred` wallet-ownership and on-chain claim verification, including both passing and rejected request flows.

## Prerequisites

- Node.js 20+ (or the runtime specified in `examples/server-side-gate/package.json`)
- A package manager matching the lockfile (`npm` or `pnpm`)
- Environment configuration copied from `.env.example` (if present)

## Start the Server

From the example directory:

```bash
cd examples/server-side-gate
npm install
npm start