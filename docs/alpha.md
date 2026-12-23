# Alpha: macOS host

Run `nix develop .#ci-nix -c just audit` locally. Compare installed casks, requested
formulae and launch jobs with the checkout. The report is local: don't post machine
inventory, process paths or listeners publicly. Vendor helpers can be legitimate.
An offline evaluation without cached inputs reports unavailable, not a clean bill of health.
Nix's optional dry-run estimate is separate because it can prune stale root metadata.

## One-time reconciliation

1. Keep a rollback generation and a private backup outside synced folders. Before
   switching, quit rekordbox cleanly, back up both Pioneer directories under
   Library and Application Support, plus preferences, then record the app version.
   Adopt the existing cask. **Never zap rekordbox**: its zap list includes the library.
2. Review extra packages individually. Stop retired user services before uninstalling
   the matching applications. Keep working files, browser profiles and credentials
   separate from disposable runtimes. Don't remove old app copies while in use.
3. Remove camera extensions using the vendor or macOS removal flow. Check
   `systemextensionsctl list`. In Audio MIDI Setup check the member devices before
   removing obsolete aggregates. Preserve the DJ controller and rekordbox routing.
   Retire unused drivers with their package managers and honor reboot requests.
4. Review `brew autoremove --dry-run` before removing dependencies. Recheck
   `just audit`. The activation check blocks undeclared Homebrew packages;
   don't bypass it with forced cleanup. Nix GC runs daily at 04:00 and prunes old
   profile generations with a 14-day retention window. The builder has its own GC.
5. After switching, verify Spotlight, idle lock and immediate password challenge,
   SSH, sync, Drive, music services and the DJ library. Test audio and cue output
   with the controller attached. A Nix rollback doesn't restore removed applications,
   mutable preferences, databases or drivers.
