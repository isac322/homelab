{ lib, ... }:
{
  homelab.firewall.localNetwork = "192.168.219.0/24";
  homelab.zram = true;
  homelab.disabledServices = [ "systemd-swap.service" ];

  # userborn updates /etc/group, but Arch also checks /etc/gshadow.
  systemd.services.userborn.serviceConfig.ExecStartPost = lib.mkBefore [ "/usr/bin/grpconv" ];
}
