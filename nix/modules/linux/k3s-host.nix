{
  config,
  lib,
  pkgs,
  name,
  hostConfig,
  topology,
  ...
}:
let
  enabled = hostConfig.k3sRole != null;
  firewallService =
    if hostConfig.packageBackend == "pacman" then
      "iptables.service"
    else
      "netfilter-persistent.service";
  server = hostConfig.k3sRole == "server";
  etcdMetricsFirewall = lib.optional (
    server && config.homelab.firewall.enable
  ) "homelab-etcd-metrics-firewall.service";
  agentTokenBootstrap = pkgs.writeTextFile {
    name = "homelab-k3s-agent-token-bootstrap";
    executable = true;
    destination = "/bin/homelab-k3s-agent-token-bootstrap";
    text =
      "#!${pkgs.python3}/bin/python3\n" + builtins.readFile ../../scripts/k3s-agent-token-bootstrap.py;
  };
  maskUnattendedUpgradesLogindDelay = builtins.elem name [
    "n2p1"
    "n2p2"
  ];
  shutdownPriorities = {
    workloads = 0;
    zfsCsi = 900000000;
    systemClusterCritical = 2000000000;
    systemNodeCritical = 2000001000;
  };
  shutdownGracePeriods = {
    # Ordinary pods currently request at most 30s. CNPG and Prometheus use
    # 600s/1800s and remain drain-only rather than imposing a 30-minute
    # machine-wide inhibitor on every node.
    workloads = 60;
    # ZFS CSI and system-node-critical CSI pods request 30s and have preStop
    # or volume-unmount work, so their phases retain a 15s cleanup margin.
    zfsCsi = 45;
    systemClusterCritical = 30;
    systemNodeCritical = 45;
  };
  shutdownGracePeriodTotalSeconds =
    shutdownGracePeriods.workloads
    + shutdownGracePeriods.zfsCsi
    + shutdownGracePeriods.systemClusterCritical
    + shutdownGracePeriods.systemNodeCritical;
  shutdownInhibitMarginSeconds = 15;
  shutdownInhibitDelaySeconds = shutdownGracePeriodTotalSeconds + shutdownInhibitMarginSeconds;
  wg0Address = topology.wg0.nodes.${name}.address or null;
  strip = address: if address == null then null else builtins.head (lib.splitString "/" address);
  tokenPath = config.homelab.k3s.tokenPath;
  manageRules = config.homelab.firewall.manageRules;
  firewallReconcile = pkgs.writeShellScript "homelab-k3s-firewall-reconcile" (
    if manageRules then
      ''
        set -u
        if test -e /run/homelab-k3s-firewall-reconcile.defer; then
          exit 0
        fi
        exec 9>/run/homelab-k3s-firewall-reconcile.lock
        ${pkgs.util-linux}/bin/flock -n 9 || exit 0
        iptables=${pkgs.iptables}/bin/iptables
        awk=${pkgs.gawk}/bin/awk
        sort=${pkgs.coreutils}/bin/sort
        sleep=${pkgs.coreutils}/bin/sleep
        cilium_ready() {
          "$iptables" -S INPUT | "$awk" '/-j CILIUM_INPUT$/ || /-j KUBE-FIREWALL$/ { found = 1 } END { exit !found }' \
            && "$iptables" -S FORWARD | "$awk" '/-j CILIUM_FORWARD$/ { found = 1 } END { exit !found }'
        }
        firewall_ordered() {
          "$iptables" -S INPUT | "$awk" '
            /-j CILIUM_INPUT$/ || /-j KUBE-FIREWALL$/ { native = NR }
            /-j HOMELAB_INPUT$/ { homelab = NR; count++ }
            END { exit !(native && homelab > native && count == 1) }
          ' \
            && "$iptables" -S FORWARD | "$awk" '
              /-j CILIUM_FORWARD$/ { native = NR }
              /-j HOMELAB_FORWARD$/ { homelab = NR; count++ }
              END { exit !(native && homelab > native && count == 1) }
            '
        }
        place_jump() {
          local chain=$1 target=$2 position=$3 keep=$3
          "$iptables" --wait -I "$chain" "$position" -j "$target"
          for index in $("$iptables" -S "$chain" | "$awk" -v target="$target" 'NR > 1 && $(NF - 1) == "-j" && $NF == target { print NR - 1 }' | "$sort" -rn); do
            if test "$index" -eq "$keep"; then continue; fi
            "$iptables" --wait -D "$chain" "$index"
            if test "$index" -lt "$keep"; then keep=$((keep - 1)); fi
          done
        }
        attempt=0
        stable=0
        while test "$attempt" -lt 90 && test "$stable" -lt 3; do
          if firewall_ordered; then
            stable=$((stable + 1))
          elif cilium_ready; then
            stable=0
            input_position=$("$iptables" -S INPUT | "$awk" '/-j CILIUM_INPUT$/ || /-j KUBE-FIREWALL$/ { position = NR } END { print position }')
            forward_position=$("$iptables" -S FORWARD | "$awk" '/-j CILIUM_FORWARD$/ { position = NR } END { print position }')
            place_jump INPUT HOMELAB_INPUT "$input_position"
            place_jump FORWARD HOMELAB_FORWARD "$forward_position"
          else
            stable=0
          fi
          attempt=$((attempt + 1))
          "$sleep" 2
        done
        if test "$stable" -lt 3; then
          echo "Cilium and HOMELAB firewall ordering did not stabilize after K3s start" >&2
          exit 1
        fi
      ''
    else
      ''
        exit 0
      ''
  );
  yamlList = values: lib.concatMapStringsSep "\n" (value: "  - ${value}") values;
  # kube-reserved only lowers Allocatable (enforceNodeAllocatable stays `pods`,
  # no cgroup cap); K3s server RSS is held near GOMEMLIMIT (measured max +6%).
  # eviction-hard replaces kubelet's defaults, so the 5% disk thresholds repeat.
  kubeReservedMemory = lib.replaceStrings [ "GiB" "MiB" ] [ "Gi" "Mi" ] config.homelab.k3s.goMemLimit;
  # ServiceAccount token issuers. The first one signs new tokens; every one
  # listed is accepted. The public issuer serves its discovery document and
  # JWKS from the static origin managed by the SaaS bootstrap so AWS can
  # trust ServiceAccount tokens (web identity) instead of a static
  # access key. The in-cluster default stays listed so tokens issued under it
  # remain valid; K3s keeps api-audiences at the in-cluster URL and `k3s`.
  publicServiceAccountIssuer = "https://k8s-oidc-backbone.bhyoo.com";
  serviceAccountIssuers = [
    publicServiceAccountIssuer
    "https://kubernetes.default.svc.cluster.local"
  ];
  serverConfig =
    if server then
      ''
        server: ${hostConfig.k3sServer}
        node-ip: ${hostConfig.lanAddress}
        token-file: ${tokenPath}
        etcd-expose-metrics: true
        flannel-backend: none
        disable-network-policy: true
        disable-kube-proxy: true
        disable-helm-controller: true
        # local-storage: PVCs use pillar-csi (default StorageClass ssd-ha).
        disable:
          - traefik
          - servicelb
          - local-storage
        advertise-address: ${hostConfig.lanAddress}
        node-external-ip: ${strip wg0Address}
        secrets-encryption: true
        # Metadata never includes Secret/token request or response bodies.
        # Bound each control plane to 80 MiB of audit files (active + 3 backups).
        kube-apiserver-arg:
          - audit-policy-file=/etc/homelab/k3s-audit-policy.yaml
          - audit-log-path=/var/log/k3s/audit.log
          - audit-log-maxage=7
          - audit-log-maxbackup=3
          - audit-log-maxsize=20
          - audit-log-compress=true
          - audit-log-mode=batch
        ${lib.concatMapStringsSep "\n" (issuer: "  - service-account-issuer=${issuer}") serviceAccountIssuers}
          - service-account-jwks-uri=${publicServiceAccountIssuer}/openid/v1/jwks
        tls-san:
          - ${strip wg0Address}
          - ${hostConfig.wireguardEndpointHost}
          - k8s.backbone.homelab.bhyoo.com
        kubelet-arg:
          - image-gc-high-threshold=60
          - image-gc-low-threshold=40
          - feature-gates=ImageVolume=true
          - feature-gates=NodeSwap=true
          - kube-reserved=memory=${kubeReservedMemory}
          - eviction-hard=memory.available<100Mi,nodefs.available<5%,imagefs.available<5%
        # PodGC deletes finished Pods above this count, evicted then oldest first
        # (default 12500 never fires here). 20 keeps the 14-day Job Pod peak (14)
        # and still clears Pods left by node shutdowns and evictions (peak 468).
        kube-controller-manager-arg:
          - terminated-pod-gc-threshold=20
      ''
    else
      ''
        server: ${hostConfig.k3sServer}
        node-ip: ${hostConfig.lanAddress}
        token-file: ${tokenPath}
        node-external-ip: ${strip wg0Address}
        kubelet-arg:
          - image-gc-high-threshold=60
          - image-gc-low-threshold=40
          - feature-gates=ImageVolume=true
          - feature-gates=NodeSwap=true
      '';
