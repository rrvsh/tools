# Pi extension reload smoke test

Run `nix develop .#ci-ts -c just test-pi-reload` with `pi` on `PATH` (tested with Pi 1.10.0).
This is opt-in, not part of `just test`.

The test starts a separate offline RPC process with a temporary home, agent directory and working directory. It disables resource discovery, MCP, built-in tools and session storage. Only a disposable copy of `fixture.ts` runs. The provider scripts responses in memory; it makes no network requests. This isolates configuration, not arbitrary untrusted code.

After startup the test edits the copy. A tool requests reload without ending the turn. The test checks that the normal reply and a further `agent_before_settle` continuation finish before `agent_settled` dispatches the reload command. It then checks the old runtime shut down, the edited code loaded and the transcript survived.

**Do not install this fixture.** Pi settling does not mean child work is finished. In pi-subagents 0.90.0, runtime replacement stops detached foreground children and aborts workflow controllers. Its fleet status is a snapshot, not a lock against new launches or evidence that all completion notices arrived. This test excludes subagents rather than trying to reload a live parent.
