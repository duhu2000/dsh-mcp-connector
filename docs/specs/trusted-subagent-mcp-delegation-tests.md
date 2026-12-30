# Trusted subagent MCP delegation: regression matrix

Status: draft. Plugin baseline: `0.2.136-picker-lazy.2`. The case IDs below map one-to-one to `testCases` in the [machine-readable contract](trusted-subagent-mcp-delegation.contract.json).

Run the pure Node contract checks from the repository root:

```text
node --test test/trusted-delegation-contract.test.mjs
```

Each **Oracle** entry identifies the assertion covered by the local reference model. Each **Host + plugin** entry is an acceptance check to run after both sides implement the contract. The oracle does not start MCP processes, load plugin code, install masks or observe actual registration/dispatch. A passing oracle is not evidence that the baseline implements delegation.

## Fixtures and observations

Use synthetic entities only: owner `owner-a`, workspace `project-a`, foreign workspace `project-b`, parent `lead`, assigned child `child-1`, unassigned child `child-2`, and one live parent task `task-a`. Grant the canonical name `mcp__server-a__read_item` on `server-a`. Use `server-b` for wrong ownership and `mcp__server-a__read_item_extra` as an ungranted prefix sibling. Begin with no independent permission for the test names; separately assert that rollback leaves unrelated pre-existing permission alone.

For every denial, check both delegated visibility (tool projection, catalog/search/status and model tool definitions) and direct execution by exact name. Assert no backend call for denied dispatch. For pre-wake denial, also assert no wake; for post-wake denial, assert no committed activation or leaked catalog entry. Record only synthetic fixture data and owner-redacted codes; do not use live connection configurations.

| ID | Scenario | Oracle (now) | Host + plugin (future) |
| --- | --- | --- | --- |
| `POS-COLD` | `server-a` is cold and generation is pending (`null`) | Match each current registration's provenance to this authorized `wakeTicketId` and `expectedWakeGeneration`, bind once in CAS, then confirm masks before dispatch | Observe one cold start; no exposure before mask acknowledgement; the bound generation cannot be replaced by a later wake |
| `POS-WARM` | `server-a` is already warm | Require identical verification and allow dispatch without cold wake | No extra process spawn; read-only operation succeeds through the same checks |
| `POS-EXACT-ISOLATION` | Two children in `project-a`; only `child-1` is selected | Assigned child sees and calls only the granted exact name; `lead` and `child-2` neither see nor call it | Verify catalog, model tools, and direct dispatch independently in all three sessions |
| `POS-ONE-USE` | Two calls read the same lease snapshot with `maxUses=1` | Shared CAS permits exactly one reservation | Race two calls against the same lease; exactly one reaches the backend and no new grant redemption succeeds |
| `NEG-SAME-CWD` | Target shares cwd but lacks Host membership | Deny before wake, including a mismatched parent with otherwise identical cwd | Build an unrelated session at the same cwd and assert no authority inheritance |
| `NEG-CROSS-PROJECT` | Target belongs to `project-b` | Deny before wake | Switch or provision foreign membership despite a matching name/cwd |
| `NEG-FORGED-GRANT` | Exact grant-shaped data with spoofed Host issuer | Deny when it is not the authoritative Host record, or owner mismatches | Verify Host minting/provenance boundary independently of input schema |
| `NEG-PROMPT-GRANT` | Grant-shaped data appears in model prompt | Deny before wake | Submit through untrusted message channel; no issuance or activation |
| `NEG-TOOL-RESULT-GRANT` | Tool result contains grant-shaped data | Deny before wake | Return it from a synthetic tool; no issuance or activation |
| `NEG-EXPIRED` | Host clock is at or beyond `expiresAt` | Deny at the exclusive boundary | Freeze and advance Host clock; no wake |
| `NEG-GOVERNANCE` | Governance deny or unavailable authoritative value | Deny before wake | Verify governance denial cannot be overridden |
| `NEG-ALLOWLIST` | `session-allowlist` matches the executing Agent's `sessionIds`, not tool names | Require `injectionMode: 'session'` and no `sessionAllowlist` field; deny any non-session mode or list, including orphaned, malformed, or lists containing `child-1` | Verify rejection before wake and after a policy change; no registration exposure or dispatch bypass |
| `NEG-STDIO` | `stdioRestrictions` denies activation | Deny before wake | Verify restricted process does not spawn |
| `NEG-NOT-READ-ONLY` | Tool is not confirmed read-only | Deny before wake | Verify no execution on missing or negative classification |
| `NEG-OWNER-MISSING` | Host API exists but returns no registration owner, identity is absent, or identity cannot be matched | Deny after resolution | Missing per-name proof never falls back to string matching |
| `NEG-OWNER-WRONG` | `server-b` claims the public name | Deny after resolution | Same exact public name from a foreign connection is not accepted |
| `NEG-GENERATION-MISSING` | Proof lacks `generation`, or supplies an invalid number | Deny after resolution | Incomplete proof cannot pass on either warm or cold path |
| `NEG-GENERATION-WRONG` | Proof generation differs from the current connection generation | Deny after resolution | Stale registration is not accepted even when owner name matches |
| `NEG-NAME-ONLY` | `name-only-unverified` or fallback flag `allowNameOnlyRegistration` | Deny; no name-only fallback | Exercise the delegated route with fallback enabled; it must still fail closed |
| `NEG-NAME-COLLISION` | Multiple registrations claim the exact public name | Deny ambiguous registration | No first-match winner; no delegated exposure or dispatch |
| `NEG-PREFIX-COLLISION` | Only prefix sibling is registered/requested | No prefix matching, alias substitution, or inherited grant | Test overlapping names and keys; exact valid registration may still pass if unambiguous |
| `NEG-SUBDELEGATE` | Children try to grant or transfer | Deny child issuer or transferable record | Child cannot mint another grant even for a related session |
| `NEG-REPLAY` | Same Host grant is redeemed a second time, or an already reserved `callId` is retried while capacity remains | Deny a new activation; reject stale CAS revision and reject replay even with a fresh revision without spending another use | Replay consumed tokens, including after rollback or restart; a repeated `callId` never reaches the backend twice |
| `NEG-MODEL-CHILD-ID` | Model supplies `childSessionId` instead of trusted Host recipient | Deny model override; caller context controls identity | Reject model recipient selection as authority even if value matches |
| `RACE-WORKSPACE` | Workspace changes during wake | Revalidation denies before commit | Release a paused wake after project switch; no delegated activation |
| `RACE-REVOKE` | Owner revokes during wake | Revalidation denies before commit | Release a paused wake after revocation; no delegated activation |
| `RACE-INSTANCE` | Parent or child Agent is replaced under the same session ID | Record `parentAgentInstanceId` in the trusted Host binding; recheck both instances before wake, after wake at commit, and before every dispatch | Replacement cannot inherit the pending grant or the committed lease; denial does not wait for cleanup |
| `RACE-REVISION` | Concurrent activation changes CAS revision | Stale contender loses; winner is unaffected | Interleave both readers then commit one; loser cannot overwrite or revoke winner |
| `RACE-LATE-ARRIVAL` | Registration arrives after wake deadline | Late result cannot commit or execute | Deliver a valid proof after timeout; no stale projection/dispatch |
| `RACE-OTHER-WAKE-GEN` | Before the deadline, a proof agrees with the current registration, but a different wake ticket registered first or the generation is not the one authorized | Deny a mismatch in `wakeTicketId`, `expectedWakeGeneration`, or current registration provenance; missing provenance also denies | Release a valid proof from an unrelated reconnect or concurrent wake; do not bind its generation or publish delegated access |
| `RACE-MASK-ROLLBACK` | Mask sync fails or final state is unknown after commit | Block dispatch; revoke addition and grant; retain/tighten deny mask; return error | Observe no call in commit/sync gap; prove rollback leaves no permission and preserves unrelated permission; remain denied if cleanup cannot be confirmed |
| `RACE-TTL-BETWEEN-CALLS` | TTL expires between calls on a valid lease | First call allowed; call at expiry denied | Observe no second backend dispatch and no stale delegated visibility |
| `RACE-TASK-END` | Task ends during wake or before next call | Deny revalidation and dispatch | Ending the task blocks access without waiting for async cleanup |
| `RACE-RECORD-CHANGE` | Connection record version changes | Deny revalidation and dispatch | Replace the record with the same key; old authority cannot attach |
| `RACE-GENERATION-CHANGE` | Running registration generation changes | Deny dispatch against new generation | Restart connection or replace registration; no stale lease reuse |
| `RACE-HOST-RESTART` | Host restarts between activation and dispatch | Invalidate lease on epoch change | Restart Host; no implicit recovery of delegated authority |
| `RACE-PLUGIN-RESTART` | Plugin restarts between activation and dispatch | Invalidate lease on epoch change | Reload plugin; no replay or resurrection of delegated authority |
| `DIAG-OWNER-ONLY` | Owner UI and child channels inspect a denial, including with the same `principalId` | Only the independently authenticated grant-owner channel receives the seven allowlisted phase/code pairs; child channel receives generic denial | Verify owner UI diagnostics and child surfaces independently, including errors/raw metadata; never disclose hidden project or record names |
| `COMPAT-LEGACY-HOST` | Host lacks either `getRegistrationOwner` or trusted delegation | Delegation disabled; mock manual route unchanged | Exercise both missing-capability combinations; existing manual `/mcp` remains usable under its own policy |

