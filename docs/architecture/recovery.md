# Recovery and interrupted runs

## Automatic recovery

A node can retry or enter diagnosis while unrelated branches continue. If Ralph can recover safely, it uses the existing attempt budget and preserves independent verified results. A new graph revision can add a repair or a missing dependency within the approved scope.

In the current source checkout, a transient final-review transport failure can reuse the verified integrated result when its input and checks still match the saved checkpoint. A convention finding can trigger a repair from that integrated commit for files supported by the finding and covered by the original approval. The convention check and final validation run again after the repair. [Verification](../reliability/verification.md)

### Choosing a repair

A final validation failure can open a repair for concrete files named in a confirmed finding. Ralph checks them against the actual Git changes and the approved scope. Ralph excludes protected paths and literal checker file arguments, including quoted paths and scripts named by root npm test and run commands. It follows nested script references and pre/post hooks in both the original and integrated manifests. This static check cannot infer every dynamic import or shell expansion. Protect critical check files with frozen invariants. With no reliable file list, a read-only diagnosis must identify eligible changes first. A repeated failure goes back to diagnosis with earlier repair instructions. An identical proposal stops for operator input. Repairs preserve completed independent workers. Final validation still runs the complete set of approved checks on the new integrated commit.

A missing checker can stop the run for operator input. An interrupted Todo v4 browser check gets one more attempt if the commit, worktree, environment and declared inputs still match. A reported scenario failure counts as a failed check. Review retries reuse successful integrated verification only while the recorded inputs and screenshot hashes match. A changed screenshot requires fresh evidence.

## Resume an interrupted run

Normal stopped runs resume with `ralph resume RUN_ID`. Durable completed results are reused. Invocation/iteration budgets never reset. If a call has no confirmed outcome, resume refuses to start another worker.

For an interrupted Worker workspace, first confirm the old supervisor and every provider subprocess have ended using the operating system's process tools. Check the retained files and any external effects. Then request a local inspection:

```bash
ralph inspect-interruption RUN_ID --json
ralph inspect-interruption RUN_ID --accept <inspectionDigest> --confirm-stopped --json
ralph resume RUN_ID
```

The second command is explicit authorization to continue from the inspected partial files. It rejects changed files, event sequences, scope or owner identity. The original attempt remains unknown; an invocation.reconciled event links the inspection artifact without fabricating output, duration or usage. Runtime ownership is atomically transferred while the recovery lock is held. A fresh worker iteration reads the retained workspace and consumes the remaining original budget. Do not confirm an external action whose consequences remain unclear. Planning and input-assembly interruptions without a worker receipt require a new reviewed request.

If execution was interrupted during final Git delivery, the result is on ralph/result-RUN_ID. Compare the current branch, original base commit, staged/worktree contents and that exact result. If all files already equal the validated result, all relevant processes have stopped, and the branch still points at its recorded base, explicitly complete the ref transaction with git update-ref HEAD RESULT_COMMIT BASE_COMMIT. Stale HEAD.lock and branch lock files may need manual removal only after confirming that their processes have ended. Then ralph resume RUN_ID confirms the receipt and completes without another integration commit. Preserve unrelated user changes; never use a forced reset.

Operational tests kill real owned child processes at five boundaries and exercise these procedures in disposable Git fixtures on each supported operating system. Production code has no test-only kill hooks.
