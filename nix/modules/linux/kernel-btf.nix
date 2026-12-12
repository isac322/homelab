{
  lib,
  pkgs,
  hostConfig,
  ...
}:
let
  k8sMember = hostConfig.k3sRole != null;
  stub = pkgs.writeShellScript "homelab-kernel-btf-stub" ''
    exec ${pkgs.python3}/bin/python3 ${../../scripts/kernel-btf-stub.py} "$@"
  '';
  # Debian kernel hooks receive the kernel release as $1. A hook failure would
  # leave the kernel package half-configured, so hooks only warn; the boot unit
  # below is the enforcing check for the running kernel.
  hook =
    command:
    pkgs.writeShellScript "zz-homelab-kernel-btf" ''
      ${stub} ${command} "$1" || echo "homelab-kernel-btf: ${command} $1 failed; homelab-kernel-btf.service re-checks at boot" >&2
      exit 0
    '';
in
{
  # Cilium >= 1.20.2 resolves its BPF helper checks against kernel BTF. Kernels
  # without CONFIG_DEBUG_INFO_BTF get /lib/modules/<release>/vmlinux-<release>
  # holding enum bpf_func_id from that kernel's own UAPI headers; kernels with
  # BTF (macmini) are left alone.
  config = lib.mkIf k8sMember {
    systemd.services.homelab-kernel-btf = {
      description = "Provide vmlinux BTF stub for Cilium BPF helper checks";
      wantedBy = [ "multi-user.target" ];
      # Ordering only: K3s (and etcd on servers) must start even if the stub
      # cannot be written; the failed unit is the signal.
      before = [ "homelab-k3s.service" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = "${stub} ensure --required";
      };
    };

    environment.etc = lib.mkIf (hostConfig.packageBackend == "apt") {
      "kernel/postinst.d/zz-homelab-kernel-btf" = {
        source = hook "ensure";
        replaceExisting = true;
      };
      # Headers can be configured after the image in the same transaction.
      "kernel/header_postinst.d/zz-homelab-kernel-btf" = {
        source = hook "ensure";
        replaceExisting = true;
      };
      "kernel/postrm.d/zz-homelab-kernel-btf" = {
        source = hook "remove";
        replaceExisting = true;
      };
    };
  };
}
