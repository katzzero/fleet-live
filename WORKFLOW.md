# fleet-live safety rules

## What happened
A partial edit left `project` referenced in `render()` after its parameter had been
removed. The `ctx.session.hook("context")` hook runs on **every** request in **every**
project, so that `ReferenceError` broke all prompts.

## Rules
1. **Never edit** `~/.config/opencode/plugins/fleet-live` directly.
   All work happens here (`~/Documents/LLM-Test/fleet-live-dev`), which is not loaded.
2. Every change touching the context hook or tools must pass through:
   - `npm run check` (typecheck of `index.ts`, `rpc.ts`, `gui.tsx`);
   - `npm run build` (GUI bundle);
   - a diff review before promotion.
3. The context hook is **fail-open**: errors are swallowed and the prompt continues
   without the fleet-live block. No plugin bug may stop OpenCode.
4. Promote only with `./promote.sh`, on explicit request. It validates, backs up the
   live path and copies in one shot. **Restart OpenCode afterwards.**
5. **Do not rely on hot reload for this plugin.** Replacing files while OpenCode is
   running can make the server/UI freeze (observed; matches opencode hot-reload plugin
   issues, e.g. #42898). Safe flow: disable plugin → remove/replace live folder →
   place new version → re-enable/restart OpenCode.
6. If something fails after promotion: restore the backup/old dir and restart.
7. `tui.tsx` has pre-existing typecheck errors (custom JSX is untyped).
   That is why `npm run check` uses `tsconfig.check.json`, covering only edited files.
