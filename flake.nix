{
  description = "Declarative host management for the homelab";

  nixConfig = {
    extra-substituters = [ "https://cache.numtide.com" ];
    extra-trusted-public-keys = [ "niks3.numtide.com-1:DTx8wZduET09hRmMtKdQDxNNthLQETkc/yaX7M4qK0g=" ];
  };

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    system-manager.url = "github:numtide/system-manager/48d47346e0c6ad05b6c869ea92649c47723d1cfc";
    nix-darwin.url = "github:nix-darwin/nix-darwin/nix-darwin-26.05";
    nix-darwin.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    inputs@{
      self,
      nixpkgs,
      system-manager,
      nix-darwin,
      ...
    }:
    let
      lib = nixpkgs.lib;
      topology = import ./nix/lib/topology.nix { inherit lib; };
      nvmeTcpDkms = import ./nix/lib/nvme-tcp-dkms.nix { inherit lib topology; };
      linuxHosts = lib.filterAttrs (_: host: lib.hasSuffix "-linux" host.system) topology.deployableNodes;
      darwinHosts = lib.filterAttrs (
        _: host: lib.hasSuffix "-darwin" host.system
      ) topology.deployableNodes;
      forAllSystems = lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      mkLinuxHost =
        commit: name: host:
        let
          hostModule = ./nix/hosts + "/${name}.nix";
        in
        system-manager.lib.makeSystemConfig {
          modules = [
            ({ ... }: {
              nixpkgs.hostPlatform = host.system;
              homelab.allowDestructiveCommit = commit;
            })
            ./nix/modules/linux/base.nix
            ./nix/modules/linux/packages.nix
            ./nix/modules/linux/firewall.nix
            ./nix/modules/linux/wireguard.nix
            ./nix/modules/linux/k3s-host.nix
            ./nix/modules/linux/nvme-tcp-dkms.nix
            ./nix/modules/linux/kernel-btf.nix
            ./nix/modules/linux/irq-affinity.nix
            ./nix/modules/linux/zfs-scrub.nix
            ./nix/modules/linux/zfs-shutdown-sync.nix
          ]
          ++ lib.optional (builtins.pathExists hostModule) hostModule;
          specialArgs = {
            inherit inputs name topology;
            hostConfig = host;
          };
        };
      mkDarwinHost =
        name: host:
        let
          hostModule = ./nix/hosts + "/${name}.nix";
        in
        nix-darwin.lib.darwinSystem {
          system = host.system;
          modules = [
            ./nix/modules/darwin/base.nix
          ]
          ++ lib.optional (builtins.pathExists hostModule) hostModule;
          specialArgs = {
            inherit inputs name topology;
            hostConfig = host;
          };
        };
    in
    {
      inherit topology nvmeTcpDkms;
      systemConfigs =
        (lib.mapAttrs (mkLinuxHost false) linuxHosts)
        // (lib.mapAttrs' (
          name: host: lib.nameValuePair "${name}-commit" (mkLinuxHost true name host)
        ) linuxHosts);
      darwinConfigurations = lib.mapAttrs mkDarwinHost darwinHosts;
      packages = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        import ./nix/packages.nix {
          inherit
            pkgs
            self
            topology
            nvmeTcpDkms
            ;
        }
      );
      apps = forAllSystems (
        system:
        let
          packages = self.packages.${system};
        in
        lib.mapAttrs (_: package: {
          type = "app";
          program = "${package}/bin/${package.meta.mainProgram}";
          meta.description = package.meta.description or "Homelab administration command";
        }) (lib.filterAttrs (name: _: !lib.hasPrefix "nvme-tcp-dkms-" name) packages)
      );
      checks = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          hostChecks = lib.mapAttrs' (name: config: lib.nameValuePair "host-${name}" config) (
            lib.filterAttrs (
              name: _:
              let
                baseName = lib.removeSuffix "-commit" name;
              in
              builtins.hasAttr baseName linuxHosts && linuxHosts.${baseName}.system == system
            ) self.systemConfigs
          );
          darwinChecks = lib.mapAttrs' (name: config: lib.nameValuePair "host-${name}" config.system) (
            lib.filterAttrs (_: host: host.system == system) self.darwinConfigurations
          );
          renderedContracts =
            let
              rock = self.systemConfigs.rock5bp.config;
              rpi5 = self.systemConfigs.rpi5.config;
              n2p1 = self.systemConfigs.n2p1.config;
              n2p1Commit = self.systemConfigs."n2p1-commit".config;
              n2p1NixPackages = map lib.getName n2p1.environment.systemPackages;
              macmini = self.systemConfigs.macmini.config;
              macminiK3s = macmini.environment.etc."rancher/k3s/config.yaml".text;
              macminiLan = macmini.environment.etc."systemd/network/10-homelab-lan.network".text;
              macminiResolved = macmini.environment.etc."systemd/resolved.conf".text;
              rockWg = rock.environment.etc."systemd/network/99-wg0.netdev".text;
              rockNetworkdCredentials =
                rock.environment.etc."systemd/system/systemd-networkd.service.d/50-homelab-wireguard-credentials.conf".text;
              rockK3s = rock.environment.etc."rancher/k3s/config.yaml".text;
              firewall = rpi5.environment.etc."iptables/rules.v4".text;
              edgeAuditConfigured =
                rules:
                let
                  lines = lib.splitString "\n" rules;
                  chainRules = chain: lib.filter (lib.hasPrefix "-A ${chain} ") lines;
                  auditJumps =
                    path:
                    map (subnet: "${path subnet} -m conntrack --ctstate NEW -j HOMELAB_EDGE_AUDIT") [
                      "10.222.0.192/27"
                      "10.222.0.224/27"
                    ];
                in
                lib.take 3 (lib.drop 3 (chainRules "HOMELAB_INPUT"))
                == auditJumps (subnet: "-A HOMELAB_INPUT -i wg0 -s ${subnet}")
                ++ [ "-A HOMELAB_INPUT -p icmp --icmp-type echo-request -m conntrack --ctstate NEW -j ACCEPT" ]
                &&
                  lib.take 4 (chainRules "HOMELAB_FORWARD") == auditJumps (
                    subnet: "-A HOMELAB_FORWARD -i wg0 -s ${subnet} -o wg0 -d ${topology.wg0.trustedNetwork}"
                  )
                  ++ [
                    "-A HOMELAB_FORWARD -i wg0 -o wg0 -s ${topology.wg0.trustedNetwork} -d ${topology.wg0.edgeNetwork} -j ACCEPT"
                    "-A HOMELAB_FORWARD -i wg0 -o wg0 -s ${topology.wg0.edgeNetwork} -d ${topology.wg0.trustedNetwork} -j ACCEPT"
                  ]
                &&
                  chainRules "HOMELAB_EDGE_AUDIT" == [
                    "-A HOMELAB_EDGE_AUDIT -p tcp -m iprange --dst-range 10.222.0.1-10.222.0.4 -m multiport --dports 80,443 -j RETURN"
                    ''-A HOMELAB_EDGE_AUDIT -m limit --limit 6/minute --limit-burst 10 -j LOG --log-prefix "HOMELAB-EDGE-AUDIT "''
                  ];
              hosts = n2p1.environment.etc.hosts.text;
              rockLan = rock.environment.etc."systemd/network/10-homelab-lan.network".text;
              rockResolved = rock.environment.etc."systemd/resolved.conf".text;
              rockSsh = rock.environment.etc."ssh/sshd_config".text;
              rockCommitSsh = self.systemConfigs."rock5bp-commit".config.environment.etc."ssh/sshd_config".text;
              gracefulShutdownSourcePath = "homelab/kubelet/10-graceful-node-shutdown.conf";
              logindShutdownPath = "systemd/logind.conf.d/zz-kubelet-graceful-shutdown.conf";
              unattendedLogindPath = "systemd/logind.conf.d/unattended-upgrades-logind-maxdelay.conf";
              gracefulShutdownConfigured = lib.all (
                hostName:
                let
                  cfg = self.systemConfigs.${hostName}.config;
                in
                if linuxHosts.${hostName}.k3sRole == null then
                  !(builtins.hasAttr gracefulShutdownSourcePath cfg.environment.etc)
                  && !(lib.any (
                    rule:
                    lib.hasInfix "/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/10-graceful-node-shutdown.conf" rule
                  ) cfg.systemd.tmpfiles.rules)
                  && !(builtins.hasAttr logindShutdownPath cfg.environment.etc)
                else
                  cfg.environment.etc.${gracefulShutdownSourcePath}.text == ''
                    apiVersion: kubelet.config.k8s.io/v1beta1
                    kind: KubeletConfiguration
                    shutdownGracePeriodByPodPriority:
                      - priority: 0
                        shutdownGracePeriodSeconds: 60
                      - priority: 900000000
                        shutdownGracePeriodSeconds: 45
                      - priority: 2000000000
                        shutdownGracePeriodSeconds: 30
                      - priority: 2000001000
                        shutdownGracePeriodSeconds: 45
                  ''
                  && builtins.elem "L+ /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/10-graceful-node-shutdown.conf - - - - /etc/homelab/kubelet/10-graceful-node-shutdown.conf" cfg.systemd.tmpfiles.rules
                  &&
                    cfg.environment.etc.${logindShutdownPath}.text == ''
                      [Login]
                      InhibitDelayMaxSec=195s
                    ''
              ) (builtins.attrNames linuxHosts);
              projectServices =
                cfg:
                lib.filter (service: lib.hasPrefix "homelab-" service) (builtins.attrNames cfg.systemd.services);
              projectServiceOwnershipIsMinimal = lib.all (
                hostName:
                let
                  # attrNames order.
                  expected = lib.sort lib.lessThan (
                    lib.optionals (linuxHosts.${hostName}.k3sRole != null) [
                      "homelab-k3s"
                      "homelab-kernel-btf"
                    ]
                    ++ lib.optional (builtins.elem hostName k3sServers) "homelab-etcd-metrics-firewall"
                    ++ [ "homelab-ipv6-firewall" ]
                    ++ lib.optionals (hostName == "rock5bp") [
                      "homelab-irq-affinity"
                      "homelab-pillar-firewall"
                      "homelab-zfs-scrub-fast"
                      "homelab-zfs-scrub-hot-data"
                      "homelab-zfs-scrub-nas"
                      "homelab-zfs-scrub-temporal"
                    ]
                  );
                in
                projectServices self.systemConfigs.${hostName}.config == expected
                && projectServices self.systemConfigs."${hostName}-commit".config == expected
              ) (builtins.attrNames linuxHosts);
              globalPackageOwnershipIsExclusive = lib.all (
                hostName:
                let
                  cfg = self.systemConfigs.${hostName}.config;
                in
                lib.intersectLists (map lib.getName cfg.environment.systemPackages) cfg.homelab.distroPackages.present
                == [ ]
              ) (builtins.attrNames linuxHosts);
              preservationOwnershipIsExplicit = lib.all (
                hostName:
                let
                  host = linuxHosts.${hostName};
                  cfg = self.systemConfigs.${hostName}.config;
                  etc = cfg.environment.etc;
                in
                !host.preserveNasState
                || (
                  !cfg.homelab.firewall.manageRules
                  && !(builtins.hasAttr "homelab/firewall.rules" etc)
                  && !(builtins.hasAttr "iptables/rules.v4" etc)
                  && !(builtins.hasAttr "iptables/iptables.rules" etc)
                )
              ) (builtins.attrNames linuxHosts);
              frameworkEtcTargets = [
                "environment.d/10-system-manager.conf"
                "profile.d/system-manager-path.sh"
                "systemd/system"
                "tmpfiles.d"
              ];
              etcOwnershipIsExplicit =
                configName:
                let
                  entries = self.systemConfigs.${configName}.config.environment.etc;
                in
                lib.all (target: entries.${target}.replaceExisting || builtins.elem target frameworkEtcTargets) (
                  builtins.attrNames entries
                );
              projectEtcOwnershipIsExplicit = lib.all (
                hostName: etcOwnershipIsExplicit hostName && etcOwnershipIsExplicit "${hostName}-commit"
              ) (builtins.attrNames linuxHosts);
              # A server without local-storage disabled re-creates local-path-provisioner and
              # its default StorageClass beside the pillar-csi default (ssd-ha).
              k3sServers = builtins.attrNames (lib.filterAttrs (_: host: host.k3sRole == "server") linuxHosts);
              serversDisableLocalStorage =
                k3sServers != [ ]
                && lib.all (
                  hostName:
                  lib.hasInfix "\n  - local-storage\n"
                    self.systemConfigs.${hostName}.config.environment.etc."rancher/k3s/config.yaml".text
                ) k3sServers;
              etcdMetricsRestricted = lib.all (
                hostName:
                let
                  cfg = self.systemConfigs.${hostName}.config;
                  service = "homelab-etcd-metrics-firewall.service";
                  k3s = cfg.systemd.services.homelab-k3s;
                  rules = cfg.environment.etc."homelab/etcd-metrics.nft".text;
                  expectedRules = [
                    "type filter hook input priority filter - 5; policy accept;"
                    ''iifname "lo" return''
                    "ip saddr ${topology.k3s.prometheusPodCIDR} return"
                    "tcp dport 2381 counter reject with tcp reset"
                  ];
                  permitsOnlyPrometheus =
                    path:
                    lib.filter (lib.hasInfix "2381") (lib.splitString "\n" cfg.environment.etc.${path}.text)
                    == [ "-A HOMELAB_TCP -s ${topology.k3s.prometheusPodCIDR} -p tcp --dport 2381 -j ACCEPT" ];
                in
                builtins.elem service k3s.requires
                && builtins.elem service k3s.after
                && lib.hasInfix (lib.concatStringsSep "\n    " expectedRules) rules
                && (
                  !cfg.homelab.firewall.manageRules
                  || (permitsOnlyPrometheus "homelab/firewall.rules" && permitsOnlyPrometheus "iptables/rules.v4")
                )
              ) k3sServers;
              hostHardeningConfigured = lib.all (
                hostName:
                let
                  cfg = self.systemConfigs.${hostName}.config;
                  rules = cfg.environment.etc."homelab/firewall6.rules".text;
                  audit = cfg.environment.etc."homelab/k3s-audit-policy.yaml" or null;
                  server = linuxHosts.${hostName}.k3sRole == "server";
                in
                lib.hasInfix "-P INPUT DROP" rules
                && lib.hasInfix "-P FORWARD DROP" rules
                && lib.hasInfix "--ctstate RELATED,ESTABLISHED -j ACCEPT" rules
                && lib.hasInfix "--icmpv6-type 2 -j ACCEPT" rules
                && lib.hasInfix "--icmpv6-type 135 -j ACCEPT" rules
                && (
                  linuxHosts.${hostName}.lanAddress == null
                  || (
                    lib.hasInfix "-s ${topology.lanIpv6Network} -j ACCEPT" rules
                    && lib.hasInfix "-s fe80::/10 -p ipv6-icmp --icmpv6-type 130 -j ACCEPT" rules
                  )
                )
                && (
                  linuxHosts.${hostName}.k3sRole == null
                  ||
                    lib.hasInfix "KeepConfiguration=static"
                      cfg.environment.etc."systemd/network/10-homelab-lan.network".text
                )
                && (
                  if server then
                    audit != null
                    && lib.hasInfix "- level: Metadata" audit.text
                    && !(lib.hasInfix "RequestResponse" audit.text)
                    && lib.all (flag: lib.hasInfix flag cfg.environment.etc."rancher/k3s/config.yaml".text) [
                      "audit-policy-file=/etc/homelab/k3s-audit-policy.yaml"
                      "audit-log-path=/var/log/k3s/audit.log"
                      "audit-log-maxage=7"
                      "audit-log-maxbackup=3"
                      "audit-log-maxsize=20"
                    ]
                  else
                    audit == null
                )
              ) (builtins.attrNames linuxHosts);
              optionalWifiConfigured = lib.all (
                hostName:
                let
                  host = lib.removeSuffix "-commit" hostName;
                  path = "systemd/network/wlan0.network.d/50-homelab-online.conf";
                  etc = self.systemConfigs.${hostName}.config.environment.etc;
                in
                if host == "rock5bp" || host == "rpi4" then
                  (etc.${path}.text or null) == "[Link]\nRequiredForOnline=no\n"
                  && lib.hasInfix "\nRequiredForOnline=yes\n" etc."systemd/network/10-homelab-lan.network".text
                  && !(builtins.hasAttr "systemd/network/wlan0.network" etc)
                else
                  !(builtins.hasAttr path etc)
              ) (builtins.attrNames self.systemConfigs);
              sshTcpForwardingConfigured = lib.all (
                hostName:
                let
                  host = lib.removeSuffix "-commit" hostName;
                  text = self.systemConfigs.${hostName}.config.environment.etc."ssh/sshd_config".text;
                  expectedMatch = ''
                    Match LocalAddress 10.222.0.4 Address 10.222.0.0/24
                        AllowTcpForwarding local
                  '';
                in
                lib.hasInfix "\nAllowTcpForwarding no\n" text
                && (
                  if host == "rock5bp" then
                    lib.hasSuffix "\n${expectedMatch}" text
                    && lib.hasInfix "Subsystem sftp internal-sftp -l INFO -f LOCAL6 -u 0027\n\n${expectedMatch}" text
                  else
                    !(lib.hasInfix "AllowTcpForwarding local" text) && !(lib.hasInfix "\nMatch " text)
                )
              ) (builtins.attrNames self.systemConfigs);
            in
            assert projectServiceOwnershipIsMinimal;
            assert projectEtcOwnershipIsExplicit;
            assert preservationOwnershipIsExplicit;
            assert globalPackageOwnershipIsExclusive;
            assert serversDisableLocalStorage;
            assert etcdMetricsRestricted;
            assert hostHardeningConfigured;
            assert optionalWifiConfigured;
            assert sshTcpForwardingConfigured;
            assert
              self.systemConfigs.v1.config.homelab.firewall.sshSources == [
                topology.vpn0.network
                "125.186.132.27/32"
              ];
            assert lib.hasInfix "-A HOMELAB_TCP -s 10.111.0.0/24 -p tcp --dport 22 -j ACCEPT"
              self.systemConfigs.v1.config.environment.etc."iptables/rules.v4".text;
            assert
              !(lib.hasInfix "-s 0.0.0.0/0 -p tcp --dport 22"
                self.systemConfigs.v1.config.environment.etc."iptables/rules.v4".text
              );
            assert builtins.elem "fail2ban" self.systemConfigs.v1.config.homelab.distroPackages.present;
            assert lib.hasInfix "enabled = true"
              self.systemConfigs.v1.config.environment.etc."fail2ban/jail.d/sshd.local".text;
            assert topology.nodes.rock5bp.preserveNasState;
            assert !(topology.nodes.n2p1.preserveNasState);
            assert topology.nodes.macmini.k3sRole == "agent";
            assert topology.nodes.macmini.resolvedDnsOverTls == "opportunistic";
            assert lib.hasInfix "DNSOverTLS=opportunistic" macminiResolved;
            assert lib.hasInfix "DNSOverTLS=yes" macminiLan;
            assert lib.hasInfix "server: https://k8s.backbone.homelab.bhyoo.com:6443" macminiK3s;
            assert lib.hasInfix "node-ip: 192.168.219.8" macminiK3s;
            assert lib.hasInfix "node-external-ip: 10.222.0.6" macminiK3s;
            assert lib.hasInfix "exec /usr/local/bin/k3s agent" macmini.systemd.services.homelab-k3s.script;
            assert builtins.elem "curl" n2p1.homelab.distroPackages.present;
            assert builtins.elem "wireguard-tools" n2p1.homelab.distroPackages.present;
            assert builtins.elem "nvme-cli" n2p1.homelab.distroPackages.present;
            assert builtins.elem "vim" n2p1.homelab.distroPackages.present;
            assert !(builtins.elem "htop" n2p1.homelab.distroPackages.present);
            assert !(builtins.elem "vim" n2p1.homelab.distroPackages.absent);
            assert builtins.elem "age" n2p1.homelab.distroPackages.absent;
            assert builtins.elem "htop" n2p1.homelab.distroPackages.absent;
            assert !(builtins.elem "vim" n2p1NixPackages);
            assert builtins.elem "htop" n2p1NixPackages;
            assert builtins.elem "age" n2p1NixPackages;
            assert builtins.elem "jq" n2p1NixPackages;
            assert !(builtins.elem "curl" n2p1NixPackages);
            assert lib.all
              (name: builtins.elem "odroid-alsa.service" self.systemConfigs.${name}.config.systemd.maskedUnits)
              [
                "n2p1"
                "n2p1-commit"
                "n2p2"
                "n2p2-commit"
              ];
            assert lib.all
              (
                name:
                let
                  cfg = self.systemConfigs.${name}.config;
                in
                builtins.elem "systemd-swap.service" cfg.systemd.maskedUnits
                && builtins.hasAttr "systemd/zram-generator.conf" cfg.environment.etc
                && builtins.head cfg.systemd.services.userborn.serviceConfig.ExecStartPost == "/usr/bin/grpconv"
              )
              [
                "macmini"
                "macmini-commit"
              ];
            assert !(builtins.elem "wireguard-tools" n2p1NixPackages);
            assert builtins.elem "iptables.service" macmini.systemd.services.homelab-k3s.requires;
            assert rock.homelab.firewall.manageRules == false;
            assert rpi5.homelab.firewall.manageRules;
            assert edgeAuditConfigured firewall;
            assert edgeAuditConfigured rpi5.environment.etc."homelab/firewall.rules".text;
            assert !(builtins.elem "cron" rock.homelab.distroPackages.absent);
            assert builtins.elem "cron" n2p1.homelab.distroPackages.absent;
            assert !(builtins.hasAttr "homelab/firewall.rules" rock.environment.etc);
            assert !(builtins.hasAttr "iptables/rules.v4" rock.environment.etc);
            assert !(builtins.hasAttr "iptables/iptables.rules" rock.environment.etc);
            assert builtins.hasAttr "systemd/system/netfilter-persistent.service.d/50-homelab-order.conf"
              rock.environment.etc;
            # Pillar allowances live in a homelab-owned chain on the preserved NAS
            # firewall: other active K3s nodes may reach nvmet, only pods the agent.
            assert
              rock.homelab.firewall.pillar.nvmeTcpSources == [
                "192.168.219.8/32"
                "192.168.219.3/32"
                "192.168.219.4/32"
                "192.168.219.7/32"
                "192.168.219.5/32"
              ];
            assert rock.homelab.firewall.pillar.agentSources == [ topology.k3s.podNetwork ];
            assert rock.systemd.services.homelab-pillar-firewall.partOf == [ "netfilter-persistent.service" ];
            assert builtins.elem "netfilter-persistent.service"
              rock.systemd.services.homelab-pillar-firewall.after;
            assert builtins.elem "homelab-k3s.service" rock.systemd.services.homelab-pillar-firewall.before;
            assert lib.hasSuffix " apply"
              rock.systemd.services.homelab-pillar-firewall.serviceConfig.ExecReload;
            # #385: rock5bp's RX path corrupts frames far less when eth0 IRQs run on
            # the A55 cluster; the pin follows NIC re-probes and irqbalance stays off.
            assert rock.homelab.irqAffinity.interface == "eth0";
            assert
              rock.homelab.irqAffinity.cpus == [
                0
                1
                2
                3
              ];
            assert
              rock.systemd.services.homelab-irq-affinity.bindsTo == [ "sys-subsystem-net-devices-eth0.device" ];
            assert builtins.elem "sys-subsystem-net-devices-eth0.device"
              rock.systemd.services.homelab-irq-affinity.wantedBy;
            assert lib.hasSuffix " apply" rock.systemd.services.homelab-irq-affinity.serviceConfig.ExecReload;
            assert builtins.elem "irqbalance.service" rock.systemd.maskedUnits;
            assert !(builtins.elem "irqbalance.service" rpi5.systemd.maskedUnits);
            # #385: only a hook in this directory runs after the last unmount and before the reboot.
            assert builtins.any
              (lib.hasPrefix "L+ /usr/lib/systemd/system-shutdown/homelab-zfs-shutdown-sync - - - - /nix/store/")
              rock.systemd.tmpfiles.rules;
            assert builtins.elem "r /usr/lib/systemd/system-shutdown/homelab-zfs-shutdown-sync"
              rpi5.systemd.tmpfiles.rules;
            # Every rock5bp pool gets a monthly scrub; pools sharing a disk run on different days.
            assert
              rock.homelab.zfsScrub.pools == {
                nas = "*-*-01 05:00:00";
                hot-data = "*-*-08 05:00:00";
                fast = "*-*-15 05:00:00";
                temporal = "*-*-15 05:00:00";
              };
            assert rock.systemd.timers.homelab-zfs-scrub-nas.wantedBy == [ "timers.target" ];
            assert rock.systemd.timers.homelab-zfs-scrub-nas.timerConfig.Persistent;
            assert lib.hasSuffix " nas" rock.systemd.services.homelab-zfs-scrub-nas.serviceConfig.ExecStart;
            # A generation switch must never start a scrub outside its timer.
            assert !rock.systemd.services.homelab-zfs-scrub-nas.restartIfChanged;
            assert rock.systemd.services.homelab-zfs-scrub-nas.serviceConfig.Type == "exec";
            assert !(builtins.hasAttr "homelab-zfs-scrub-nas" rpi5.systemd.timers);
            assert builtins.length topology.requiredLinks == 37;
            assert !(builtins.hasAttr "wg1" topology);
            assert gracefulShutdownConfigured;
            assert toString n2p1.environment.etc.${unattendedLogindPath}.source == "/dev/null";
            assert !(builtins.hasAttr unattendedLogindPath rock.environment.etc);
            assert lib.hasInfix "Address=192.168.219.6/24"
              rock.environment.etc."systemd/network/10-homelab-lan.network".text;
            assert lib.hasInfix "Endpoint=192.168.219.3:51902" rockWg;
            assert lib.hasInfix "AllowedIPs=10.222.0.1/32" rockWg;
            assert lib.hasInfix "PrivateKeyFile=/run/credentials/systemd-networkd.service/wg0-private" rockWg;
            assert lib.hasInfix "PresharedKeyFile=/run/credentials/systemd-networkd.service/wg0-psk-n2p1"
              rockWg;
            assert lib.hasInfix
              "LoadCredentialEncrypted=wg0-private:/var/lib/homelab-secrets/active/wg0-private.cred"
              rockNetworkdCredentials;
            assert lib.hasInfix "node-ip: 192.168.219.6" rockK3s;
            assert lib.hasInfix "advertise-address: 192.168.219.6" rockK3s;
            assert lib.hasInfix "--dport 9962" firewall && lib.hasInfix "--dport 9965" firewall;
            assert lib.hasInfix "MulticastDNS=yes" rockLan && lib.hasInfix "LLMNR=no" rockLan;
            assert lib.hasInfix "DNSSEC=yes" rockResolved;
            assert lib.hasInfix "DNSOverTLS=yes" rockResolved;
            assert n2p1.environment.etc."dnssec-trust-anchors.d/root.positive".replaceExisting;
            assert lib.hasSuffix "/root.ds" (
              toString n2p1.environment.etc."dnssec-trust-anchors.d/root.positive".source
            );
            assert lib.hasInfix "NTP=162.159.200.1 162.159.200.123"
              n2p1.environment.etc."systemd/timesyncd.conf".text;
            assert lib.hasInfix "FallbackNTP=" n2p1.environment.etc."systemd/timesyncd.conf".text;
            assert n2p1.environment.etc."systemd/timesyncd.conf".replaceExisting;
            assert !(lib.hasInfix "diffie-hellman-group-exchange-sha256" rockSsh);
            assert rock.users.users.root.shell == "/bin/bash";
            assert rock.environment.etc."sudoers.d/homelab-admin".text == "bhyoo ALL=(ALL) NOPASSWD: ALL\n";
            assert n2p1.environment.etc."sudoers.d/homelab-admin".text == "bhyoo ALL=(ALL) NOPASSWD: ALL\n";
            assert rock.environment.etc."sudoers.d/homelab-admin".replaceExisting;
            assert n2p1.environment.etc."sudoers.d/homelab-admin".replaceExisting;
            assert n2p1.users.users.bhyoo.uid == 1000;
            assert lib.hasInfix "PermitRootLogin no" n2p1.environment.etc."ssh/sshd_config".text;
            assert n2p1.environment.etc."ssh/sshd_config".replaceExisting;
            assert !(builtins.hasAttr "ssh/sshd_config.d/90-homelab-hardening.conf" n2p1.environment.etc);
            assert n2p1.environment.etc."locale.conf".replaceExisting;
            assert n2p1.environment.etc."locale.gen".replaceExisting;
            assert n2p1.environment.etc.timezone.replaceExisting;
            assert n2p1.environment.etc.timezone.mode == "0644";
            assert n2p1.environment.etc."dpkg/dpkg.cfg.d/90-homelab-timezone".replaceExisting;
            assert n2p1.environment.etc."dpkg/dpkg.cfg.d/90-homelab-timezone".mode == "0644";
            assert
              n2p1.environment.etc."dpkg/dpkg.cfg.d/90-homelab-timezone".text
              == "pre-invoke=if [ -z \"\${DPKG_ROOT:-}\" ] && [ -e /usr/share/zoneinfo/Asia/Seoul ]; then ln -snf /usr/share/zoneinfo/Asia/Seoul /etc/localtime; fi\npost-invoke=if [ -z \"\${DPKG_ROOT:-}\" ]; then ln -snf ${toString n2p1.environment.etc.localtime.source} /etc/localtime && echo Asia/Seoul > /etc/timezone; fi\n";
            assert !(builtins.hasAttr "dpkg/dpkg.cfg.d/90-homelab-timezone" macmini.environment.etc);
            assert lib.hasInfix "nvme_fabrics"
              macmini.system-manager.preActivationAssertions.nvmeTcpDkms.script;
            assert lib.hasInfix "nvme_tcp" macmini.system-manager.preActivationAssertions.nvmeTcpDkms.script;
            assert n2p1.environment.etc."sysctl.d/99-kubernetes-network.conf".replaceExisting;
            assert n2p1.environment.etc."udev/rules.d/60-io-scheduler.rules".replaceExisting;
            assert
              n2p1.environment.etc."udev/rules.d/60-io-scheduler.rules".text
              == "ACTION==\"add|change\", KERNEL==\"mmcblk*\", ATTR{queue/scheduler}=\"none\"\n";
            assert rock.environment.etc."sysctl.d/99-memory.conf".replaceExisting;
            assert rock.environment.etc."modprobe.d/usb-autosuspend.conf".replaceExisting;
            assert lib.hasInfix "exec /usr/local/bin/k3s server" rock.systemd.services.homelab-k3s.script;
            assert
              !(lib.hasInfix "${topology.wg0.edgeNetwork} -d ${topology.wg0.edgeNetwork} -j ACCEPT" firewall);
            assert !(builtins.elem "acl" rock.homelab.distroPackages.present);
            assert lib.hasInfix "AuthorizedKeysFile .ssh/authorized_keys /etc/ssh/authorized_keys.d/%u"
              rock.environment.etc."ssh/sshd_config".text;
            assert lib.hasInfix "AuthorizedKeysFile .ssh/authorized_keys /etc/ssh/authorized_keys.d/%u"
              rockCommitSsh;
            assert lib.hasInfix "AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u"
              n2p1Commit.environment.etc."ssh/sshd_config".text;
            assert
              !(lib.hasInfix "AuthorizedKeysFile .ssh/authorized_keys"
                n2p1Commit.environment.etc."ssh/sshd_config".text
              );
            assert !(builtins.hasAttr "homelab-host-settings" rock.systemd.services);
            assert !(builtins.hasAttr "homelab-wireguard" rock.systemd.services);
            assert !(builtins.hasAttr "homelab-firewall" rock.systemd.services);
            assert !(builtins.hasAttr "homelab-runtime-tuning" rock.systemd.services);
            assert !(builtins.hasAttr "homelab-k3s-legacy-cleanup" rock.systemd.services);
            assert !(builtins.hasAttr "homelab-legacy-tuning-cleanup" rock.systemd.services);
            assert builtins.hasAttr "systemd/zram-generator.conf" rock.environment.etc;
            assert builtins.hasAttr "tmpfiles.d/60-homelab-runtime-tuning.conf" rock.environment.etc;
            assert builtins.elem "systemd-networkd.service" rock.systemd.services.homelab-k3s.after;
            assert builtins.elem "netfilter-persistent.service" rock.systemd.services.homelab-k3s.after;
            assert builtins.elem "netfilter-persistent.service" rock.systemd.services.homelab-k3s.requires;
            assert !(builtins.elem "netfilter-persistent.service" rock.systemd.services.homelab-k3s.wants);
            assert builtins.elem "dev-zram0.swap" rock.systemd.services.homelab-k3s.after;
            assert
              rock.systemd.services.homelab-k3s.serviceConfig.LoadCredentialEncrypted
              == [ "k3s-token:/var/lib/homelab-secrets/active/k3s-token.cred" ];
            assert
              lib.hasInfix "homelab-k3s-agent-token-bootstrap configure" rock.systemd.services.homelab-k3s.script
              && !(lib.hasInfix "homelab-k3s-agent-token-bootstrap" macmini.systemd.services.homelab-k3s.script);
            assert
              lib.count (line: lib.hasSuffix " k8s.backbone.homelab.bhyoo.com" line) (lib.splitString "\n" hosts)
              == 3;
            pkgs.runCommand "homelab-rendered-contracts" { } "touch $out";
          lifecycleFixtures =
            let
              baseNodes = {
                existing = {
                  lifecycle = "active";
                };
              };
              addedNodes = baseNodes // {
                new = {
                  lifecycle = "provisioning";
                };
              };
              changedNodes = baseNodes // {
                existing = {
                  lifecycle = "active";
                  lanAddress = "192.0.2.10";
                };
              };
              deletedNodes = baseNodes // {
                existing = {
                  lifecycle = "decommissioning";
                };
              };
              select = lifecycle: nodes: lib.filterAttrs (_: node: node.lifecycle == lifecycle) nodes;
              deployable = nodes: lib.filterAttrs (_: node: node.lifecycle != "decommissioning") nodes;
            in
            assert lib.attrNames (select "active" addedNodes) == [ "existing" ];
            assert lib.attrNames (select "provisioning" addedNodes) == [ "new" ];
            assert lib.attrNames (select "active" changedNodes) == [ "existing" ];
            assert lib.attrNames (select "decommissioning" deletedNodes) == [ "existing" ];
            assert lib.attrNames (deployable deletedNodes) == [ ];
            pkgs.runCommand "homelab-lifecycle-fixtures" { } "touch $out";
        in
        hostChecks
        // darwinChecks
        # Every declared node's DKMS package must still assemble from its pinned sources.
        // lib.filterAttrs (name: _: lib.hasPrefix "nvme-tcp-dkms-" name) self.packages.${system}
        // {
          argocd-app-yaml =
            pkgs.runCommand "homelab-argocd-app-yaml-check"
              {
                nativeBuildInputs = [ pkgs.yamllint ];
              }
              ''
                yamllint -d '{rules: {key-duplicates: enable}}' ${./argocd/apps}
                touch $out
              '';
          lifecycle-fixtures = lifecycleFixtures;
          topology =
            pkgs.runCommand "homelab-topology-check"
              {
                nativeBuildInputs = [ pkgs.python3 ];
              }
              ''
                HOMELAB_SOURCE_ROOT=${self} python3 ${./nix/scripts/check-topology.py}
                touch $out
              '';
          k3s-token-contracts =
            pkgs.runCommand "homelab-k3s-token-contracts"
              {
                nativeBuildInputs = [
                  pkgs.age
                  pkgs.bash
                  pkgs.coreutils
                  pkgs.gawk
                  pkgs.gnutar
                  pkgs.jq
                  pkgs.openssl
                  pkgs.python3
                  pkgs.sops
                  pkgs.yq-go
                ];
              }
              ''
                bash ${./nix/scripts/check-k3s-token} ${./nix/scripts/wireguard-secrets}
                python3 -B ${./nix/scripts}/check-k3s-agent-token-bootstrap.py
                touch $out
              '';
          migration-contracts =
            pkgs.runCommand "homelab-migration-contracts"
              {
                nativeBuildInputs = [
                  pkgs.ansible
                  pkgs.bash
                  pkgs.jq
                  (pkgs.python3.withPackages (pythonPackages: [ pythonPackages.jinja2 ]))
                ];
              }
              ''
                HOMELAB_REQUIRE_ANSIBLE_RENDER=1 HOMELAB_REQUIRE_JINJA_RENDER=1 HOMELAB_SOURCE_ROOT=${self} python3 ${./nix/scripts/check-migration.py}
                for script in \
                  ${./nix/scripts/adopt-host} \
                  ${./nix/scripts/decommission-host} \
                  ${./nix/scripts/edge-wireguard-secrets} \
                  ${./nix/scripts/homelab-host} \
                  ${./nix/scripts/issue-kubeconfig} \
                  ${./nix/scripts/k3s-handoff} \
                  ${./nix/scripts/provision-host} \
                  ${./nix/scripts/render-macbook-wireguard} \
                  ${./nix/scripts/nvme-tcp-dkms} \
                  ${./nix/pkgs/nvme-tcp-abi-check} \
                  ${./nix/scripts/rollout-peers} \
                  ${./nix/scripts/sync-wireguard-runtime} \
                  ${./nix/scripts/verify-cluster} \
                  ${./nix/scripts/wireguard-secrets}; do
                  bash -n "$script"
                done
                touch $out
              '';
        }
        // lib.optionalAttrs (system == "aarch64-linux") { rendered-contracts = renderedContracts; }
      );
      formatter = forAllSystems (system: (import nixpkgs { inherit system; }).nixfmt-tree);
    };
}
