# Working on Teto

## After every change

1. Run `npm run build`, `npm run typecheck` and the tests (`node --test` with every `test/*.test.ts`). Look at `⚠ SLOW` warnings: many at once mean the PC is busy, the same one every time means the code got slower.
2. Commit.
3. Run `python scripts/scan-unpushed.py`. It checks every unpushed commit, including its message, for secrets and details of the machine Teto runs on.
4. If it finds nothing, push to `main` without asking.
5. If it finds something, don't push. Remove it from the commits themselves, not only in a later commit, and scan again. Ask first if the commits aren't yours or you think it's a false alarm.