in
{
  options.homelab.k3s.tokenPath = lib.mkOption {
    type = lib.types.str;
    default = "/run/credentials/homelab-k3s.service/k3s-token";
    description = "Machine-encrypted K3s token loaded by systemd for the daemon.";
  };

  options.homelab.k3s.goMemLimit = lib.mkOption {
    type = lib.types.strMatching "[0-9]+(GiB|MiB)";
    default = "2GiB";
    description = "Go runtime soft memory limit (GOMEMLIMIT) for the K3s server process; also sets the server kubelet's kube-reserved memory so the scheduler does not hand the K3s server's memory to pods.";
  };

  config = lib.mkIf enabled {
    environment.systemPackages = lib.optional server agentTokenBootstrap;
    environment.etc = {
      "rancher/k3s/config.yaml" = {
        text =
          serverConfig
          + lib.optionalString (
            hostConfig.k3sLabels != [ ]
          ) "\nnode-label:\n${yamlList hostConfig.k3sLabels}\n";
        replaceExisting = true;
        mode = "0600";
      };
      "homelab/k3s-audit-policy.yaml" = lib.mkIf server {
        text = ''
          apiVersion: audit.k8s.io/v1
          kind: Policy
          omitStages:
            - RequestReceived
          omitManagedFields: true
          rules:
            - level: None
              nonResourceURLs:
                - /healthz*
                - /livez*
                - /readyz*
                - /metrics
            - level: Metadata
        '';
        replaceExisting = true;
        mode = "0600";
      };
      "homelab/kubelet/10-graceful-node-shutdown.conf" = {
        text = ''
          apiVersion: kubelet.config.k8s.io/v1beta1
          kind: KubeletConfiguration
          shutdownGracePeriodByPodPriority:
            - priority: ${toString shutdownPriorities.workloads}
              shutdownGracePeriodSeconds: ${toString shutdownGracePeriods.workloads}
            - priority: ${toString shutdownPriorities.zfsCsi}
              shutdownGracePeriodSeconds: ${toString shutdownGracePeriods.zfsCsi}
            - priority: ${toString shutdownPriorities.systemClusterCritical}
              shutdownGracePeriodSeconds: ${toString shutdownGracePeriods.systemClusterCritical}
            - priority: ${toString shutdownPriorities.systemNodeCritical}
              shutdownGracePeriodSeconds: ${toString shutdownGracePeriods.systemNodeCritical}
        '';
        replaceExisting = true;
        mode = "0644";
      };
      "systemd/logind.conf.d/zz-kubelet-graceful-shutdown.conf" = {
        text = ''
          [Login]
          InhibitDelayMaxSec=${toString shutdownInhibitDelaySeconds}s
        '';
        replaceExisting = true;
        mode = "0644";
      };
    }
    // lib.optionalAttrs maskUnattendedUpgradesLogindDelay {
      "systemd/logind.conf.d/unattended-upgrades-logind-maxdelay.conf" = {
        source = "/dev/null";
        replaceExisting = true;
      };
    };
    systemd.tmpfiles.rules = [
      # The retired xanmanning.k3s role (before v3.6.2) applied decimal 755,
      # leaving these world-writable (1363). k3s runs config.yaml.d as root.
      # `z` fixes existing directories without creating them.
      "z /etc/rancher 0755 root root -"
      "z /etc/rancher/k3s/config.yaml.d 0755 root root -"
      "d /var/lib/rancher/k3s/agent/etc/kubelet.conf.d 0755 root root -"
      "L+ /var/lib/rancher/k3s/agent/etc/kubelet.conf.d/10-graceful-node-shutdown.conf - - - - /etc/homelab/kubelet/10-graceful-node-shutdown.conf"
    ] ++ lib.optional server "d /var/log/k3s 0700 root root -";
    system-manager.preActivationAssertions.kubeletGracefulShutdownPath = {
      enable = true;
      script = ''
        path=/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/10-graceful-node-shutdown.conf
        test ! -e "$path" && test ! -L "$path" && exit 0
        test "$(readlink "$path" 2>/dev/null || true)" = /etc/homelab/kubelet/10-graceful-node-shutdown.conf && exit 0
        echo "$path already exists and is not managed by system-manager" >&2
        exit 1
      '';
    };
    systemd.services.homelab-k3s = {
      # The etcd LAN listener must not start without its ingress restriction.
      # Agents don't expose this listener.
      description = "Run K3s ${if server then "server" else "agent"}";
      wantedBy = [ "multi-user.target" ];
      requires = [ firewallService ] ++ etcdMetricsFirewall;
      after = [
        "network-online.target"
        "systemd-networkd.service"
        firewallService
      ]
      ++ etcdMetricsFirewall
      ++ lib.optionals config.homelab.zram [ "dev-zram0.swap" ];
      wants = [
        "network-online.target"
      ]
      ++ lib.optionals config.homelab.zram [ "dev-zram0.swap" ];
      path = [
        pkgs.coreutils
        pkgs.systemd
        pkgs.kmod
        pkgs.iptables
        pkgs.iproute2
        pkgs.util-linux
        pkgs.ethtool
      ];
      script = ''
        set -eu
        test -x /usr/local/bin/k3s
        runtime_config=/run/rancher/k3s-managed/config.yaml
        install -m 0600 /etc/rancher/k3s/config.yaml "$runtime_config"
        test -s ${lib.escapeShellArg tokenPath}
        for unit in k3s.service k3s-agent.service; do
          test "$(systemctl is-active "$unit" 2>/dev/null || true)" != active || {
            echo "$unit is still active; stop and disable the legacy K3s unit before activation" >&2
            exit 1
          }
        done
        ${lib.optionalString server "${agentTokenBootstrap}/bin/homelab-k3s-agent-token-bootstrap configure"}
        exec /usr/local/bin/k3s ${if server then "server" else "agent"} --config "$runtime_config"
      '';
      serviceConfig = {
        Type = "exec";
        ExecStartPre = [
          "-${pkgs.kmod}/bin/modprobe br_netfilter"
          "-${pkgs.kmod}/bin/modprobe overlay"
        ];
        ExecStartPost = "-${firewallReconcile}";
        Restart = "always";
        RestartSec = "5s";
        KillMode = "process";
        Delegate = true;
        LimitNOFILE = 1048576;
        LimitNPROC = "infinity";
        LimitCORE = "infinity";
        TasksMax = "infinity";
        TimeoutStartSec = 0;
        RuntimeDirectory = "rancher/k3s-managed";
        RuntimeDirectoryMode = "0700";
        LoadCredentialEncrypted = [
          "k3s-token:/var/lib/homelab-secrets/active/k3s-token.cred"
        ];
      };
      environment = lib.optionalAttrs server { GOMEMLIMIT = config.homelab.k3s.goMemLimit; };
    };
  };
}
