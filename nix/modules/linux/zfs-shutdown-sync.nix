{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.homelab.zfsShutdownSync;
  hookPath = "/usr/lib/systemd/system-shutdown/homelab-zfs-shutdown-sync";
  # nvmet acknowledges zvol writes that so far exist only in the open ZFS
  # transaction group (sync=standard). Nothing else writes that group out at
  # shutdown, and an initiator never repeats an acknowledged write, so up to 5
  # seconds of its data would silently be the old data after a reboot (#385).
  #
  # systemd-shutdown runs this after the last process is gone and the last
  # filesystem is unmounted, right before the reboot. Local mounts of our own
  # exports have written back over loopback by then, which stays open.
  # It does not run on a panic or power loss.
  hook = pkgs.writeShellScript "homelab-zfs-shutdown-sync" ''
    export PATH=${lib.makeBinPath [ pkgs.coreutils ]}
    log() {
      echo "homelab-zfs-shutdown-sync: $*" >/dev/kmsg
    }

    # From here on no completion reaches an initiator, so every write that it
    # believes is stored is already in ZFS and part of the sync below. To the
    # initiator this looks like the reboot itself: it waits, reconnects and sends
    # the rest again. Closing the exports would give it I/O errors instead.
    if /usr/sbin/iptables -w 5 -I OUTPUT ! -o lo -p tcp --sport ${toString cfg.port} -j DROP; then
      log "completions stopped"
    else
      log "COMPLETIONS NOT STOPPED: the last remote writes can be lost"
    fi

    # In parallel, so that a pool with a stuck device costs the others nothing.
    for dir in /proc/spl/kstat/zfs/*/; do
      pool=$(basename "$dir")
      if /usr/sbin/zpool sync "$pool"; then
        log "synced $pool"
      else
        log "SYNC FAILED: $pool"
      fi &
    done
    for _ in {1..${toString (cfg.timeoutSeconds * 5)}}; do
      test -n "$(jobs -pr)" || exit 0
      sleep 0.2
    done
    log "SYNC NOT FINISHED after ${toString cfg.timeoutSeconds} s"
  '';
in
{
  options.homelab.zfsShutdownSync = {
    enable = lib.mkEnableOption "writing out acknowledged NVMe/TCP writes to ZFS at the end of a shutdown";
    port = lib.mkOption {
      type = lib.types.port;
      default = 4420;
      description = "NVMe/TCP port whose replies to other hosts are dropped before the sync.";
    };
    timeoutSeconds = lib.mkOption {
      # systemd-shutdown kills its hooks after 90 seconds.
      type = lib.types.ints.between 5 80;
      default = 60;
      description = "How long the shutdown waits for the pools to sync.";
    };
  };
  # systemd 252 reads shutdown hooks from this directory only, not from /etc.
  # tmpfiles does not remove the link of a rule that is gone, so remove it here.
  config.systemd.tmpfiles.rules = [
    (if cfg.enable then "L+ ${hookPath} - - - - ${hook}" else "r ${hookPath}")
  ];
}
