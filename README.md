# Homelab GitOps and host management

Kubernetes desired state는 Argo CD가, Linux 호스트는 `system-manager`, macOS 호스트는 `nix-darwin`이 관리한다. 호스트와 WireGuard 권위 데이터는 `nix/lib/topology.nix`에 있으며 private key와 PSK는 Git/Nix store에 평문으로 저장하지 않는다.

## Active topology

```bash
nix run .#homelab-host -- inventory
```

- Linux: `n2p1`, `n2p2`, `rpi4`, `rpi5`, `rock5bp`, `macmini`
- macOS: `bhyoo-macbook-pro`
- `wg0`: 7-node full mesh 21개와 rpi5를 통하는 `/32` edge link 14개
- 전체 required link: 35개. `linkId`는 immutable하다.
- MacBook이 한쪽 endpoint인 6개 link와 edge link는 `managed=false`다. 저장소가 양쪽 Linux bundle을 모두 소유하는 link만 PSK 생성·회전 대상이다.

## Secret model

WireGuard ciphertext는 `nix/secrets/wireguard/hosts/<nodeId>.sops.yaml`에 둔다. 각 bundle은 해당 node의 host-local age identity, 공통 online operator identity, 공통 offline recovery identity에 암호화한다. K3s 토큰 분리 후 server bundle에는 server token과 agent token을, agent bundle에는 agent token만 저장한다. 기존 번들은 [토큰 분리 절차](nix/secrets/README)에 따라 전환한다. `REPLACE_WITH_*` recipient는 배포를 의도적으로 막는 placeholder다.
이 저장소의 secret app은 `SOPS_AGE_KEY_FILE`이 없으면 `${XDG_CONFIG_HOME:-$HOME/.config}/sops/age/keys.txt`를 online operator identity 경로로 사용한다. 다른 위치를 쓰려면 `HOMELAB_OPERATOR_AGE_KEY_FILE` 또는 `SOPS_AGE_KEY_FILE`을 명시한다.
아래 `copy-k3s-token` 예제는 토큰 분리를 마친 서버를 사용한다.

```bash
nix run .#bootstrap-host -- n2p1
nix run .#bootstrap-age-identity -- n2p1
nix run .#import-wireguard-host -- n2p1
nix run .#import-wireguard-host -- n2p1 --write
nix run .#gen-psk -- --link wg0-n2p1-n2p2 --check
nix run .#gen-psk -- --link wg0-n2p1-n2p2 --write
nix run .#copy-k3s-token -- --from rock5bp --to n2p1 --write
nix run .#stage-secrets -- n2p1
nix run .#rotate-psk -- --link wg0-n2p1-n2p2
```
`bootstrap-host`는 기존 SSH identity로 접속하며, 비-root host에서는 현재 sudo 암호를 TTY로 한 번 요구해 `/etc/sudoers.d/homelab-admin`을 검증·설치한다. 이후 migration command는 `sudo -n`만 사용하고 암호 prompt가 발생하면 실패한다.
복호화 workspace와 machine-bound credential staging tree는 Linux에서는 runtime tmpfs를 우선 사용하고, `/dev/shm`이 없는 macOS에서는 권한이 제한된 `${TMPDIR:-/tmp}` workspace를 사용한 뒤 trap으로 즉시 제거한다. 원격 host는 generation을 검증한 뒤 `systemd-creds encrypt --with-key=host`로 `/var/lib/homelab-secrets/generations/<generation>/*.cred`를 만들고 `active`/`previous` symlink를 원자 교체한다. systemd는 unit별 `LoadCredentialEncrypted=`로 `/run/credentials/<unit>/`에 plaintext를 제공한다. K3s server의 agent password는 검증된 분리 단계 이후에만 해당 서비스의 `/run` 디렉터리에서 사용한다. Migration receipt는 Git revision, secret generation, 등록된 system-manager store path를 함께 고정한다.

## Migration progress

2026-09-02 기준 Linux host migration 진행 상태:

- Nix 관리 완료: `n2p1`, `n2p2`, `rpi4`, `rock5bp`, `macmini`, `rpi5`
- Ansible host 관리 잔여: 없음
- `macmini` host migration 완료(2026-08-31): revision `17d97f8e32142e876b82d7c8634fb212947bfafa`에서 bootstrap, host-local age identity와 encrypted WireGuard bundle import, native aarch64 generation build/register, `prepare -> activate -> reboot -> reboot-verify -> commit` terminal receipt를 완료해 `[nix_managed]`로 전환했다. 이어 2026-09-02 revision `92e2ea352760b41854cde46e92c66d501b06b2e9`에서 K3s agent 역할과 encrypted join token을 Nix desired state에 추가하고 동일한 guarded sequence로 재배포했다. 첫 activation의 DNS-over-TLS 검증 불일치와 신규 worker rollback의 stale Cilium state 문제는 watchdog rollback으로 안전하게 복구한 뒤 계약과 구현을 수정해 재검증했다. 최종 commit 후 `macmini` node는 K3s `v1.36.3+k3s1` Ready 상태이며 Cilium, Cilium Envoy, democratic-csi iSCSI node plugin, shared node exporter workload가 정상 실행 중이다. systemd-networkd/resolved/sshd, native `iptables.service`, `homelab-k3s.service`, `wg0` 6개 peer도 검증했고 rollback timer는 disarm했다. 따라서 host plane과 K3s agent service는 Nix가 소유하며 Kubernetes workload와 CNI lifecycle은 기존 cluster controller가 소유한다.
- `rpi5` migration 완료(2026-09-01): revision `778c4c5447c1a60417ad97b033a8569fbcd2e8ff`에서 K3s server와 `wg0` edge gateway를 guarded `prepare -> activate -> reboot -> reboot-verify -> commit` 순서로 전환했다. 첫 activation은 WireGuard persistent keepalive 검증 파서 오류를 감지했고 watchdog가 legacy K3s와 network 상태를 자동 복구했다. 파서를 수정한 뒤 재실행한 전체 sequence는 성공했다. 재부팅 후 `verify-host`와 `verify-legacy-cleanup`이 통과했고 backbone node와 workload가 Ready 상태임을 확인했다. Migration 전후 storage inventory도 12개 PV, 12개 PVC, 10개 consumer pod, 12개 attached VolumeAttachment, 5개 iSCSI session으로 동일했다. `wg0`는 20개 peer와 최근 handshake를 유지했고 rollback artifact와 timer는 commit 후 제거됐다. 따라서 `rpi5`는 `[nix_managed]`에 속하며 `[ansible_managed]`에는 host가 남아 있지 않다.
- `rock5bp`는 host plane만 Nix가 관리한다. `[nas]` 역할과 ZFS, Samba/NFS, storage cron/listener, native NAS firewall은 기존 외부 관리 경계에 남긴다.
- `rock5bp` migration 전후 live 검증에서 NAS baseline, ZFS pool health, democratic-csi PV/PVC binding, VolumeAttachment, iSCSI session이 모두 일치했다. Production restore는 필요하지 않았고, 2026-08-31에 migration 전용 off-host ZFS stream backup 약 226 GiB와 `pre-nix-migration-20260827T091229Z` snapshot/hold를 제거했다. 삭제 후 보존된 manifest를 기준으로 별도 read-only completeness audit을 수행해 17개 zvol stream을 live PV/PVC 및 kubelet mount 또는 VolumeAttachment/iSCSI session에 일대일 대응했고, root stream의 17개 child dataset도 모두 확인했다(18/18 PASS). 삭제 경로와 receipt-pinned recovery/baseline/storage inventory 및 NAS evidence 경로의 disjointness도 검증했다.
- 각 host는 `prepare -> activate -> reboot -> reboot-verify -> commit`이 terminal receipt로 끝나고 live verification이 통과한 뒤에만 `[ansible_managed]`에서 `[nix_managed]`로 옮긴다.

## Linux package ownership

Linux 호스트의 전역 패키지는 한 관리자가 소유한다. 커널·DKMS·systemd/udev/initramfs 통합, bootstrap·복구, 호스트 네트워크·스토리지 도구는 apt 또는 pacman이 관리한다. 현재 공통 OS 패키지는 `curl`, `vim`, `wireguard-tools`, `nvme-cli`, `iptables`다. 배포판과 독립적인 사용자 공간 도구인 `age`, `htop`, `jq`, `kubectl`, Helm, `sops`는 Nix `environment.systemPackages`가 관리한다.
`bootstrap-host`는 Nix `age-keygen`이 아직 없을 때만 OS `age`를 임시 설치한다. 일반 호스트는 commit 단계에서 이 bootstrap 패키지를 제거한다. `preserveNasState=true`인 `rock5bp`는 package reconciliation이 읽기 전용이므로, Nix generation 활성화 후 OS `age`를 별도 유지보수로 제거한다.

Nix와 distro 전역 패키지 목록에 같은 이름을 선언하면 module evaluation이 실패한다. Nix app이나 systemd service의 `runtimeInputs`는 해당 프로그램의 `/nix/store` closure에만 고정되므로 전역 소유권 중복으로 보지 않는다. `rock5bp`의 `preserveNasState=true` 계약에서는 distro package reconciliation이 계속 읽기 전용이다.

### NVMe/TCP DKMS

vendor 커널에 없는 NVMe/TCP 모듈(`rpi4`, `rpi5`, `macmini`는 `nvme-fabrics`/`nvme-tcp`, `rock5bp`는 `nvmet-tcp`)은 Nix가 node별로 만든 DKMS 패키지로 설치한다. 선언은 `nix/lib/nvme-tcp-dkms.json`에 있다. 패키지는 같은 stable series(`baseline`의 major.minor) 커널이면 자동으로 DKMS 빌드되며, 빌드 직후 `nvme-tcp-abi-check`가 패키지의 private NVMe 헤더가 대상 커널과 ABI가 같은지 확인하고 다르면 빌드를 실패시킨다(MODVERSIONS 커널은 export 심볼 CRC 비교, CRC가 없는 커널(macmini)은 vmlinux BTF와 struct/enum 비교). 확인할 수 없거나 series가 바뀌면 실패하므로 `select`/`install`로 갱신한다. 공유 헤더는 node 커널의 upstream release(`baseline`)에서, transport 소스(`tcp.c`, `fabrics.c`)만 같은 stable series에서 node 커널과 컴파일·링크되는 가장 새 release(`transport`)에서 가져온다. node에서 DKMS가 빌드할 때 네트워크를 쓰지 않는다.