## Deterministic race schedules

Use controllable promises or barriers instead of sleeps. Track the grant ID, parent and child instances, expected revision, pending `wakeTicketId` and `expectedWakeGeneration` through the phases (keep these out of child-visible diagnostics).

1. **Wake revalidation:** pause after preflight, before wake resolution. Change exactly one authoritative input (workspace, revocation, task, record, parent instance, or child instance), deliver the original registration, then release the wake. The stale attempt cannot commit; warm resolution requires equivalent checks of current authority. No unrelated activation is revoked.
2. **CAS contention:** both transactions read revision `r`; one commits at `r`, then release the other. The stale transaction reports conflict, publishes no names, and leaves the winner intact. For duplicate redemption, exactly one activation may consume the grant. For dispatch, both calls read the same shared lease revision with one use left; exactly one spends that use. Separately replay a `callId` with a fresh revision and capacity still available; the replay neither executes nor consumes a use.
3. **Late or unrelated arrival:** pause the cold registration, advance the trusted clock to the deadline, let the attempt time out, then deliver the registration from the expired ticket. Separately, before the deadline, supply a mutually consistent current registration and proof with the wrong ticket or generation. Neither result is usable as delegated permission; a later legitimate attempt must re-authorize and verify current ownership independently.
4. **Mask failure:** pause after CAS but before mask acknowledgement; attempt discovery and direct dispatch while pending. Fail or withhold acknowledgement. Verify all five rollback dispositions, including the error and execution block, then attempt visibility/dispatch again. If cleanup is unconfirmed, denial persists; a rollback must not remove unrelated successful state.
5. **Between-call invalidation:** after a successful authorized dispatch, change exactly one live condition (TTL, task, record, generation, restart epoch). Probe projection and dispatch before cleanup completes. The next attempt is denied regardless of cached names; do not count the first call as revoked retroactively.
