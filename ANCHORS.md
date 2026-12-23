# GramSatya — Public Merkle Root Anchor Log

This file records externally published SHA-256 Merkle roots of the GramSatya append-only village ledger so no server administrator can silently rewrite or delete historical complaints.

| Snapshot | Date (UTC) | Total Blocks | Merkle Root (SHA-256) | Head Block Hash (SHA-256) |
| :--- | :--- | :---: | :--- | :--- |
| Daily Anchor #1 | 2026-12-23 | 22 | `04f7eb38686d84b516fd49d30f42e4083dbb2921e400ebaef2b932916fe15a7d` | `d3f8ef1043ac5c33498dbda5db89198225614e10d5b82191ade153bd23dcb942` |

To verify against a running GramSatya instance, open **Audit & Verify** or call `GET /api/merkle` and confirm past blocks match the root recorded above.