```bash
nix run .#nvme-tcp-dkms -- select rpi5   # node에서 후보를 scratch 빌드하고 선언을 갱신, 결과를 commit
nix run .#nvme-tcp-dkms -- install rpi5  # Nix로 deb/pkg.tar.zst를 빌드해 apt/pacman으로 설치
```

`reconcile-distro-packages`는 선언된 일반 host에 이 패키지를 설치하고, `rock5bp`에서는 설치하지 않으므로 `install`을 명시적으로 실행한다. `install`은 배포판 hook이 빠뜨린 커널(Debian은 실행 중·최신 커널만 빌드)까지 선언된 series의 headers가 설치된 모든 커널에 DKMS 빌드를 수행한다. NVMe core(`CONFIG_NVME_CORE`, target은 `CONFIG_NVME_TARGET`)가 없는 커널(예: `rock5bp`의 vendor 6.1.84-8 rescue 커널)은 `BUILD_EXCLUSIVE_CONFIG`로 제외한다. 설치한 모듈은 재부팅하거나 모듈을 다시 load해야 적용된다. 재부팅 전 새 stable series 커널·headers가 먼저 설치된 경우에도 기존 모듈이 `/sys/module`에 이미 올라와 있으면 `select`가 최신 headers 커널 기준으로 선언을 갱신하고 `install` 및 pre-activation assertion이 차기 부팅 커널의 DKMS 설치 여부를 검증한다.

선택 필드 `patches`는 `nix/pkgs/nvme-tcp-dkms-patches/<name>.patch`의 local backport를 나열한다(없으면 빈 목록). 패키지 빌드 때 transport 소스 위에 순서대로 적용하며, patch가 하나라도 적용되지 않으면 Nix 빌드가 실패한다. patch가 있으면 DKMS `version`에 patch 내용 hash인 `+p<hash>` 표시가 붙으므로(예: `6.1.186+6.1.84+p1a2b3c4d`) patch 집합이 바뀌면 source tree 버전도 바뀐다. 적용한 patch 이름은 `SOURCE_SELECTION`의 `patches=` 줄에 기록된다.

