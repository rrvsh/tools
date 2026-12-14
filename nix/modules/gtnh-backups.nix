let
  archiveScript =
    pkgs:
    pkgs.writeShellScript "gtnh-archive" ''
      set -euo pipefail
      sourceRoot=$1
      backupDir=$2
      dest="$backupDir/gtnh-$3.tar.zst"

      # Stage beside the final file for atomic rename, outside the retention glob.
      pending="$(${pkgs.coreutils}/bin/mktemp "$backupDir/.gtnh-XXXXXXXX")"
      trap '${pkgs.coreutils}/bin/rm -f "$pending"' EXIT
      ${pkgs.gnutar}/bin/tar \
        --anchored --exclude='gtnh/backups' \
        -C "$sourceRoot" \
        -I '${pkgs.zstd}/bin/zstd -T0 -10' \
        -cf "$pending" \
        gtnh

      # Read through tar's end padding so zstd can check the entire frame.
      ${pkgs.zstd}/bin/zstd -dc "$pending" | ${pkgs.gnutar}/bin/tar --ignore-zeros -tf - gtnh >/dev/null
      ${pkgs.coreutils}/bin/mv -T --update=none-fail "$pending" "$dest"

      ${pkgs.findutils}/bin/find "$backupDir" \
        -name 'gtnh-*.tar.zst' \
        -type f \
        -mtime +14 \
        -delete
    '';
in
{
  config.flake.modules.nixos.gtnh-backups =
    { pkgs, ... }:
    let
      backupDir = "/srv/gtnh-backups";
    in
    {
      systemd = {
        tmpfiles.rules = [ "d ${backupDir} 0750 root root -" ];
        services.gtnh-backup = {
          description = "Backup GTNH server";
          serviceConfig = {
            Type = "oneshot";
            ExecCondition = "${pkgs.systemd}/bin/systemctl --quiet is-active gtnh-server.service";
            ExecStart = pkgs.writeShellScript "gtnh-backup" ''
              set -euo pipefail

              ts="$(${pkgs.coreutils}/bin/date +%Y%m%d-%H%M%S)"
              echo "say Starting server backup" > /run/gtnh-server.stdin || true
              echo "save-all" > /run/gtnh-server.stdin || true
              ${pkgs.coreutils}/bin/sleep 10

              ${archiveScript pkgs} /srv ${backupDir} "$ts"

              echo "say Server backup complete" > /run/gtnh-server.stdin || true
            '';
          };
        };
        timers.gtnh-backup = {
          wantedBy = [ "timers.target" ];
          timerConfig = {
            OnCalendar = "03:30";
            Persistent = true;
          };
        };
      };
    };

  config.perSystem =
    { lib, pkgs, ... }:
    {
      checks = lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
        gtnh-backups = pkgs.runCommand "gtnh-backups-test" { } ''
          mkdir -p srv/gtnh/{world,backups} missing archives restore
          echo world > srv/gtnh/world/level.dat
          echo rollback > srv/gtnh/backups/rollback.zip
          touch -d '16 days ago' archives/{gtnh-old.tar.zst,unrelated}
          touch -d '14 days ago' archives/gtnh-recent.tar.zst

          # A missing input makes tar fail after opening its output. Excluding
          # everything instead produces a successful but empty tar stream.
          if ${archiveScript pkgs} missing archives failed; then exit 1; fi
          if TAR_OPTIONS=--exclude=gtnh ${archiveScript pkgs} srv archives empty; then exit 1; fi
          if ${archiveScript pkgs} srv archives recent; then exit 1; fi
          test ! -s archives/gtnh-recent.tar.zst
          test -f archives/gtnh-old.tar.zst
          test "$(find archives -type f | wc -l)" -eq 3

          ${archiveScript pkgs} srv archives good
          ${pkgs.zstd}/bin/zstd -dc archives/gtnh-good.tar.zst | tar -xf - -C restore
          cmp srv/gtnh/world/level.dat restore/gtnh/world/level.dat
          test ! -e restore/gtnh/backups
          test ! -e archives/gtnh-old.tar.zst
          test -f archives/gtnh-recent.tar.zst
          test -f archives/unrelated
          touch "$out"
        '';
      };
    };
}
