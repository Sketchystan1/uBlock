# Agent instructions

## Repository rules

- This is the MV3 fork at `Sketchystan1/uBlock`; `upstream` is `gorhill/uBlock`.
  Inspect remotes and the working tree before changing anything. Preserve unrelated work.
- Pin GitHub commands to the fork with `--repo Sketchystan1/uBlock` or an explicit
  `repos/Sketchystan1/uBlock/...` API path. With an `upstream` remote, `gh` can
  otherwise select the upstream repository. Recheck the target after a transfer.
- Keep upstream-owned files unchanged by the fork. Implement compatibility fixes
  in `platform/chromium-mv3/`, fork-owned tools, or build-output transforms in
  `tools/patch-mv3-modules.mjs`. Never commit generated `dist/build/` contents.
- Preserve the overlay invariant checked by
  `node tools/make-mv3-release-tree.mjs --check-only`. This checks committed refs;
  rerun it after committing the fix, before pushing.

## Recovering a failed upstream sync

1. **Inspect and preserve the evidence.** Read the specified run's metadata,
   failed steps, head SHA, and logs. Save the metadata and logs under ignored
   `tmp/` before deleting a run. Useful commands:

   ```sh
   gh run view <RUN_ID> --repo Sketchystan1/uBlock --json status,conclusion,headSha,jobs
   gh run view <RUN_ID> --repo Sketchystan1/uBlock --log-failed
   ```

   Distinguish the original build failure from a later failure in its issue
   reporter. A GitHub 504 while reporting does not explain a startup assertion.
   Inspect existing issues and their bodies; do not assume an issue was created.

2. **Synchronize safely.** Fetch origin and upstream, incorporate origin/master
   without discarding local work, then merge upstream/master without rewriting
   history. If local master is only behind origin, use a fast-forward update:

   ```sh
   git fetch origin master
   git fetch --no-tags upstream master
   git merge --ff-only origin/master
   git merge --no-edit upstream/master
   ```

   Stop and inspect genuine conflicts or unexpected divergence. Do not force-push.
   When release tooling needs upstream tags, fetch them into its separate namespace:

   ```sh
   git fetch --no-tags upstream '+refs/tags/*:refs/upstream-tags/*'
   ```

3. **Reproduce and fix the cause.** Compare the changed upstream APIs with all
   affected shim, patcher, verifier, and test call sites. A clean merge does not
   imply the port still works. Reproduce the failing check against the merged
   tree, make the smallest fork-owned fix, and add a focused regression check.
   Do not remove assertions or catch failures merely to make CI green.

4. **Validate before publishing.** Match CI's Node version (currently 22; confirm
   in `.github/workflows/build.yml`). Install dependencies if needed. Run the
   gated **Fork lint** command exactly as defined in that workflow, then:

   ```sh
   node --test tools/test-mv3-release-tree.mjs
   bash tools/make-chromium-mv3.sh
   ```

   The build runs `tools/verify-mv3-package.mjs`, including startup and scriptlet
   runtime tests. For a focused startup retest after building, use
   `node tools/test-mv3-startup.mjs`. Ensure required uAssets checkouts exist;
   `tools/pull-assets.sh` clones them on a fresh checkout and must not be blindly
   rerun into existing clones. On Windows, use Git Bash for the shell scripts.
   Upstream lint is informational; fork lint and package verification are gates.

5. **Publish and run the fixed workflow when authorized.** Commit the focused
   fix, check the overlay and `git diff --check`, then push normally. To repeat
   an upstream sync after a code fix, dispatch a new run on the fixed branch:

   ```sh
   git push origin master
   gh workflow run sync-upstream.yml --repo Sketchystan1/uBlock --ref master
   gh run list --repo Sketchystan1/uBlock --limit 10 --json databaseId,workflowName,headSha,status,conclusion,event
   gh run watch <NEW_RUN_ID> --repo Sketchystan1/uBlock --exit-status
   ```

   Rerunning the old run uses its original commit, so it does not test a newly
   pushed fix. Confirm the new run includes the fix and finishes successfully.
   Also check the push-triggered **Build MV3** run: **Build and audit** and both
   **Verify release tree (stable/current)** jobs must succeed. If sync dispatches
   a release, check that release and its Pages deployment too. Do not dispatch
   duplicate releases, move published tags, or bypass release-port pins.
   Keep upstream's `main.yml` release workflow disabled; it races `release.yml`.

   **Check whether a new fork version is needed.** A fix to shipped runtime
   behavior needs a new release to reach installed extensions; a green workflow
   alone does not update them. Documentation, tests, CI fixes, and compatibility
   needed only by unreleased upstream code do not require a version bump.
   Compare the fix with the latest published package before deciding.

   For a new stable release, use the next unused `dist/mv3-build` and dispatch
   `sync-upstream.yml` with the upstream stable tag. The sync increments the
   build number afterward; do not increment it twice or edit upstream-owned
   `dist/version`. Preserve the exact upstream release tree and release-port pins.

6. **Clean up the repaired failure after successful verification.** A request
   to fix a failed Actions run includes deleting that failed run and its related
   automated issue after the replacement workflows and any required release or
   Pages deployment succeed. No separate cleanup request is needed, unless the
   user explicitly asks to retain them. Preserve the metadata, logs, issue body,
   and comments under ignored `tmp/` before deletion.

   Remove only failed runs covered by the repair. Match an issue by its body
   and run references before deleting it; preserve issues with unrelated reports
   or discussion. If none exists, say so; do not invent a deletion. Preserve
   successful runs and unrelated issues/artifacts. Delete confirmed targets with:

   ```sh
   gh api --method DELETE repos/Sketchystan1/uBlock/actions/runs/<FAILED_RUN_ID>
   gh issue delete <ISSUE_NUMBER> --repo Sketchystan1/uBlock --yes
   gh api --method GET repos/Sketchystan1/uBlock/actions/runs -f status=failure -f per_page=100 --paginate
   ```

   Deletion can take time to appear in listings. Check again rather than
   repeatedly deleting the same run; a subsequent GET returning 404 confirms
   removal. Verify the related issue was removed too. Report the fix commit,
   upstream sync, successful run IDs, cleanup results, version/release decision,
   tests performed, and any checks not performed. Read remote state after an
   interruption before repeating a push, dispatch, or deletion.

## Known failure: upstream network API encapsulation

The recovery on 2026-11-29 merged upstream in `6f6fb7cd4` and fixed compatibility
in `ed81a71fe`. Original run `46266689068` was removed only after sync run
`46269934342` and build run `46269926622` succeeded. No related issue existed:
the issue-reporting step had failed with a GitHub 504.

- Upstream replaced public `suspendDepth` and `unprocessedTabs` state with private
  fields. Do not access those internals or assert their values. Observe suspension
  calls and request outcomes through the public API.
- `setSuspendableListener` became `setBeforeRequestListener`, which also
  unsuspends requests; `onBeforeSuspendableRequest` became `onBeforeRequest`.
  Adapt the shim and tests together, retaining older API support where required.
- Track parked request entries in the shim's own per-instance `WeakMap`. Remove
  entries when released so late install detection cannot requeue or reprocess
  already filtered requests.
- Startup regressions must cover early policy request holding, per-tab release,
  immediate filtering after readiness, unsupported-install cancellation and a
  single fallback reload, fallback main-frame exemption, background requests,
  suspension opt-out, filter exceptions, and late install detection.
