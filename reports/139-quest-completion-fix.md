# #139 — Quest-completing pizza order hangs the kitchen

Status: fix implemented, regression tests added, live socket harness green, Docker gate
PASS on the exact code head `e46679a` (74 suites/491 tests, all 5 steps); the checkpoint
commit adds `reports/` only.
Branch: `fix/139-quest-completing-pizza-hang`
Base: `origin/main` (`f5eb1556837b06638608f571c686e84067ab6ea0`)

## Summary

Completing the `PIZZA_PERFECT` quest (8th perfect pizza) used to leave the pizza panel on
"Order served — waiting for kitchen…" for 40+ seconds with no completion toast, no result
banner, and a HUD stuck at 1,904 coins. After a refresh the quest was 8/8 and the balance
was 2,054 (1,904 + 150 reward), but the 8th pizza's own +45 had not landed. A repeat pizza
paid +45 normally and did not re-award the quest.

Root cause: the quest progress/reward write ran in a nested transaction inside the outer
pizza transaction. For the completing order that made the quest reward a separate commit
(and a lock/commit wait inside the pizza unit of work), so the pizza payment and the quest
reward were not one atomic unit and the submit response had no bounded resolution. On a
forced overflow the completing pizza's +45 rolled back with the quest transaction (PR #138
failure-path check), while a completed quest could still be credited. The socket handler
also had no ack for `minigame:pizza_submit`, so a client using a response callback waited
with no response even after the event protocol fired.

Fix:
- `apps/server/src/services/MinigameService.ts` / `PizzaService.ts`: run the quest progress
  and reward inside the caller's transaction (`QuestService.incrementProgress(..., { tx })`)
  and emit `quest:progress` / `quest:complete` only after the outer transaction commits.
- `apps/server/src/services/QuestService.ts`: add `tx` / `emitEvents` options and
  `emitCompletions`; standalone callers keep the previous nested-transaction atomicity.
- `apps/server/src/sockets/index.ts`: ack `minigame:pizza_submit` with
  `ack(null, result)` after emitting `minigame:pizza_result`, and ack errors with an
  `Error` carrying the code. The event protocol remains authoritative; the ack is additive.
- `apps/client/src/ui/QuestHUD.ts`: add the quest reward to the coin HUD and show the
  "Quest complete!" toast on `quest:complete` (the previous handler only marked the quest).
- `apps/client/src/minigame/PizzaScene.ts`: accept `PIZZA_SUBMIT_ERROR` and release the
  submit lock on server-side pizza errors.
- `apps/server/.env.test`: align the local test DB URL with the compose password
  (`havenworld_test_password`); the gate sets its own `DATABASE_URL`, so this is test-env
  only.

## Reproduction

Disposable stack (Postgres/Redis) + real socket.io client, 8 perfect margherita orders,
`durationMs: 2000`, before/after the fix. See the live harness output below.

Before (production observation, main `bc0e35d` era, before PR #138/#140): 8th submit hung
40+ seconds, no toast, HUD 1,904; after refresh quest 8/8, balance 2,054 (reward only, no
+45); repeat pizza +45, no re-award.

After (current fix, disposable stack, same harness):
- 8th result latency ~2,035 ms, `PERFECT`, `coinsEarned` 45, `questCompletion.awarded`
  true, reward 150/1.
- Balance after 8th: 580 = 385 (after 7) + 45 payment + 150 reward; gems 1.
- `quest:complete` fires exactly once for the 8th; no new completion on the 9th.
- 9th result latency ~2,029 ms, `PERFECT`, 45, `questCompletion` null (already completed),
  balance 625 = 580 + 45, gems unchanged.
- Ack check (10th, non-completing) returns the full result in ~2,028 ms.

## Regression tests

- `apps/server/src/services/__tests__/questPizzaCompletion.test.ts` — drives 7 perfect
  orders, then the 8th; asserts the 8th response carries the quest completion, the payment
  and reward commit together, the submit returns in <3s (old nested transaction waited out
  the 5s interactive timeout / "Transaction already closed"), a repeat pays 45 without
  re-awarding, and the quest stays 8/completed.
- `apps/server/src/sockets/__tests__/pizzaCompletion.socket.test.ts` — real HTTP + Socket.io
  server, real Prisma, authenticated socket; acks the 8th submit and asserts the ack result,
  one `quest:complete`, the committed balance (+45 +150), and the repeat (45, no re-award).
  Red check: on the pre-fix source this test fails after ~16s with "Timed out waiting for
  event quest:complete" and "ack timeout after 8s" — the old handler had no ack and the old
  nested transaction did not complete the 8th.

## Live-check evidence

Disposable stack, real sockets, fresh user, 8/8 completion:
`REPRO_SUMMARY` (abridged): eighth latency 2035 ms, PERFECT 45, questCompletion awarded
true, after8 balance 580 / gems 1, newCompletes8 [quest_pizza_hard 150/1]; ninth latency
2029 ms, PERFECT 45, questCompletion null, after9 balance 625 / gems 1, newCompletes9 [];
ack check latency 2028 ms with the full result; errors [].

## Gate

`TMPDIR=/tmp make ci-docker` on the exact code head `e46679a5770cc6736f7eb9b8fe0250171b870169`
passed on attempt 1 after restarting the rootless Docker daemon:

- Client Lint PASS (0 errors); Client Tests 49 files/256 tests; Client Build PASS;
  Server Lint PASS (0 errors); Server Tests 74 suites/491 tests.
- OVERALL RESULT: PASS — all 5 steps in Docker. Log: `reports/gate-139.log`;
  sentinel: `reports/gate-139.done` (head `e46679a`, attempt 1).
- Baseline totals: client 49 files/256 tests (matches); server 72 suites/489 → 74/491
  (+2 suites/+2 tests from the two new regression suites).
- The preflight printed an expected `Incompatible existing schema: rejected as expected`
  for an existing `marketplace_listings` index; the suite still ran and passed 74/491.
- Earlier gate attempts were invalidated by the rootless Docker daemon going inactive
  (socket disappeared; environmental, no code changes). The final run passed on attempt 1
  with the daemon restarted. The repo pre-push hook reruns the same gate; the manual gate
  above is the task gate on the code head `e46679a`.

## Playwright E2E gap

There is no Playwright browser test that drives the pizza minigame to the 8th completion;
the regression coverage is the socket integration test plus the socket.io-client harness
against the disposable stack. The client HUD/toast behavior is covered by unit tests and
the real `quest:complete` event in the harness, but a full browser E2E for the pizza panel
is a known gap.

## Residual risks / notes

- The ack is additive; clients that already use the `minigame:pizza_result` event are
  unaffected, and the event order is unchanged (result event, then ack).
- The quest service's standalone path (no `tx`) still uses a nested transaction and emits
  immediately; only the pizza/minigame callers use the shared outer transaction.
- The 8th order's +45 and the 150 reward are credited once; the 9th pays 45 and does not
  re-award.