`rock5bp`의 vendor 6.1.84 `nvmet-tcp`에 남아 있는 allocation failure crash(upstream `5572a55a6f830ee3f3a994b6b962a5c327d28cb3`, nvmet-tcp: fix kernel crash if commands allocation fails)는 transport 소스(6.1.186)에 이미 포함되어 있으므로 이 fix에는 별도 patch가 필요 없다. 그러나 이 fix는 crash만 막을 뿐 queue command 배열의 order-6 `kcalloc` 실패(단편화된 메모리에서 `NVME_SC_INTERNAL`로 connect 실패, #359)는 그대로이므로, `rock5bp`는 `patches`로 upstream `5c8d134f0155`(nvmet-tcp: use kvcalloc for commands array) backport를 적용한다. 이 commit은 mainline v6.19에서 처음 들어갔고 어떤 stable branch에도 backport되지 않았으므로 transport release를 올려도 대체되지 않는다. 이미 설치된 module은 새 패키지를 `install`하고 다시 load하기 전까지 기존 상태 그대로다.

같은 이유로 `rock5bp`는 mainline v6.19까지 `drivers/nvme/target/tcp.c`에 들어갔지만 6.1 stable에는 없는 fix 중, 6.1.186 코드에 버그가 실제로 있고 transport 파일만으로 적용되는 것도 backport한다: `44aef3b85075`/`6fe240bc0d97`(modparam 값 검증), `bbacf79201a1`(softirq에서도 잡히는 `state_lock`을 `spin_lock_bh`로), `07a29b134ce8`(`install_queue()`의 `flush_workqueue` 순환 lock 제거), `2fa8961d3a6a`(`listen_data_ready()` hang). 나머지 미backport commit은 새 core·network API가 필요하거나 TLS·secure concat처럼 6.1.186에 없는 코드를 고치는 것이라 적용하지 않는다.

### Agent Builder DRM 장치

`agent-builder` 네임스페이스 `bulgasaribot-worker` Pod의 `dockerd` 작업(예: Krema E2E harness의 KWin)은 `rock5bp` node에 이미 있는 native DRM 장치 한 쌍 `/dev/dri/card0`·`/dev/dri/renderD128`(`rockchip-drm`)만 받는다. 렌더링은 Mesa CPU rasterizer(llvmpipe)가 맡는다. 따라서 이 그래픽 전달에는 host 커널 module, 배포판 패키지, Nix 선언이나 activation 변경이 필요 없다. 장치 전달 방식과 authz 정책은 [Agent Platform 문서](docs/issue-agent-platform.md)에 있다.

dockerd 방화벽: Docker 29.4의 nftables firewall backend는 kernel FIB expression을 쓴다. `rock5bp`의 vendor 커널 `6.1.84-999-rk2410`은 `# CONFIG_NFT_FIB_IPV4 is not set`이라 `nft_fib_ipv4`·`nft_fib_inet` module이 없고, 이 backend로는 dockerd가 시작에 실패했다. 그래서 dockerd는 `--firewall-backend=iptables`로 실행하며, base 이미지의 iptables-nft(`nf_tables`)가 규칙을 적용한다. default bridge와 NAT, IPv4 forwarding은 Docker가 Pod network namespace 안에서만 관리하므로 host 커널 module, 커널 교체, host 방화벽, forwarding sysctl, Nix 선언은 바꾸지 않는다.

## Linux migration

일반 activation은 다음 다섯 단계다. K3s version과 rolling upgrade는 기존 Rancher `system-upgrade-controller`, `server-plan`, `agent-plan`, `backbone-k3s-upgrade` Application이 계속 소유한다. Host migration 중에는 Plan version을 변경하거나 별도 rollout을 시작하지 않는다.

1. `prepare`: clean/pushed Git revision을 대상 Linux host가 native architecture로 build/register하고, 필수 distro package reconciliation, iptables-nft backend preflight, baseline/recovery archive, secret staging, legacy K3s preflight를 완료한다. macOS operator는 Linux generation을 로컬에서 build하지 않는다.
2. `activate`: runtime firewall snapshot과 recovery archive를 `/var/lib/homelab-host-rollback/current`에 복제하고 15분 rollback timer를 arm한 뒤, server datastore cold backup과 `prepare`가 등록한 정확한 system-manager generation activation을 수행한다. Rollback이 아직 시작되지 않았다면 이 timer는 reboot 후에도 다시 시작된다. Armed 상태의 내부 runtime verification은 timer를 먼저 15분으로 rearm한 뒤 시작하며, 검증 완료 후 다음 operator 승인 대기 전에 다시 rearm한다.
3. `reboot`: 완료된 watchdog rollback을 local receipt에 먼저 동기화한 뒤 `activated` 또는 retry 가능한 `rebooting` phase를 확인한다. 그 다음 remote receipt/state/secret/store path/boot ID를 읽기 전에 timer를 15분으로 rearm한다. 최초 요청이면 현재 kernel boot ID를 receipt에 보존해 phase를 `rebooting`으로 기록한 뒤 non-blocking reboot를 요청한다. Watchdog rollback이 시작됐거나 완료돼 rearm이 실패하면 즉시 한 번 더 동기화해 completed rollback을 `rolled-back`으로 기록한다. Reboot 요청이 실패하고 boot ID가 그대로면 같은 `reboot` command가 다시 command-entry synchronization/rearm 후 요청을 재시도하며, boot ID가 이미 바뀌었으면 timer만 갱신된 상태로 재부팅하지 않고 `reboot-verify`를 요구한다.
4. `reboot-verify`: host가 다시 연결되면 완료된 watchdog rollback을 local receipt에 먼저 동기화하고 receipt가 `rebooting`인지 확인한 뒤, 다른 remote receipt/boot 검증보다 먼저 rollback timer를 15분으로 rearm한다. Rearm이 deadline과 경합해 실패하면 즉시 다시 동기화하고 검증을 중단한다. 그 뒤 remote receipt 조건과 pre-reboot boot ID를 검증하고 현재 boot ID가 달라졌는지 확인한다. 새 SSH session과 runtime contract 검증도 내부 armed verification entrypoint가 다시 rearm한 뒤 최대 12분 동안 수행한다. 검증이 성공하면 timer를 disarm하고, timeout이나 실패 시에는 즉시 restore를 시도한다. SSH session이 중간에 끊겨도 아직 시작하지 않은 rollback은 timer가 실행하며, 이미 시작한 rollback은 systemd service가 계속 수행한다. recovery archive/service는 `commit` 완료 전까지 유지한다.
5. `commit`: 대상 host가 commit generation을 native build/register한 뒤 persistent timer를 arm하고 destructive activation과 legacy systemd unit/drop-in/tuning wrapper/distro package 제거를 수행한다. 각 armed runtime verification은 시작 전에 timer를 다시 갱신한다. 검증된 terminal receipt를 local receipt directory에 먼저 stage한 뒤 최종 `accept`가 cleanup 전에 다시 rearm하며, `accept` 성공 후 atomic rename으로 receipt를 공개한다. Rancher upgrade가 사용하는 `/usr/local/bin/k3s` install layout은 유지하며, 전체 검증과 `accept`가 성공한 경우에만 rollback artifact와 timer를 삭제한다.

`rock5bp`의 NAS 표시는 이 host가 제공하는 device role을 설명하며, migration 전에 전체 pool을 별도로 backup해야 한다는 뜻이 아니다. `preserveNasState=true`는 ZFS pool/dataset/zvol과 data, Samba/NFS, 관련 configuration과 users, storage service ownership을 `system-manager` 전환 범위 밖에 둔다. 보존 정책을 평가하지 못하면 migration은 fail-closed한다.

`prepare`는 NAS baseline을 읽기 전용으로 기록한다. ZFS는 `zpool status -v`, `zpool get -H guid`, `zfs list -Hp -t filesystem,volume -o name,type,mountpoint,volsize` 결과를 기록한다. `zpool status -v`의 scrub/resilver `scan:` block은 진행률·속도·ETA가 바뀌므로 equality manifest에서 제외하지만 다음 labeled section부터 다시 기록해 pool state/status/action/see, remove/checkpoint, device topology, READ/WRITE/CKSUM error counters, 최종 `errors:` 결과는 유지한다. `volsize`는 zvol shrink를 검출하지만 live `used`/free capacity는 제외한다. Samba effective configuration은 `testparm -s`로 기록한다. 그 밖에 Samba/NFS/firewall/cron 파일의 hash와 stable stat(type/mode/uid/gid, regular-file size), storage service 상태, NAS listener를 `.host-state/baselines/rock5bp-nas-<timestamp>/`에 기록하고 그대로 exact-match한다. Baseline, lifecycle gate, rollback verification은 NAS state writer를 실행하지 않는다.

```bash
nix run .#adopt-host -- n2p1
nix run .#deploy -- n2p1
nix run .#homelab-host -- activate n2p1
nix run .#homelab-host -- reboot n2p1
nix run .#homelab-host -- reboot-verify n2p1
nix run .#homelab-host -- commit n2p1
nix run .#homelab-host -- verify-host n2p1
nix run .#homelab-host -- verify-legacy-cleanup n2p1
```

`rock5bp`도 one-step `reconcile` 대신 표준 guarded lifecycle을 사용한다. 먼저 host age identity와 live WireGuard/K3s identity를 host bundle로 import하고, 생성된 ciphertext를 서명한 commit으로 push한다. `reconcile-distro-packages`는 이 NAS host에서 read-only prerequisite check로 동작하므로 missing package가 있으면 host에서 명시적으로 설치한 뒤 다시 실행한다. `deploy`가 `prepare`를 실행하며, 다음 순서로 migration한다.

```bash
nix run .#bootstrap-age-identity -- rock5bp
nix run .#import-wireguard-host -- rock5bp
nix run .#import-wireguard-host -- rock5bp --write
# commit and push nix/secrets/wireguard/hosts/node-rock5bp.sops.yaml
nix run .#reconcile-distro-packages -- rock5bp
nix run .#adopt-host -- rock5bp
nix run .#deploy -- rock5bp
nix run .#homelab-host -- activate rock5bp
nix run .#homelab-host -- reboot rock5bp
nix run .#homelab-host -- reboot-verify rock5bp
nix run .#homelab-host -- commit rock5bp
```

`activate`, `reboot-verify`, `commit`은 성공 상태를 기록하기 전에 host verification과 NAS baseline 비교를 다시 실행하며, `preserveNasState` ownership boundary를 확인할 수 있을 때만 다음 phase를 기록한다.

권장 순서: `n2p1` → `n2p2` → `rpi4` → `rock5bp` → `macmini` → `rpi5`. rpi5는 wg0 edge gateway이므로 마지막이다.

Rollback:

```bash
# activate 이후 commit 전: persistent full-host recovery
nix run .#homelab-host -- restore-host n2p1

# commit 이후: 이전 system-manager generation으로 전환
nix run .#homelab-host -- rollback n2p1 <system-manager-generation>
```

`restore-host`는 activation이 timer를 arm한 뒤 receipt 기록 전에 중단된 `prepared` 상태와 `activated`, `rebooting`, `reboot-verified` 상태를 모두 복구할 수 있다. Watchdog가 먼저 완료된 경우 다음 phase-gated command는 `restored` marker를 확인하고 `prepared` receipt를 포함한 local receipt를 먼저 `rolled-back`으로 동기화한 뒤 `cleanup-restored`로 rollback service/artifact cleanup을 시도한다. Remote recovery가 없는 `prepared` receipt는 정상적인 prepare 재실행 상태이므로 그대로 유지한다. `accept`는 아직 armed이고 rollback service가 inactive인 recovery만 대상으로 하며 command entry에서 먼저 rearm한다. Cleanup이 실패해도 `rolled-back` receipt와 recovery artifact를 유지해 다음 phase-gated command가 cleanup을 재시도한다. Rollback은 시작할 때 timer를 해제한다. 실패 시 완료로 기록하지 않으며, 재부팅으로 자동 재실행하지 않는다. 로그와 recovery artifact를 보존하므로 원인을 확인한 뒤 수동으로 다시 시도할 수 있다.

`reboot`와 `reboot-verify`는 command entry에서 완료된 watchdog rollback을 먼저 local receipt에 동기화하고, `rearm` 실패 직후에도 다시 동기화한다. Deadline과 `rearm`이 경합해 rollback이 완료된 경우 receipt는 `rolled-back`으로 남으며 stale `rebooting` 상태를 유지하지 않는다.

Recovery artifact에는 전체 `/etc`, root/사용자 SSH state, cron spool, reconciliation 전 distro package 설치/미설치 inventory, runtime firewall, K3s install-script binary/helper files, legacy K3s unit, server etcd snapshot과 datastore cold backup을 보관한다. K3s 서버에서는 활성화 전에 `cred/passwd`, `token`, `agent-token`, `node-token`의 기존 상태를 호스트에 따로 보존한다. Rollback은 새 K3s/zram을 정지하고 이전 secret generation과 K3s bootstrap 파일을 복구한 뒤 이전 system-manager generation을 활성화하거나 현재 generation을 deactivate한다. 그 뒤 recovery archive, native network/SSH/time synchronization, 기존 K3s unit, runtime firewall, distro package, tuning 순서로 복구한다. `rock5bp`의 full archive는 forensic recovery용으로 그대로 보존하지만 자동 rollback extraction은 ZFS, Samba/NFS, native firewall, cron을 제외하며 runtime firewall restore와 firewall loader enable도 건너뛴다. systemd에서 실행되는 rollback script는 `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`을 명시적으로 사용한다. Cilium이 재생성하는 nft set을 참조하는 captured ruleset은 복구한 K3s unit이 active 상태이고 `iptables-restore --test` bounded retry를 통과할 때만 적용한다. Full snapshot 적용 뒤 node-local Cilium agent container 하나를 재시작해 BPF와 restored nft state를 맞추고 Cilium health가 돌아와야 rollback을 완료한다.
`rock5bp` rollback artifact에는 hash-verified manifest와 같은 read-only capture script도 복사한다. 수동 restore와 15분 watchdog rollback은 host 복구 작업과 timer 해제 전에 이 baseline을 확인하고, 복구 완료를 기록하기 전에 다시 확인한다. 처음부터 drift가 감지되면 복구를 시작하지 않고 timer와 recovery artifact를 그대로 둔다.
`k3s-handoff arm --preserve-secrets <host> <recovery-directory> <previous-generation> [legacy-unit]`는 credential staging을 하지 않는, 별도로 승인된 config-only activation용 opt-in이다. Rollback이 기존 `active`/`previous` credential pointer와 두 generation의 내용을 그대로 두고 나머지 host configuration만 복구한다. 기본 `arm`은 기존처럼 `previous` credential generation을 복구한다.

2026-11-17 host hardening의 `rock5bp`는 owner 승인으로 reboot-only lifecycle의 예외를 사용한다. NAS storage 중단을 피하려고 다른 node를 먼저 마친 뒤 기존 `register_system` → `activate_registered_system` helper로 활성화하고 `homelab-k3s`만 재시작한다. 15분 rollback은 `--preserve-secrets`로 arm하며, 적용 전·중·후 native NAS baseline, exports/NVMe-oF targets, etcd quorum, Node Ready, Immich/Jellyfin/CNPG Pod를 확인한다. Credential rotation/handoff가 진행 중이면 이 경로도 중단한다. NAS ownership gate의 ZFS 예외는 기존 `homelab-zfs-scrub-{fast,hot-data,nas,temporal}` 네 service 이름뿐이며 native ZFS/NAS service 금지는 유지한다.

이 recovery artifact는 host configuration과 rollback을 위한 것이며, `preserveNasState`가 제외한 ZFS dataset/zvol data를 복사하거나 소유하지 않는다.

## Service ownership

`system-manager`가 직접 관리할 수 있는 파일·사용자·tmpfs·mount·networkd·native loader 설정은 선언형 state로 둔다. K3s daemon과 IPv6/Pillar firewall·IRQ affinity·ZFS scrub 같은 custom unit도 Nix module이 소유한다. 15분 rollback service/timer는 activation 동안 `/etc/systemd/system`에만 임시 설치된다. `homelab-k3s.service`는 system-manager의 30초 activation job 한도와 K3s server의 초기 readiness 시간을 분리하기 위해 `Type=exec`로 process supervision만 시작하고, migration command가 local K3s `/readyz`, Cilium feeder chain, etcd와 Kubernetes Node Ready를 별도 bounded verification한다.

- hostname, locale, timezone, hosts, resolver, SSH, sysctl, tmpfiles, zram-generator는 declarative file과 native generator가 소유한다. zram 크기는 topology의 nominal RAM이 아니라 boot 시점의 실제 usable RAM 절반(`ram / 2`)으로 계산해 기존 Ansible `ansible_memtotal_mb // 2` 계약과 kernel-reserved memory를 보존한다. Native `systemd-timesyncd`는 activation과 rollback에서 enable/restart한다. 최초 clock recovery가 DNSSEC/DoT와 현재 시각에 의존하지 않도록 `/etc/systemd/timesyncd.conf`에는 numeric NTP endpoints만 선언하며 compiled hostname fallback은 비운다. Activation과 verification은 `NTPSynchronized=yes`를 bounded retry로 확인한 뒤 K3s 전환을 진행한다. DNS는 live-proven `DNSSEC=yes`, `DNSOverTLS=yes`를 사용하고 LAN link에 DoT hostname, `MulticastDNS=yes`, `LLMNR=no`를 명시한다.
- WireGuard는 networkd `.netdev`/`.network`와 encrypted systemd credentials를 사용한다. 첫 activation의 reload/reconfigure와 peer 검증은 migration command가 수행한다.
- Firewall은 기본적으로 distro-native `iptables.service`/`netfilter-persistent`가 Nix-rendered rules file을 boot에 적재한다. `iptables`, `iptables-save`, `iptables-restore`는 모두 `(nf_tables)`를 보고해야 하는 iptables-nft backend invariant다. Running host에서는 native loader를 restart하지 않고 migration command가 `iptables-restore --noflush`로 rules를 갱신한 뒤 기존 Cilium feeder chain 뒤에 HOMELAB jump를 재삽입한다. Reboot 뒤 Cilium이 feeder chain을 다시 만든 경우에는 `homelab-k3s.service`의 bounded `ExecStartPost` reconciliation이 완료될 때까지 unit activation을 유지하고 같은 ordering을 복구한다. Reboot verification도 K3s service와 Cilium/HOMELAB ordering을 bounded retry로 기다린다. INPUT/FORWARD jump 이동은 새 jump를 먼저 삽입하고 이전 duplicate를 뒤에서부터 제거해 DROP policy 아래에서도 관리 SSH 경로가 한 순간도 사라지지 않게 한다. 실패 시 persistent recovery service가 archive의 runtime ruleset을 복구한다. 예외로 `rock5bp`는 `homelab.firewall.manageRules=false`다. `/etc/iptables/rules.v4`와 runtime chain은 외부 소유이며 Nix와 migration/rollback 명령은 loader를 enable/restart하거나 `iptables-restore`, policy 변경, HOMELAB jump 추가·삭제를 실행하지 않는다. 아래 `HOMELAB_PILLAR` chain만 예외다. Manifest는 native rules hash와 NAS port runtime rules/listener만 equality 검증한다.
- `rock5bp`의 IPv4 firewall 예외는 `homelab.firewall.pillar`다. `homelab-pillar-firewall.service`(oneshot)는 `rules.v4`와 native chain을 수정하지 않고 homelab 소유 `HOMELAB_PILLAR` chain과 native `TCP` chain 맨 앞의 marked jump 하나만 관리한다. TCP 4420(nvmet)은 topology의 다른 active K3s node LAN `/32`에서만, TCP 9500(pillar-agent gRPC)은 K3s pod network(`topology.k3s.podNetwork`)에서만 허용한다. Host 자신의 initiator 연결과 kubelet probe는 기존 `-i lo` rule이 허용한다. Unit은 boot 시 `netfilter-persistent.service` 뒤, `homelab-k3s.service` 앞에서 실행되고 `PartOf=netfilter-persistent.service`로 native loader가 재시작되어 filter table이 교체되면 다시 적용된다. Chain 교체와 jump 삽입은 `iptables-restore --noflush` transaction 하나로 수행하고 readback으로 검증하므로, system-manager가 변경된 unit을 `ExecReload`로 갱신할 때 허용 rule이 빠지는 구간이 없다. Unit stop/rollback은 marker가 붙은 owned rule만 제거한다. 같은 이름의 chain에 marker 없는 rule이 있거나 비어 있거나 다른 곳에서 참조되면 어떤 rule도 바꾸지 않고 실패한다. `netfilter-persistent reload`처럼 systemd를 거치지 않는 native loader 직접 실행 뒤에는 `systemctl reload homelab-pillar-firewall.service`가 필요하다.
- Pod network 안의 아무 Pod나 9500에 붙을 수 있으므로 pillar-csi controller→agent gRPC는 chart의 mTLS(`values/pillar-csi/backbone.yaml`의 `mtls`)로 인증한다. cert-manager가 `pillar-csi` namespace에 self-signed CA(`pillar-csi-mtls-ca`)와 controller/agent leaf Certificate를 만들고, agent는 이 CA가 서명한 client certificate만 받으며 controller에는 plaintext fallback이 없다. PillarAgent `rock5bp`의 `AgentConnected` reason은 mTLS면 `Authenticated`, plaintext면 `Dialed`다. 두 binary는 인증서를 시작할 때 한 번만 읽고 cert-manager는 CA를 갱신할 때 key를 새로 만들므로, CA와 leaf lifetime을 10년(`duration: 87600h`)으로 둔다. CA Secret이 바뀌어도 leaf는 자동으로 재발급되지 않아, 한 leaf만 새 CA로 옮겨 가면 controller와 agent가 서로를 믿지 못하고 attach/detach와 export RPC가 모두 실패한다. 그래서 CA를 재발급(갱신이나 Secret 삭제)했다면 (1) `cmctl renew -n pillar-csi pillar-csi-controller-mtls pillar-csi-agent-mtls`(또는 두 leaf Secret 삭제)로 두 leaf를 모두 재발급하고, (2) 두 Certificate가 `Ready=True`가 된 뒤 `pillar-csi-controller-mtls`와 `pillar-csi-agent-mtls` Secret의 `ca.crt`가 `pillar-csi-mtls-ca` Secret의 `tls.crt`와 같고 각 `tls.crt`가 그 CA로 `openssl verify -CAfile`을 통과하는지 확인한 다음, (3) controller Deployment와 agent DaemonSet을 함께 재시작한다. Leaf 하나만 재발급했을 때도 (3)은 필요하다. Agent 재시작은 nvmet configfs export와 이미 연결된 NVMe-oF 세션을 건드리지 않고, 새 agent는 controller가 전체 export state를 다시 보낼 때까지 새 export만 막는다.
- `rock5bp`에서 전체 generation activation 없이 `homelab-pillar-firewall.service`만 먼저 적용하는 interim install(#350)은 `/etc`가 아니라 system-manager가 관리하지 않는 systemd search path `/usr/local/lib/systemd/system`에 unit link와 `system-manager.target.wants/` link를 두고, reviewed unit closure를 `/nix/var/nix/gcroots/homelab-pillar-firewall-unit` GC root로 pin한 뒤 `daemon-reload`와 이 unit의 `start`만 실행한다. `/etc/systemd/system`에 수동 link를 만들면 안 된다: pinned system-manager는 unmanaged `.wants`/`.requires` link만 backup 후 교체하고, unmanaged top-level unit link는 경고만 남긴 채 old store path로 둔다. `/usr/local` layout에서는 첫 full activation이 `/etc/systemd/system`의 두 link를 충돌 없이 새로 만들어 state에 기록하고, `/etc` unit이 `/usr/local` 사본을 가린다.
- 그 첫 full activation은 이미 active인 이 unit을 reload하지 않는다(old state에 없던 service는 `system-manager.target` start만 받는다). Activation exit 0만으로는 handoff 증거가 아니므로 직후 순서대로 확인한다. (1) `jq` 등으로 `/var/lib/system-manager/state/system-manager-state.json`의 `.fileTree.files`에 `/etc/systemd/system/homelab-pillar-firewall.service`와 `/etc/systemd/system/system-manager.target.wants/homelab-pillar-firewall.service`가 있고 `.services["homelab-pillar-firewall.service"]`가 새 generation의 unit store path를 가리키는지 확인한다. (2) `systemctl show -p FragmentPath --value homelab-pillar-firewall.service`가 `/etc/systemd/system/homelab-pillar-firewall.service`인지 확인하고 `systemctl reload homelab-pillar-firewall.service`로 새 rules를 적용한 뒤, 그 fragment의 `ExecStart=<script> apply`에 있는 script로 `<script> verify`를 실행한다. (3) 모두 성공한 뒤에만 `/usr/local/lib/systemd/system/homelab-pillar-firewall.service`와 `/usr/local/lib/systemd/system/system-manager.target.wants/homelab-pillar-firewall.service`를 지우고 `daemon-reload`한 다음 GC root를 지운다. 하나라도 실패하면 `/usr/local` link와 GC root를 그대로 두고 조사한다. `/usr/local` link가 남아 있으면 이후 generation이 `homelab.firewall.pillar`를 끌 때 옛 unit이 되살아나므로 handoff는 첫 full activation에서 끝내야 한다.
- `rock5bp`은 `homelab.irqAffinity`로 `eth0` IRQ를 A55 cluster(cpu0-3)에 고정한다(#385, 이유·검증·rollback은 [docs/storage-integrity.md](docs/storage-integrity.md#eth0-irq-고정-rock5bp)). `homelab-irq-affinity.service`(oneshot)는 `/proc/interrupts`에서 이름이 `eth0` 또는 `eth0-*`인 모든 IRQ의 `smp_affinity_list`에 CPU 목록을 쓰고, `effective_affinity_list`가 그 안에 없거나 `irqbalance`가 돌고 있으면 non-zero로 실패한다. Driver는 link를 열 때 IRQ를 요청하므로 apply는 IRQ가 나타날 때까지 최대 120초 기다린다. `WantedBy=`/`BindsTo=sys-subsystem-net-devices-eth0.device`라 NIC가 다시 probe되면 다시 실행되고, `ExecReload`는 다시 적용하며, `ExecStop`은 IRQ를 `/proc/irq/default_smp_affinity`로 되돌린다. `irqbalance.service`는 mask한다. 전체 activation 전 interim install은 firewall과 같은 `/usr/local/lib/systemd/system` 방식이고(GC root `/nix/var/nix/gcroots/homelab-irq-affinity-unit`, link는 unit 하나와 `sys-subsystem-net-devices-eth0.device.wants/`, `system-manager.target.wants/` 두 개), 첫 full activation 뒤 같은 handoff 확인을 거쳐 `/usr/local` link 세 개와 GC root를 지운다.
- K3s node 중 kernel BTF(`/sys/kernel/btf/vmlinux`)가 없는 node는 `homelab-kernel-btf.service`(oneshot, `homelab-k3s` 전)가 `/lib/modules/<release>/vmlinux-<release>`에 raw BTF stub을 쓴다. Stub은 그 kernel headers의 UAPI `linux/bpf.h`에서 읽은 `enum bpf_func_id` 하나만 담고, cilium/ebpf가 `/sys/kernel/btf/vmlinux` 다음으로 이 경로를 읽어 Cilium의 helper 존재 검사를 해석한다. Kernel verifier에는 BTF를 주지 않는다. Debian node는 `/etc/kernel/{postinst.d,header_postinst.d}` hook이 새 kernel 설치 때 재부팅 전에 stub을 만들고 `postrm.d` hook이 지운다. Hook은 package transaction을 실패시키지 않도록 경고만 하고, 실행 중 kernel의 stub이 없으면 boot unit이 실패해 드러난다. Kernel headers가 설치돼 있어야 한다. 자체 BTF가 있는 kernel(macmini)은 건드리지 않는다. 생성기는 `nix/scripts/kernel-btf-stub.py`다(`encode <bpf.h>`로 stdout에 확인 가능).
- `rock5bp`은 `homelab.zfsScrub`로 모든 ZFS pool을 매달 scrub한다(local time: `nas` 1일 05:00, `hot-data` 8일 05:00, `fast`·`temporal` 15일 05:00, `RandomizedDelaySec=30m`, `Persistent=true`라 그 시각에 꺼져 있었으면 boot 뒤 실행). `hot-data`와 `fast`는 같은 EX950 SSD를 쓰므로 다른 날에 돈다. 단, 여러 달 꺼져 있다 켜지면 `Persistent`로 밀린 timer가 같은 boot에서 함께 실행될 수 있다. Pool마다 `homelab-zfs-scrub-<pool>.timer`가 `Type=exec` `homelab-zfs-scrub-<pool>.service`를 시작한다. Service는 kmod와 맞는 host의 `/usr/sbin/zpool`로 `zpool scrub -w`를 실행하고(이미 scrub 중이면 `zpool wait -t scrub`로 끝을 기다린다), 끝난 뒤 `zpool status -x`가 healthy가 아니거나 scan이 `repaired 0B … with 0 errors`가 아니면 non-zero로 실패해 `systemctl --failed`에 남는다. Scrub 동안 unit이 active이므로 stop(shutdown 포함)은 `ExecStop`의 `zpool scrub -p`로 일시 정지하고 다음 실행이 이어서 한다. oneshot이면 실행 중 stop에서 `ExecStop`이 건너뛰어진다. `restartIfChanged = false`라 system-manager activation이 바뀐 service를 재시작하면서 일정 밖 scrub을 시작하지 않는다. 이전에는 distro의 `zfs-scrub-monthly@.timer`가 disabled이고 cron도 없어 `nas`의 마지막 scrub이 2025-10-06이었다. 전체 activation 전 interim install은 firewall과 같은 `/usr/local/lib/systemd/system` 방식이고(unit과 timer link, `timers.target.wants/` link, GC root `/nix/var/nix/gcroots/homelab-zfs-scrub-units`), 첫 full activation 뒤 같은 handoff 확인을 거쳐 `/usr/local` link와 GC root를 지운다.
- `rock5bp`의 ZFS pool `fast`는 HP EX950의 `nvme1n1p5`(614.8G) 한 파티션으로 된 비복제 SSD pool이며 pillar-csi(`argocd/apps/pillar-csi.yaml`)의 `ssd-single`(`reclaimPolicy: Delete`)과 `ssd-single-retain`(`Retain`) StorageClass가 쓴다. StorageClass는 storage와 protocol, 그리고 PVC가 바꿀 수 없는 StorageClass 필드만 정하고, volblocksize·compression·refreservation·NVMe queue·filesystem 같은 workload별 설정은 PVC의 `pillar-csi.bhyoo.com/backend`·`/protocol`·`/filesystem` annotation으로 준다. 같은 디스크의 `part4`가 `hot-data` raidz1 member이므로 이 디스크를 잃으면 `fast`의 데이터는 전부 사라지고 `hot-data`는 degraded가 된다. 다른 pool과 마찬가지로 `preserveNasState` 범위라 Nix가 만들지 않으며, 한 번만 host에서 만든다: `zpool create -o ashift=12 -o autotrim=on -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none fast /dev/disk/by-id/nvme-HP_SSD_EX950_1TB_HBSE49202700542_1-part5 && zfs create fast/k8s`. Import는 기존 pool과 같은 `/etc/zfs/zpool.cache` 경로를 따른다. PillarStore와 chart `agent.backends`의 `pool`/`parentDataset`은 이 layout과 같아야 한다.
- Distro package 설치·삭제, native service enable/reload, legacy file 제거는 `prepare`/`activate`/`commit` migration command에서만 실행한다. 비대화형 remote verification도 distro별 admin binary 탐색이 login PATH에 의존하지 않도록 `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`을 명시한다. `rock5bp`에서는 package reconciliation과 rollback package restore가 read-only이며 missing generic prerequisite가 있으면 외부에서 먼저 설치하도록 실패한다.
- sshd는 legacy main config가 drop-in을 include하지 않는 host도 있으므로 `/etc/ssh/sshd_config` 전체를 Nix가 소유하고 `/etc/ssh/authorized_keys.d/%u`를 실제 effective config에서 읽는지 검증한다. OpenSSH `StrictModes`가 absolute managed-key path를 거부하지 않도록 systemd-tmpfiles가 SSH reload 전에 `/etc`, `/etc/ssh`, `/etc/ssh/authorized_keys.d`를 모두 `root:root 0755`로 수렴시키며, migration command는 이 ancestor invariant와 managed admin key 존재를 확인한다. 비-root migration SSH 사용자의 NOPASSWD grant도 `/etc/sudoers.d/homelab-admin`으로 선언한다.
- Linux IPv6는 `homelab-ipv6-firewall.service`가 별도 `HOMELAB6_INPUT`/`HOMELAB6_FORWARD` chain과 INPUT/FORWARD DROP policy를 관리한다. Loopback·established/related·필수 ICMPv6/ND와 LAN interface의 `fd32:6b34:aa3:1eb3::/64` ULA, DHCPv6·mDNS만 허용하며 public IPv6의 신규 inbound는 차단한다. Cilium/K3s/WireGuard는 현재 IPv4-only이므로 기존 IPv4 및 NAS firewall chain은 변경하지 않는다.
- K3s LAN은 `KeepConfiguration=static`으로 static address를 유지한다. Host rollout은 새 설정을 `networkctl reload`로 먼저 읽힌 뒤 credential loader인 networkd를 재시작하고, 강제 LAN `networkctl reconfigure`는 실행하지 않는다. Static address 제거는 gateway에 의존하는 Cilium native pod route도 지우므로 Node Ready와 agent 상태뿐 아니라 다른 모든 node의 health endpoint HTTP 왕복과 native route table 보존을 확인한다.
- v1의 SSH source는 실제 참여 중인 vpn0(`10.111.0.0/24`)와 관리 home IP(`125.186.132.27/32`)뿐이다. sshd fail2ban jail은 systemd journal을 읽으며 10분간 3회 실패 시 1시간 차단한다. 적용 전 vpn0 SSH·home SSH를 둘 다 확인하고 Vultr web console을 복구 경로로 확보한 뒤 guarded host rollout을 사용한다.
- 세 control plane의 API 감사는 `/etc/homelab/k3s-audit-policy.yaml`의 Metadata 정책을 사용한다. Secrets/ConfigMaps/serviceaccounts/token/RBAC를 포함한 API 호출의 사용자·source IP·verb·object reference를 기록하고 본문은 남기지 않는다. `/var/log/k3s/audit.log`는 root-only이며 20MiB × (active + backup 3개), 7일·gzip rotation으로 제한한다. 기존 Alloy는 중앙 Kubernetes pod-log collector라 이 host 파일을 자동 수집하지 않는다.

iptables frontend가 legacy backend를 보고하면 `prepare`, `activate`, `verify-host`, runtime capture/restore는 ruleset을 건드리기 전에 실패한다. Migration command는 `update-alternatives`를 실행하거나 backend를 자동 전환하지 않는다. x_tables와 nf_tables ruleset은 서로 보이지 않으므로 backend 전환은 이 migration의 범위가 아니다. 필요한 경우 두 backend를 각각 별도 보존하고 독립된 canary 절차로 전환해야 한다.

## macOS WireGuard

MacBook은 기존 private identity를 유지한 `10.222.0.7/24` 내부 노드다.

```bash
install -d -m 0700 .host-state/import/bhyoo-macbook-pro
install -m 0600 /secure/source/wg0.conf .host-state/import/bhyoo-macbook-pro/wg0.conf
nix run .#render-macbook-wireguard
nix build .#darwinConfigurations.bhyoo-macbook-pro.system
sudo ./result/sw/bin/darwin-rebuild switch --flake .#bhyoo-macbook-pro
```

## K3s and Kubernetes

```bash
nix run .#homelab-host -- check-bootstrap
nix run .#verify-cluster -- backbone
ALLOW_NEW_CLUSTER_BOOTSTRAP=yes nix run .#bootstrap-k3s -- backbone
ALLOW_NEW_CLUSTER_BOOTSTRAP=yes nix run .#bootstrap-argocd -- backbone
nix run .#issue-kubeconfig -- <identity>
```

새 node 추가는 먼저 `nix/lib/topology.nix`에 `lifecycle = "provisioning"`과 LAN/WireGuard/K3s desired state를 선언하고, `nix/identities/wireguard/<node>.pub` 및 host SOPS bundle을 같은 변경으로 준비한다. 그 뒤 healthy server의 live K3s version을 읽어 standard install layout만 설치하고 service는 시작하지 않은 채 bootstrap, age credential staging, token copy, 일반 migration 절차를 원자적으로 준비한다.

```bash
nix run .#provision-host -- <new-node> --token-source rock5bp
nix run .#homelab-host -- activate <new-node>
nix run .#homelab-host -- reboot <new-node>
nix run .#homelab-host -- reboot-verify <new-node>
nix run .#homelab-host -- commit <new-node>
```

`provision-host`는 topology와 ciphertext가 준비되지 않았으면 실패하며, K3s state가 이미 있거나 service가 실행 중인 대상에는 설치하지 않는다.

노드 삭제는 먼저 topology의 lifecycle을 `decommissioning`으로 바꾼 별도 커밋에서 시작한다. 다음 명령은 active Linux peers만 새 generation으로 전환하고, K3s drain/delete와 물리 호스트 삭제는 자동화하지 않는다.

```bash
nix run .#decommission-host -- <old-node>
```

변경된 노드의 WireGuard peer만 갱신할 때는 `nix run .#rollout-peers -- <host>`를 사용한다. `onboard-k3s-node`는 K3s state와 active/enabled legacy service가 없는 대상에 대해 healthy server의 live version으로 standard install layout을 설치하되 service enable/start는 건너뛰고, canonical token을 host ciphertext에 복사한 뒤 guarded `prepare`까지 실행한다. 신규 provisioning host뿐 아니라 이미 Nix-managed인 active host에 K3s 역할을 추가할 때도 같은 명령을 사용한다.

`macmini`의 Runbear Cloudflare WARP client는 loopback DNS proxy(`127.0.2.2`, `127.0.2.3`)를 `systemd-resolved`에 동적으로 등록한다. 따라서 이 host의 global `DNSOverTLS`만 `opportunistic`으로 두어 local proxy에는 평문 loopback DNS를 허용하고, `end0` link는 계속 `DNSOverTLS=yes`와 DNSSEC를 강제한다. WARP가 연결되면 upstream DNS는 WARP의 DoH 정책을 따르며, WARP가 없는 다른 host의 strict DoT 계약은 바뀌지 않는다.

K3s version과 순차 rollout은 기존 Rancher `system-upgrade-controller`가 단독 소유한다. Nix topology는 K3s version을 선언하거나 binary를 Nix store에 고정하지 않는다. `homelab-k3s.service`는 install-script layout의 `/usr/local/bin/k3s`를 `exec`하고 `Restart=always`로 실행하므로, Rancher `k3s-upgrade`가 binary를 교체하고 기존 process를 종료하면 systemd가 동일 unit을 새 binary로 다시 시작한다. 기존 `k3s.service`/`k3s-agent.service` unit은 cutover 후 제거하지만 `/usr/local/bin/k3s`와 install helper는 유지한다.

`rock5bp`의 NAS plane은 계속 외부 소유다. Nix는 ZFS pool/dataset/zvol, Samba/NFS, storage cron, native firewall file/runtime chain을 선언하거나 쓰지 않는다. Commit generation의 sshd는 기존 home key lookup과 managed admin-key lookup을 함께 유지한다.

### Kubernetes 차트 순차 업그레이드

- 한 workload의 GitOps revision을 push한 뒤 실제 목표 chart revision, 실행 중인 container image, readiness와 기능 smoke를 확인하고 다음 workload를 배포한다. `Synced/Healthy`만으로 새 Pod 생성·네트워크·데이터 경로 정상 여부를 판단하지 않는다.
- Cilium 1.20.2+의 socket-LB(`bpf_sock.c`)는 `bpf_core_enum_value_exists(enum bpf_func_id, BPF_FUNC_set_retval)` CO-RE 검사로 helper를 고른다. 1.20.1의 agent probe는 kernel 7.2+ verifier가 거부해(cilium#48016) linux-asahi 7.2+의 macmini에서 agent가 죽는다. BTF 없는 kernel은 `homelab-kernel-btf`가 만든 vmlinux BTF stub(Service ownership 절)으로 이 검사를 통과하므로 1.20.5를 쓴다. Cilium을 올릴 때는 새 버전 `bpf/`의 `bpf_core_*` 사용처가 여전히 `enum bpf_func_id` 값 검사뿐인지 확인한다. 구조체 field·type CO-RE가 생기면 stub으로는 부족하므로 BTF 없는 node에서 canary를 먼저 돌린다. `bpf.masquerade`의 BTF 요구(#47718)는 kernel verifier가 kernel 내장 BTF를 요구하는 것이라 stub과 무관하게 계속 끈다.
- Loki·Alloy·VersityGW 변경은 기존 PVC UID와 PV 연결을 보존한다. Loki 실제 query, Alloy 재시작 이후 로그 전달, VersityGW 소비자 IAM read 및 별도 QA prefix의 multipart/checksum·정리를 검증한다.
- 내부 Gateway 두 개는 `cilium-access-log` class로 JSON 요청 로그를 stdout에 쓰며 Alloy가 Loki로 보낸다. URL 경로·query·Authorization·Cookie는 기록하지 않고 정적 backend cluster 이름을 남긴다(Immich 공유 키는 경로에도 들어가고 Cilium은 Envoy route 이름을 채우지 않는다). `python3 cluster-setup/verify-gateway-log-privacy.py --context homelab-backbone`으로 합성 path/query/header credential 누락과 두 Gateway의 로그를 확인한다. Versity SSD/HDD는 지원 요약 로거를 쓰며 S3 인증 query 값은 마스킹하지만 그 밖의 query는 남긴다. requester가 필요한 native audit log는 presigned 자격증명을 원문 기록하므로 켜지 않는다.
- rock5bp 재부팅은 원격 NVMe-oF PVC의 I/O와 Pod 종료·재부착을 막을 수 있다. chart rollout과 NAS 호스트 maintenance를 겹치지 않으며, 경로가 복구되기 전 RWO Pod를 강제 삭제해 새 writer를 만들지 않는다.
- CNPG operator 업그레이드 전 두 DB의 새 백업 완료를 확인한다. instance manager 갱신으로 단일 DB Pod가 재생성될 수 있으므로 SQL 응답, PVC UID/PV 연결, PostgreSQL system ID가 유지되는지 검증한다.
- DB cluster chart 변경은 DB Pod를 바꾸지 않고 label이나 alert rule만 바꿀 수 있다. 전체 `Cluster.spec`을 비교하고 PostgreSQL image pin, resources, storage 설정을 보존한다.
- Immich는 `cnpg-immich-app` Secret의 비-superuser `app` role로 `app` DB에 접속한다. 기존 `postgres` 소유 application object 이관은 `tools/immich-db-owner.sql`, 권한·DDL·기존 자산 읽기 검증은 `tools/immich-db-owner-check.sql`을 해당 DB에서 실행한다. 두 스크립트는 extension object를 이관하지 않는다. `apps/objects/immich/database.yaml`의 CNPG Database가 cube·pg_trgm·unaccent·uuid-ossp·vector·vchord·earthdistance를 설치·갱신하므로, 새 extension이 필요한 업그레이드는 이 목록도 함께 갱신하고 application role에 superuser를 주지 않는다.
- Immich DB 권한 변경 후에는 SQL 검사 외에 실제 계정으로 로그인하고, 타임라인과 thumbnail을 열고, 합성 이미지를 업로드한 뒤 preview 생성과 해당 이미지의 smart search 검색을 확인한다. 비로그인 `/api/users/me`·smart search는 401이어야 한다. 새 Pod의 migration/schema-drift 로그, ML health와 OOM 여부도 확인하며, 개인 사진을 시험용으로 수정하지 않는다.
- Hindsight API ingress는 Cilium `ingress` identity와 control plane, 명시한 Hermes 세 인스턴스만 TCP 8888로 허용한다. Gateway API의 upstream identity는 host-network Envoy Pod의 namespace identity와 다르므로 일반 namespace allow rule로 대체하지 않는다. `bash cluster-setup/verify-hindsight-ingress.sh homelab-backbone`은 기억·자격증명을 읽지 않고 허용 경로와 다른 앱의 차단을 검사한다.
- Hindsight API token은 `module.dns_secrets.random_password.hindsight_api_key`가 생성하고 SSM SecureString `/homelab/cluster/backbone/token/hindsight/api`에 저장한다. 민감 TFC 입력 변수는 필요 없다. SSM 적용과 모든 client의 token 준비가 끝난 뒤 API의 `ApiKeyTenantExtension`을 활성화한다. Control plane에 dataplane key를 줄 때는 `HINDSIGHT_CP_ACCESS_KEY` 로그인 보호도 함께 설정해야 UI proxy가 인증 우회 경로가 되지 않는다.
- Hindsight는 chart와 API/UI image pin을 함께 갱신한다. image rollback은 forward migration을 되돌리지 않으므로 API version, 기존 기록 조회, migration head와 index 상태를 확인한다.
- 내장 `barmanObjectStore` 백업은 CNPG 1.31.0에서 제거된다. 그 전에 Barman Cloud Plugin으로 전환해야 하며, 이번 1.30.1 업그레이드에서는 기존 백업 설정을 유지한다.
- Hindsight 0.10.2는 corrective retry에서 parsed reply dict를 assistant text로 전달해 갱신이 실패할 수 있다([upstream PR #4903](https://github.com/vectorize-io/hindsight/pull/4903)). 데이터 보존 guard는 유지하고, 이 회귀의 source 수정은 별도 승인 범위로 다룬다. guard를 끄거나 provider를 바꾸지 않는다.
- 현재 배포 기준 버전은 cloudflared 2026.10.7, Alloy 1.21.3/reloader 0.94.2, Argo Redis 8.10.3-alpine, Hermes v0.23.0과 Camofox 1.18.1(3개 인스턴스)이다. Temporal 기반 Agent Platform(`apps/objects/agent-platform/`)은 Docker 29.10.0, Go 1.27.4, rustup 1.29.3, sccache 0.19.0, Codex SDK + gpt-6.2-sol(service_tier `fast`)을 사용한다.
- GHA source 업데이트와 실제 검증 범위는 구분한다. master에는 checkout 7.0.1, script 9.0.0, chart-releaser 1.8.1을 반영했다. master Terraform run 37031284951은 성공했다. 별도 비병합 QA PR #384는 머지 없이 close했고, Terraform run 37032502269에서 실제 plan·no-changes·github-script 9.0.0 실행과 GitHub Actions comment를 확인했으며 AMD64/ARM64 run 37032502295도 성공했다. Release Charts 실행은 `CHART_GITHUB_TOKEN` 누락으로 차단됐으며 다른 credential로 대체하지 않는다.
- 최소 운영 주의사항: `dockerd` Alpine base(`apps/objects/agent-platform/dockerd/Dockerfile`) 변경 시 `util-linux-misc=2.42.3-r1` pin과 `nf_tables`·`unshare`·native DRM guard를 유지한다. Alloy는 `image.tag`와 `image.digest`를 따로 설정하며, Running 상태의 이전 실패 revision retry를 종료할 때 `status.operationState.phase`를 `Terminating`으로 전환한 후 새 revision으로 동기화한다.
- Pod 배치는 노드별 수동 affinity 대신 자동 재배치로 맞춘다. descheduler(`values/descheduler/backbone.yaml`, 15분 주기, 주기당 최대 5개)는 `LowNodeUtilization`을 실사용량이 아니라 Pod requests 기준으로 계산하고, preferred node affinity도 다시 적용해 재부팅 뒤 밀려난 Pod를 원래 노드로 돌린다. PVC Pod는 노드에 묶인 storage class(`ssd-single*`, `ssd-ha-local`)만 보호하며, pillar-csi 네트워크 볼륨 Pod는 옮길 수 있다. `agent-builder`·`agent-sandbox`는 실행 중 에이전트 세션을 끊지 않도록 균형 대상에서 뺀다. 특정 노드에 있어야 하는 Pod는 required affinity로 고정하고(prometheus-shared·thanos-storegateway는 rock5bp가 제공하는 볼륨에 무거운 I/O를 하므로 rock5bp required), 그 밖에 옮기면 안 되는 Pod에는 `descheduler.alpha.kubernetes.io/prefer-no-eviction`을 단다(`noEvictionPolicy: Mandatory`). K3s server 노드는 `kube-reserved=memory=<GOMEMLIMIT>`(rpi4 1792Mi, 그 외 2Gi)와 `eviction-hard=memory.available<100Mi`로 K3s 몫을 Allocatable에서 뺀다(cgroup 제한은 걸지 않음). Flareway 데이터 경로는 WARP가 QUIC(UDP 7844)를 막는 macmini를 `values/flareway/backbone.yaml`의 required affinity로 제외한다.

### GitHub Actions 시크릿 이전

1. 머지 전에 `terraform-plan` 환경에 `isac322` 필수 리뷰를 설정한다. 본인 PR도 승인할 수 있도록 **Prevent self-review**는 끈다. `terraform-apply`, `release-charts` 환경은 **Selected branches and tags**에서 `master` 브랜치만 허용하고 태그는 허용하지 않는다. PR에서 Terraform plan을 실행할 때는 해당 커밋과 Terraform 변경을 검토한 뒤 환경 실행을 승인한다.
2. 머지 후 첫 `master` Terraform run이 성공할 때까지 저장소 시크릿을 유지한다. 환경과 정책은 Terraform이 가져오며, 기존 저장소 시크릿은 삭제하지 않고 Terraform 상태에서만 분리한다.
3. 보호 규칙을 확인하고 아래 명령으로 새 토큰을 등록한다. 프롬프트에 입력하고 명령줄 인자나 Terraform 변수에는 넣지 않는다. 이후 backbone apply가 환경 시크릿의 메타데이터만 가져온다.

   ```sh
   gh secret set TF_API_TOKEN --repo isac322/homelab --env terraform-plan
   gh secret set TF_API_TOKEN --repo isac322/homelab --env terraform-apply
   gh secret set CHART_GITHUB_TOKEN --repo isac322/homelab --env release-charts
   ```

4. `gh secret list --repo isac322/homelab --env <환경>`으로 세 이름과 범위를 확인한다. 새 PR의 승인된 plan, 다음 `master` apply, `master` 차트 릴리스를 확인한다. 같은 이름의 환경 시크릿이 저장소 시크릿보다 우선한다. 기존 실행에 영향이 없도록 실행 중인 작업이 끝난 뒤 저장소 복사본을 삭제한다.

   ```sh
   gh secret delete TF_API_TOKEN --repo isac322/homelab
   gh secret delete CHART_GITHUB_TOKEN --repo isac322/homelab
   ```

5. 저장소 복사본이 사라졌는지 확인하고 예전 토큰을 폐기한다. 문제가 생기면 보호된 환경의 시크릿을 수정한다. 저장소 범위로 복구하면 다시 모든 워크플로에서 읽을 수 있다.

### 공개 webhook ingress (Flareway)

- `argocd/apps/flareway.yaml`은 chart `0.8.0`과 controller digest를 고정하며, `apps/objects/flareway/`는 전용 계정 권한·Tunnel·Gateway를 관리한다. 공개 listener는 `argocd-webhook.bhyoo.com/api/webhook`과 `agent-webhook.bhyoo.com/webhooks/github`·`agent-webhook.bhyoo.com/webhooks/github/bulgasaribot`만 정확히 일치시킨다. 일반 앱과 NAS ingress는 계속 Cilium을 사용한다.
- Gateway API Standard `v1.6.3` CRD의 GitOps 소유자는 별도 `argocd/apps/gateway-api-crds.yaml`이다. Flareway 제거 시에도 Cilium이 쓰는 공용 CRD를 삭제하지 않는다.
- 전용 Cloudflare 토큰은 Terraform이 계정 하나와 `bhyoo.com` zone에 한정해 발급하고, ESO가 SSM의 `/homelab/cluster/backbone/token/cloudflare/flareway`에서 가져온다. webhook hostname만 로그인 없이 허용하며, 각 백엔드(`argocd`, `agent-webhook`)의 원본 본문 HMAC 서명 검증을 유지한다. 새 Tunnel은 복구 시 원격 리소스를 보존하도록 `Orphan` 정책을 사용한다.
- Tier 1 초기 배정은 2026-11-03 사용자가 승인했다. controller `100m / 64Mi / 128Mi`, cloudflared 각 `100m / 24Mi / 48Mi`, Envoy 각 `100m / 128Mi / 256Mi`(CPU 요청 / 메모리 요청 / 메모리 상한)이며 데이터 경로는 2 replica다. CPU 상한은 없다. controller와 전용 Envoy의 14일 정상 이력이 쌓이면 다시 산정한다.
- 검증: `python cluster-setup/verify-public-webhooks.py --context homelab-backbone`. Kubernetes `Secret`과 클러스터 범위 `GatewayClass` 읽기 권한이 필요하다. 실제 공개 경로로 부작용 없는 서명된 GitHub ping을 보내고 정상 응답, 잘못된 서명 거부, 정확한 경로 경계, Pod 자원·배치와 Cilium Gateway 상태를 확인한다.
- Tunnel 교체 시 두 controller가 동일 DNS를 쓰지 않도록 기존 child Application의 자동 동기화까지 정지한다. 외부 DNS 소유권 충돌의 기본 재확인 간격은 300초다. 짧은 중단으로 이전할 때는 새 controller를 정지한 상태에서 DNS를 넘긴 뒤 시작하여 즉시 재관측하게 한다. 삭제 구간에 NXDOMAIN을 받은 클라이언트는 negative cache가 만료될 때까지 별도 지연이 생길 수 있다.
- 비활성 controller 그룹(`access`, `privateNetwork`, `device`, `organization`)은 `0.4.0`부터 drift sweep에서도 제외되므로 최소 권한 토큰을 그대로 유지하고 DNS·Tunnel sweep만 실행한다.

### Agent Platform (Temporal)

`apps/objects/agent-platform/` 소스를 기반으로 `agent-control`, `agent-sandbox`, `agent-builder` 세 네임스페이스(Argo CD `argocd/apps/agent-platform.yaml`, `argocd/appprojects/agent-platform.yaml`)가 GitHub App `bulgasaribot`(App ID `5063990`, 이슈/구현/PR)과 `haechibot`(App ID `5118831`, 독립 PR 리뷰)을 운영한다. 상세 설계는 [docs/issue-agent-platform.md](docs/issue-agent-platform.md)에 있다.

- **네임스페이스와 책임 분리**:
  - `agent-control`: `agent-webhook`(Flareway 공개 인테이크 `/webhooks/github`·`/webhooks/github/bulgasaribot`, `X-Hub-Signature-256` 검증 및 Temporal `workflow` 시그널링), `temporal` + `temporal-ui`(WireGuard 내부 노출) + `cnpg-temporal`(PostgreSQL 영속 상태), `control-worker`(유일한 GitHub 쓰기·push·PR·라벨·리뷰 게시 및 VersityGW presigned URL 중개자). `control-worker`는 `rock5bp` 외 노드에 배치해 I/O를 분리한다.
  - `agent-sandbox` (`PodSecurity enforce: restricted`): `haechibot-worker`(`haechi-sandbox` 큐). Stateless 읽기 전용 PR 리뷰를 수행하며 Docker socket이나 영구 PVC 없이 실행한다.
  - `agent-builder` (`PodSecurity enforce: privileged`, `audit/warn: restricted`): `bulgasaribot-worker`(`bulgasari-builder` 큐, `rock5bp` 고정). `bulgasaribot-worktrees`(`80Gi` PVC, `/home/agent`)·`bulgasaribot-docker`(`60Gi` PVC, `/var/lib/docker`)·`tmp`(`16Gi` emptyDir)와 native sidecar `dockerd`(Docker authz plugin·`/dev/dri/{card0,renderD128}`·`dockerd-janitor`)를 사용한다. 읽기 전용 GitHub 토큰만 보유하며 Cilium L7 정책으로 RFC1918 `:443`, 미허가 S3 경로, 비허용 Temporal RPC를 차단한다.
- **GitHub 반영·리뷰 정책**:
  - 코딩·리뷰 에이전트는 구조화된 JSON(`TriageResult` / `ImplementResult` / `CodexPrReviewOutput`)만 반환하고, `control-worker`가 S3 `git bundle` 및 시각 증거를 검증한 뒤 베어 미러를 통해 push/PR/리뷰/라벨(`LABEL_CATALOG`)을 반영한다.
  - `merge`는 사람이 소유한다(`bulgasaribot`은 `merge_ready` 상태 도달 시 PR을 `@project_owner`에게 할당하고 알림 댓글을 게시한 뒤 수동 머지를 대기한다).
  - PR 리뷰 규칙: `isac322/flareway`(`main`), `isac322/krema`(`master`) 등 ruleset `issue-agent review`가 활성화되어 있으면 `haechibot`의 `issue-agent/review` status가 `success`여야 merge할 수 있다(아래 `res-cc-lb-ruleset.tf` 참고).
  - 레거시 `n8n` + `HAPI`(`issue-agent` / `issue-agent-runner`) 스택은 Temporal `agent-platform` 전환 및 전 항목 Live QA 통과 후 완전히 폐기되었다.

## GitHub Pages custom domain

`1-provision/env/backbone`의 `res-cc-lb.tf`·`res-cc-lb-pages.tf`는 `isac322/cc-lb` 저장소 설정, `cc-lb.bhyoo.com` DNS-only CNAME, GitHub Pages(`build_type = "workflow"`)를 소유한다. 사이트 빌드·배포는 이 Terraform이 아니라 cc-lb 저장소의 별도 Pages workflow가 소유한다. 그 workflow는 저장소가 public이고 `master`에서 실행될 때만 Pages 설정·배포 단계를 실행하므로 공개 전에는 배포하지 않는다. Terraform 변경은 PR과 owner의 merge 승인을 거치고, 저장소를 public으로 바꾸는 첫 apply는 공개 전 선행 조건이 모두 끝난 뒤에만 실행한다.

Secret scanning과 push protection은 `terraform_data.cc_lb_secret_scanning`이 public 전환 뒤에 켠다. Provider 6.13.0은 저장소의 다른 설정을 먼저 PATCH하고 visibility를 나중에 바꾸므로, 같은 `github_repository` 블록에서 두 보안 기능을 켜면 아직 private인 저장소에 요청해 422로 실패한다. 공개 전환과 보안 활성화의 의존 순서를 분리하고, apply 뒤 저장소의 `security_and_analysis`에서 두 기능이 `enabled`인지 확인한다.

HTTPS 강제는 별도 apply로 나눈다. GitHub은 DNS가 전파되고 도메인 확인이 끝난 뒤에야 custom domain 인증서를 발급하므로, 인증서 없이 HTTPS를 강제하면 API가 실패한다.

1. `local.cc_lb_pages_https_enforced = false` 상태로 apply해 저장소·DNS·Pages를 만든다. 이 단계에서 `terraform_data.cc_lb_pages_https`는 생성되지 않는다. Provider 6.13.0은 Pages 생성 시 빈 cname을 기록할 수 있다. 그 결과 다음 plan에 Pages `cname`을 `cc-lb.bhyoo.com`으로 설정하는 변경이 실제로 나타날 때만 그 plan을 한 번 더 apply한다. 변경이 없으면 추가 apply하지 않으며, 실패한 run은 원인 확인 없이 다시 실행하지 않는다.
2. `GET /repos/isac322/cc-lb/pages`에서 `cname`이 `cc-lb.bhyoo.com`이고 `https_certificate.state`가 `approved`이며 `https_certificate.domains`에 같은 도메인이 있는지 확인한다.
3. 확인이 끝나면 후속 PR에서 local을 `true`로 바꾸고 apply한다. 이 단계는 `cname`과 `https_enforced: true`를 한 번의 Pages PUT으로 보낸다. Provider는 `https_enforced`만 바꿀 때 cname을 지우기 때문이다.

sleep·retry·실패 무시·fallback으로 인증서 대기를 대신하지 않는다. 2번 확인 조건을 만족하지 못하면 3번을 보류하고 차단 상태로 남긴다.

계정 수준 GitHub Pages 도메인 확인은 개인 계정용 provider/API가 없어 승인된 경우에만 GitHub 계정 화면에서 요청·검증한다. `res-cc-lb-pages.tf`의 TXT 레코드는 그 화면이 발급한 공개 DNS 챌린지를 IaC로 관리하며, DNS 전파 확인 후 같은 계정에서 검증한다. 저장소 visibility·Pages cname·HTTPS 설정은 UI로 변경하지 않는다.
Search Console의 cc-lb Domain 속성도 본인 계정에서 발급한 공개 TXT 챌린지를 같은 파일로 관리한다. Google 로그인·속성 확인·sitemap 제출은 승인된 계정으로 처리하며, Google Analytics 스크립트나 기존 GCP ADC 설정을 추가·변경하지 않는다.

Bing에서 Search Console Domain 속성 가져오기가 바로 제공되지 않으면 등록된 같은 사이트의 CNAME 확인 방식을 쓴다. `res-cc-lb-pages.tf`는 Bing 화면이 발급한 상대 alias를 cc-lb 사이트 호스트 아래에 DNS-only CNAME으로 관리한다. 적용 후 공개 DNS가 `verify.bing.com`으로 해석되는지 확인한 뒤 같은 본인 계정에서 Verify하고 sitemap을 제출한다.

`res-cc-lb-web-analytics.tf`는 기존 `cloudflare.web_analytics` provider를 재사용해 cc-lb 사이트와 `PUBLIC_ANALYTICS_TOKEN` Actions 변수를 관리한다. 변수 값은 HTML에 공개되는 site beacon token이며 관리 API 자격증명이 아니다. DNS-only Pages 사이트는 자동 삽입을 사용하지 않고, 사이트 workflow가 public `master` 빌드에만 이 값을 전달한다.

`res-cc-lb-ruleset.tf`는 기본 브랜치에 걸린 기존 `default` ruleset(id `17108968`)을 import해 관리한다. 대상(`~DEFAULT_BRANCH`), `active` 적용, 삭제·non-fast-forward 금지, 비-strict 상태 검사(`strict_required_status_checks_policy = false`), 생성 시 미적용(`do_not_enforce_on_create`), bypass actor 없음은 기존 설정을 유지하고 required status check 이름만 현재 CI job에 맞춘다. GitHub Actions(app id `15368`) 검사는 `fmt`, `cargo-deny`, `nextest-cov`, `clippy (sqlite)`, `clippy (postgres)`, `e2e`, `promtool`, `guard crate versions`, `positioning metadata parity`, `verify server release artifacts`이고, 리뷰 App(app id `5118831`)의 `issue-agent/review`도 필수다. 예전 검사와의 대응은 다음과 같다. `audit-redaction-lint`는 `fmt`에, `nextest`·`cargo-llvm-cov`·`Postgres integration`은 `nextest-cov`에 합쳐졌고, `matrix`는 `e2e`로 이름이 바뀌었으며, 예전 musl `verify` workflow는 제거됐다. `verify server release artifacts`는 일반 PR에서 skip되며 GitHub은 skip된 필수 검사를 통과로 본다. CI job 이름을 바꾸는 cc-lb 변경은 이 파일의 context도 같은 변경 주기에 갱신해야 하며, 그렇지 않으면 이후 PR의 merge가 막힌다.

## Ansible ownership boundary

Legacy host-management playbook은 `[ansible_managed]`만 target으로 삼는다. Commit까지
끝난 호스트는 `[nix_managed]`로 옮기며, 현재 `n2p1`, `n2p2`, `rpi4`, `rock5bp`, `macmini`, `rpi5`가 여기에 속한다.
두 ownership group은 `homelab`의 child로 남고 `backbone` 같은 topology group도
유지하지만, Nix-managed host에는 Ansible SSH 연결이나 remote task를 실행하지 않는다.

`etc-hosts`는 모든 Ansible-managed host가 포함된 실행만 허용하고 `--limit`을
거부한다. Managed host 하나라도 fact gathering에 실패하면 어떤 `/etc/hosts`도
쓰기 전에 전체 play를 중단한다. Nix-managed host entry는 연결이나 facts 없이
inventory의 `[nix_managed]`와 `ansible_host`에서 `hosts_dns_hostname`으로 정적으로
추가한다. Legacy WireGuard playbook은 Nix의 encrypted identity와 PSK를 읽을 수
없으므로 fact gathering이나 remote mutation 전에 전체 play를 fail closed한다.
Peer 변경은 `nix run .#rollout-peers -- <host>`로 수행한다. K3s binary/version
rollout은 계속 Rancher `system-upgrade-controller`가 소유한다.

### Graceful node shutdown

K3s node 6대(`n2p1`, `n2p2`, `rpi4`, `rpi5`, `rock5bp`, `macmini`)는 priority별로 순차 종료한다. 일반 workload(priority 0)는 60초, CSI(priority 900000000 이상)는 45초, `system-cluster-critical`은 30초, `system-node-critical`은 45초다. 현재 일반 Pod의 표준 종료 예산은 최대 30초이고 CSI node Pod는 30초와 `preStop`/volume unmount 작업을 사용한다. 전체 kubelet 예산은 180초이며 logind `InhibitDelayMaxSec=195s`가 15초의 감지·해제 여유를 둔다.

CNPG의 1800초와 Prometheus의 600초 종료 예산은 일반 reboot에 그대로 반영하지 않는다. 이를 반영하면 모든 node의 machine-wide inhibitor가 30분 이상으로 늘어난다. 해당 workload가 있는 node의 계획 유지보수는 CNPG switchover와 `kubectl drain`으로 처리한다. `n2p1`, `n2p2`에서는 unattended-upgrades의 같은 이름 30초 drop-in을 `/dev/null`로 마스킹한다. `activate`는 logind를 먼저 재시작한 뒤 K3s를 재시작하며, `verify-host`는 merged logind 값, kubelet inhibitor, API의 active priority별 kubelet config를 확인한다.

구성 적용 후 일반 재부팅은 `systemctl reboot`를 사용한다. 이 경로는 kubelet의 정상 Pod 종료 기회를 제공하지만 PDB eviction, 대체 Pod의 Ready 완료, 단일 replica 무중단, local PV 이동을 보장하지 않는다. 먼저 `n2p1`, `n2p2`에서 검증하고 control-plane/etcd node는 quorum을 위해 항상 한 번에 하나씩 재부팅한다. `reboot -f`와 `systemctl reboot --force`는 사용하지 않는다.

K3s server(`rpi4`, `rpi5`, `rock5bp`)는 `kube-controller-manager-arg: terminated-pod-gc-threshold=20`으로 끝난 Pod를 정리한다(`nix/modules/linux/k3s-host.nix`). 기본값 12500에서는 재부팅·eviction으로 끝난 ReplicaSet Pod가 사라지지 않는다. PodGC는 20개를 넘는 만큼 evicted Pod부터, 그다음 오래된 순서로 지운다. 14일간 Job Pod 최대치는 14개였다. 이 값은 `/etc/rancher/k3s/config.yaml`에 들어가므로 해당 host의 다음 `homelab-host` rollout(activate가 K3s를 재시작)에서 적용된다. 그 전의 일반 재부팅은 기존 config로 다시 올라온다.

K3s server는 내장 `local-storage`(local-path-provisioner와 `local-path` StorageClass)를 `disable`한다. 기본 StorageClass는 pillar-csi `ssd-ha`이며, PillarStorageClass가 StorageClass annotation을 지정할 수 없어 `apps/objects/pillar-csi/default-storageclass.yaml`이 server-side apply로 `storageclass.kubernetes.io/is-default-class` annotation만 붙인다. `disable`된 server는 시작할 때 자기 `/var/lib/rancher/k3s/server/manifests/local-storage.yaml`이 만든 리소스(Deployment, ConfigMap, ServiceAccount, ClusterRole/Binding, StorageClass)와 Addon을 지우고 파일도 삭제한다. 실행 중인 다른 server는 manifest의 mtime이 바뀌지 않으면 다시 적용하지 않지만, 옛 config로 다시 시작하면 시작 시점에 모두 다시 만든다. 그래서 세 server 모두 새 `/etc/rancher/k3s/config.yaml`을 둔 뒤 재시작한다.

## Verification

```bash
nix flake check --all-systems --no-build
nix build .#checks.x86_64-linux.topology .#checks.x86_64-linux.migration-contracts --no-link
python3 nix/scripts/check-topology.py
python3 nix/scripts/check-migration.py
bash -n nix/scripts/adopt-host nix/scripts/decommission-host nix/scripts/homelab-host nix/scripts/k3s-handoff nix/scripts/provision-host nix/scripts/render-macbook-wireguard nix/scripts/rollout-peers nix/scripts/wireguard-secrets
```

실호스트에서는 새 SSH session, effective sshd config, synchronized system clock, WireGuard public key/peer/AllowedIPs/handshake, firewall INPUT/FORWARD policy와 Cilium/Samba/NetBIOS rules, K3s version/Ready/etcd, persistent rollback timer 상태를 확인한다. 기존 Ansible 코드는 전체 topology를 inventory input으로 유지하되, `[nix_managed]` 호스트에는 remote task를 실행하지 않는다.
