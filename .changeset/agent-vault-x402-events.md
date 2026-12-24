---
"@routedock/routedock": patch
---

The local x402 facilitator now accepts agent-vault payers (#831). When the payer is a contract (`C...`), the contract events it emits itself, such as the vault's `payment_authorized`, are no longer counted against the payment. Every other event rule stays the same, and `G...` payers are checked exactly as before. Contract payers get a 1,000,000 stroop fee limit; `G...` payers keep the 50,000 default. The README lists which facilitators accept vault payments. The hosted OpenZeppelin facilitator still refuses them.
