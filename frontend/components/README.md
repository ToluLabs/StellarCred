# Frontend Components Guide

Conventions for organizing, naming, and testing UI components in `frontend/components/`.

## Directory Placement

| Directory | Scope | Examples / Guidance |
| --- | --- | --- |
| `primitives/` | Low-level, domain-agnostic UI building blocks | Buttons, inputs, badges, cards, modals; no Soroban/RPC or credential business logic |
| `holder/` | Holder-facing credential workflows | Claim viewing, wallet signing prompts, proof generation UI |
| `verify/` | Verifier-facing flows | Challenge request UI, status badges, failure-state displays (`not_verified`, `expired`, `revoked`) |
| `app/components/` | App-shell and route-level layout pieces | Navigation bars, page headers, route-specific composites |

Check `frontend/components/` before adding a new folder so this guide stays aligned with the current tree.

## Authoring Conventions

- **Boundaries:** Keep `primitives/` pure and prop-driven; push wallet/RPC orchestration into hooks or services rather than leaf components.
- **Types:** Export explicit prop interfaces and avoid `any`; match existing formatting and lint rules in `frontend/`.
- **Accessibility:** Include keyboard support, focus management, and clear labels on interactive controls and status indicators.
- **Untrusted hints:** Never treat URL query parameters or client state as proof of verification inside UI components.

## Testing Expectations

- **Unit / component tests:** Add tests alongside changes for state transitions, empty/error states, and edge cases.
- **Verification before PR:** Run the frontend test, lint, format, and build checks from `frontend/` (or the repo root CI targets) so zero warnings or failures remain:

```bash
cd frontend
npm test
npm run lint
npm run build