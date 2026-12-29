# Storage integrity: 탐지와 디버깅 (#385)

## 목적

[#385](https://github.com/isac322/homelab/issues/385): rock5bp의 ZFS pool `hot-data` zvol에 kernel storage target 경로(과거 LIO iSCSI, 현재 pillar-csi StorageClass `ssd-ha`의 nvmet-tcp)로 쓴 데이터가 드물게 조용히 손상된다. 관측 빈도는 쓰기 약 90–150 GiB당 1건이다. ZFS checksum과 scrub은 깨끗하고, application CRC(Prometheus/Thanos TSDB)만 손상을 알아챈다.

손상 모양:

- 파일 길이는 그대로다.
- 2–20바이트 구간이 ±2/±4바이트 밀리고 빈 자리가 0으로 채워지거나, 같은 파일의 다른 위치 바이트가 복사되어 있다.

지금까지 확인한 것:

- lz4 압축은 필요조건이 아니다(`compression=off`에서도 발생).
- rock5bp에서 zvol에 직접 쓴 900 GiB(zvol 450 GiB + 비-ZFS 450 GiB, 2026-10-06)에서는 0건이다.
- rock5bp 안에서 nvmet target을 loopback으로 거친 경로도 0건이다(2026-10-07, arm마다 약 453 GiB: zvol 직접, nvmet digest 없음, nvmet header·data digest 사용). digest 오류도 없었다. 10-05 A/B의 `compression=off` 발생률이면 nvmet arm에서 약 5건이 나와야 하고, 0건일 확률은 0.6%다.
- 따라서 ZFS, nvmet target, rock5bp RAM/CPU만으로는 재현되지 않는다. 재현된 경로에만 있던 것은 원격 initiator(macmini 등)와 그 사이 네트워크(rock5bp의 vendor `r8125` NIC 포함)다. 3–5월 Prometheus가 rock5bp에 있을 때 난 손상은 iSCSI가 loopback으로 연결됐을 것이라는 추정에 기대고 있어 확인되지 않았다.

아래 장치는 기존 구조를 바꾸지 않고 손상을 상시 탐지하고 증거를 남기기 위한 것이다.

## 이어받기 (어느 세션이든 여기서 시작)

`StorageIntegrity*` 알림, Thanos/Prometheus 블록 손상, pillar-csi volume의 checksum 불일치를 보면 이 절부터 읽는다. #385의 최신 상태는 이 문서와 [#385 댓글](https://github.com/isac322/homelab/issues/385)에 있다.

**현재 상태 (2026-12-28): 해결, #385 종료.** #385는 서로 다른 두 결함이었다. 둘 다 고쳐서 2026-12-27 01:32 KST 재부팅으로 rock5bp에 적용했다. 새 손상이 나오면 #385를 다시 열고 아래 counter부터 본다.

- 종료 근거는 아래 두 결함의 수정 전후 비교 시험이다. Canary 0건은 근거가 아니다. 결함 A는 2026-10-11 IRQ 고정으로 이미 드물었고 결함 B는 재부팅 때만 나서, 수정 전인 12월 6–26일에도 canary는 0건이었다.
- 수정 뒤 34.6시간 동안 평소 트래픽(RX IRQ는 A55)에서 끝이 늦은 frame 12건을 드라이버가 모두 고쳤다. `rx_fcs_bad`는 0이다. 원인은 남아 있고 드라이버가 막는 것이므로, `r8125` 버전을 올릴 때 이 패치를 빼면 안 된다.
- 2026-12-28 12:14 KST에 `r8125-dkms 9.014.01-isac5`로 올리고 재부팅했다(#652, #654). 2026-12-29 19:52 KST부터는 `9.014.01-isac7`(#660, #661)과 커널 `6.1.84-10+isac.9`(#664)를 쓴다. FCS 검사는 그대로다.
- 드라이버를 되돌리려면 GitHub release `r8125-dkms-9.014.01-527bcbe5-isac.<N>`의 이전 package를 받아 `apt-get install --allow-downgrades`로 설치하고 재부팅한다. `isac3`보다 낮은 버전에는 FCS 검사가 없다.

**결함 A: 수신 frame 끝에 이전 버퍼 내용이 남는다 (10월의 바이트 손상).**

- 위치: `r8125_n.c`의 `rtl8125_rx_interrupt()`. Descriptor의 `DescOwn`이 꺼진 것만 보고 frame 전체가 메모리에 있다고 여겨 바로 복사하고, 복사본을 검사하지 않는다. `r8169`도 같은 방식이다.
- ±2/4/6바이트 shift도 같은 결함일 가능성이 높다 [INFERENCE]. 남은 이전 바이트 중 우연히 TCP checksum이 맞는 것만 application에 도달한다.
- 패치: `tools/r8125-dkms/patches/0003-check-received-frames-against-their-fcs.patch`. 복사한 frame을 NIC가 함께 저장한 FCS로 검사하고, 틀리면 버퍼를 다시 읽는다. `rx_fcs_check=1`(기본)은 다시 읽고 세기만 하고, `2`는 끝까지 틀린 frame을 버리고, `0`은 끈다.
- VM 시험(`tools/r8125-dkms/test/run.sh`, 실제 수신 함수 + 가짜 NIC): 끝부분을 늦게 쓰면 기존 코드는 주입한 약 4,000건 중 3,500–4,000건을 손상된 채 올렸고, 패치는 0건이었다. 정상 frame의 손실과 손상은 0건이었다. 추가 비용은 1518바이트 frame당 A55 약 450 ns, A76 약 80 ns다(rock5bp userland 측정).
- 실기 확인 (2026-12-27 00:20 KST): 끝부분은 사라지지 않고 **늦게 보인다**. 기존 드라이버 그대로 RX queue 3만 A76 코어(cpu6)로 30초 옮기고 macmini에서 TCP로 1.4 GiB를 받아 손상 32건을 잡았다.
  - 32건 모두 복사본은 틀렸고, 같은 버퍼를 cache 정리 후 다시 읽으니 보낸 원본과 바이트 단위로 같았다. 다시 읽기는 복사 뒤 4–12 µs에 끝났다. 끝까지 틀린 frame은 0건이다(95% 상한 8.9%).
  - 틀린 바이트는 이전 내용을 아는 31건 모두 같은 버퍼의 이전 내용이었다. 28건은 한 64바이트 cache line 안에 새 바이트와 이전 바이트가 섞여 있어, line 전체가 낡은 CPU cache라는 설명과 맞지 않는다.
  - conntrack INVALID drop도 정확히 32개, 같은 바이트 수만큼 늘었다. 운영 frame의 손상은 보이지 않았다.
- 패치 적용 뒤 같은 시험 (2026-12-27 01:46 KST, `r8125-dkms 9.014.01-isac3`): RX queue 1을 5분 동안 cpu6으로 옮기고 14.0 GiB를 받았다. 끝이 늦은 frame 39건을 드라이버가 모두 첫 다시 읽기(2 µs)에서 고쳤다(`rx_tail_late` 39, `rx_fcs_bad` 0). 관찰 모듈이 검사한 1,095만 frame 중 손상된 채 올라간 것은 0건이고, conntrack INVALID drop도 0건이었다. 패치 전에는 1.4 GiB에서 32건이 손상된 채 올라갔다.
- 미확인: NIC와 RK3588 중 어느 쪽이 원인인지, 쓰기가 늦게 도착하는지 도착한 쓰기가 늦게 보이는지, A55에서 드물게 나는 손상도 같은지. NIC 교체가 해결책이라는 보장은 없다.
- 관찰 모듈: `tools/r8125-dkms/observer/`의 `rxtail_observer`는 드라이버 교체와 재부팅 없이 복사본과 RX 버퍼를 비교해 `late`(다시 읽으니 맞음)와 `persistent`(50 µs 동안 틀림)를 구분한다. 결과는 `analyze.py`로 읽는다. 2026-12-26 19:51-22:29 KST에 rock5bp(RX IRQ는 A55)에서 돌려 2,031만 frame을 검사했고 손상은 0건이었다. 이 RX 양에서는 1건도 기대하기 어려우므로 결론은 없다. 커널 오류는 없었고, `rx_missed`는 모듈이 있을 때 시간당 약 3,700개, 내린 뒤 90분 동안 약 6,300개였다. 지금은 내려가 있다. 빨리 재현하려면 위처럼 queue 하나만 A76으로 옮긴다. TCP는 4-tuple, UDP는 IP만으로 queue가 정해진다. 끝나면 stream을 먼저 멈추고 IRQ를 `0-3`으로 되돌린다. NIC와 RK3588 중 어느 쪽 문제인지는 이 모듈로 알 수 없다.
- Counter 보는 법: A55 IRQ 고정을 유지한 채 `ethtool -S eth0`을 본다. RSS key는 부팅마다 바뀌므로 A76 시험을 다시 할 때는 `ethtool -x eth0`의 key로 queue를 다시 계산한다. `rx_fcs_seen`은 1이어야 한다. `rx_tail_late`는 다시 읽어 맞은 frame 수이고, 그중 `rx_tail_late_fcs`는 FCS만 늦어 내용은 처음부터 맞던 것이다. 둘의 차가 패치가 고친 손상이다. `rx_fcs_bad`가 늘면(`rx_fcs_no_budget` 제외) 다시 읽기로는 고쳐지지 않는 경우가 있다는 뜻이고, 그때 `rx_fcs_check=2`를 검토한다. `rx_fcs_unchecked`는 검사하지 못한 frame 수다.

**결함 B: target이 재부팅하면 완료 응답한 쓰기가 사라진다 (12월 3일의 이전 데이터).**

- 원인: `sync=standard` zvol에서 nvmet은 아직 디스크에 없는 ZFS txg(최대 약 5초)의 쓰기에도 완료 응답을 보낸다. 종료 과정에 txg를 내리는 단계가 없고, 살아 있는 initiator는 응답받은 쓰기를 다시 보내지 않는다. 재연결 뒤의 `fsync`는 성공한다.
- VM 두 대(ZFS 2.4.5, nvmet-tcp, digest 사용)에서 재현했다. 12월 3일 사건이 정확히 이 순서였다는 증명은 아니다.

| 조건 | 사라진 완료 응답 쓰기 |
|---|---|
| 정상 재부팅 3회 | 11.0–14.4 MiB, 항상 마지막 3.8–5.0초의 연속 구간 |
| 1초마다 flush | 마지막 flush 다음 쓰기부터 정확히 사라짐 |
| 쓰기 중 `zpool sync` 후 재부팅 | 6.75 MiB |
| 종료 마지막에 완료 응답을 막고 `zpool sync`(아래 hook), 5회 | 0 |
| 종료 마지막에 link를 내리고 `zpool sync`, 5회 | 0 |
| 같은 방식, 전원 차단 | 13.75 MiB (hook이 실행되지 않음) |
| `sync=always`, 전원 차단 3회와 정상 재부팅 1회 | 0 |

- 고친 방법: `homelab.zfsShutdownSync`(`nix/modules/linux/zfs-shutdown-sync.nix`)가 systemd-shutdown hook을 설치한다. Hook은 마지막 unmount 뒤, 재부팅 직전에 다른 host로 가는 4420 응답을 iptables로 막고 모든 pool을 동시에 `zpool sync`한다. 응답을 막은 뒤에는 어떤 쓰기도 완료된 것으로 보이지 않으므로, initiator가 저장됐다고 아는 쓰기는 모두 sync에 포함된다. 멈춘 pool은 최대 60초만 기다린다.
- 막지 못하는 것: panic과 전원 차단(이때도 막으려면 `sync=always`가 필요하고 쓰기가 느려진다), iptables나 `zpool sync`의 실패, 60초 안에 끝나지 않은 sync, IPv6로 연결한 initiator(현재 nvmet port는 IPv4만 연다). 실패해도 재부팅은 진행된다.
- nvmet namespace를 끄는 방법은 initiator에 I/O 오류를 내므로 쓰지 않는다.
- 실기 확인 (2026-12-27 01:34:55 KST 재부팅): macmini가 시험용 zvol에 5 MB/s로 쓰는 동안 재부팅했다. 01:34:55.8에 쓴 block까지 빈틈없이 남았고, initiator가 응답을 받지 못하기 시작한 시각과 약 1초 안에서 일치한다. 완료 응답 기록은 재연결 실패로 잃어 유실 0을 직접 대조하지는 못했다. 이 재부팅을 걸친 canary의 불일치는 0건이다.
- 두 번째 재부팅 (2026-12-28, target 중단 12:14–12:16 KST): 걸친 canary 객체의 hash는 원본과 같았다. 다만 이 객체의 쓰기는 target이 멈추기 약 2분 전에 끝났으므로(3 MB/s로 계산) 결함 B의 시험은 아니다.
- 확인: `ls -l /usr/lib/systemd/system-shutdown/homelab-zfs-shutdown-sync`. Hook의 결과는 재부팅 직전에 kernel log로만 나가므로 console에서만 보인다.

**2026-12-04 기록:** 12월 3일 storage target의 재부팅을 걸쳐 쓴 canary PVC에서 두 번 이전 데이터가 읽혔다. 10월의 NIC tail splice와 다른 모양이다. 두 건은 원격 initiator의 XFS → pillar-csi NVMe/TCP → `hot-data` zvol 경로에서 났다. Initiator는 재부팅하지 않았다.

- 17:50 KST (17:40:17 target 종료 직후): 두 번의 `O_DIRECT` hash가 같았고, S3에서 다시 읽은 hash는 manifest와 같았다. 첫 차이는 522,551,296바이트(16 KiB 경계)였다. 여기서 시작하는 256 KiB는 canary가 이전에 검증한 다른 Thanos 객체의 동일 위치 데이터와 완전히 일치했다.
- 21:35 KST (21:23:37 target 종료 직후): 첫 차이는 138,149,888바이트(16 KiB 경계)였다. 로컬 sample 256 KiB에 원본과 다른 CRC32C 정상 Thanos chunk 397개가 이어져 있었다. 이전 객체는 식별하지 못했다. Canary가 report를 만드는 중 96 MiB 한도로 OOM 종료되어 전체 hash와 JSON은 남지 않았다.
- 두 offset을 3 MB/s download 시작 시각에 대입하면 각각 target 종료 1.5초, 1.8초 전이다. 원본 객체는 이후 canary에서 다시 통과했다. NVMe/TCP digest나 ZFS checksum 오류는 없었고, 두 사건은 object-storage/pillar-csi default-deny 적용 전에 발생했다. 새 Thanos sidecar의 업로드도 두 사건보다 늦다.
- Canary는 재연결 뒤 download를 마치고 `fsync`에 성공한 다음 `O_DIRECT`로 읽었다. Zvol은 `sync=standard`, `volblocksize=16K`, `buffered_io=0`이고, 양쪽 queue는 write-back/FUA, target은 `VWC=1`이었다. XFS에는 barrier를 끄는 옵션이 없었다. 재부팅을 거친 쓰기가 이전 데이터로 남았지만, 재부팅 전 쓰기 완료 응답 여부나 FLUSH가 어느 지점까지 도달했는지는 당시 trace가 없어 미확인이다.
- PostgreSQL 두 인스턴스의 데이터/WAL, Prometheus, Thanos store-gateway는 같은 target의 loopback NVMe/TCP를 쓴다. Thanos compactor, Loki, S3 gateway는 원격이다. 이번에 직접 확인한 손상은 canary PVC에 한정된다. 정상 Pod 상태나 완료된 ZFS scrub으로 DB와 bucket의 내용까지 검증한 것은 아니다.
- `zpool status -v`: 모든 pool이 `ONLINE`, READ/WRITE/CKSUM 0. HDD pool의 12월 scrub은 82.21%에서 멈췄고 `0B repaired`였다. 완료된 scrub이 아니다.
- 이 뒤의 검증 결과는 위 결함 B에 있다.

**2026-12-14 갱신:** target 변경과 재부팅이 있었다. 재부팅 구간을 포함한 canary 결과는 아직 정상이다.

- Target 변경: 커널 `6.1.84-10+isac.4` → `isac.7`(BTF·`INET_DIAG_DESTROY`만 추가, nvmet-tcp 소스 동일), OpenZFS 2.4.1 → 2.4.5. 옛 `-999` 커널용 `nvmet-tcp-target-dkms`를 제거했다.
- 재부팅: 12:42 KST(정상 종료), 13:25 KST(`zpool export temporal`이 D 상태로 멈춰 shutdown timeout을 거쳐 종료). 첫 부팅 뒤 TerraMaster USB 인클로저 bay가 하나도 enumerate되지 않아 `nas`가 약 12:42–13:05 동안 import되지 않았다. 이 사이 `nas` 위 volume(`immich-data`, `versitygw-hdd-data`)을 쓰던 initiator에 I/O 오류가 났다. 두 번째 부팅에서는 네 bay가 모두 바로 보였다.
- Canary: 2026-12-14 05:00–13:40 KST(8시간) `mismatch` 0, 검증 32.5 GiB. 12월 3일처럼 재부팅을 걸쳐 쓴 데이터에서 나는 사건을 계속 본다.
- r8125 driver 감사: 운영 driver는 패치한 `9.014.01-3`(ewaldc 기반)을 유지한다. awesometic 9.018.00은 `PAGE_REUSE`의 DMA sync 순서 버그를 고쳤지만(c34f239) arm64 skb headroom이 0이다. 어느 driver도 tail splice를 고친다는 근거가 없다. 다음 단계는 위 결함 A의 FCS 패치 시험이다.

**10월 조사(2026-10-11):** 작은 손상의 원인은 rock5bp의 NIC(RTL8125B, RK3588 PCIe) 수신 경로로 좁혀졌다. 2026-10-08..11 factorial 실험(driver 교체 r8125/r8169, Relaxed Ordering, rx checksum, 손실 유도, 수신자 교체)으로 확인했다.

- 손상 모양: full-size(1514바이트) frame의 마지막 10바이트(payload 1448바이트의 마지막 부분)가 같은 stream의 다른 데이터로 채워지고 TCP checksum이 달라진다("tail splice"). AF_PACKET 포착에서 이 모양이 우세했고(r8169 86개 중 14, r8125 12개 중 8) 세 sender 모두에서 나왔다.
- driver 무관: out-of-tree `r8125` 9.014.01과 in-tree `r8169`(6.1) 둘 다에서 나온다. PCIe Relaxed Ordering도 무관하다(꺼도 발생). 수신자를 macmini로 바꾸면 1503 GiB에 0건이므로 sender·스위치·공통 경로는 아니고 rock5bp 수신 경로 특정이다.
- 참고 사건: 2026-10-08 06:00 KST iSCSI(rpi5 `iscsi_tcp` → rock5bp LIO → `nas` HDD zvol) 경로에서도 같은 손상이 났다. versitygw가 받을 때 계산한 CRC64가 원본과 같았으므로 손상은 그 뒤 구간에서 생겼다. pool·프로토콜·initiator가 달라도 같은 모양이다.
- 정상 상태에서는 TCP checksum이 막는다. conntrack(`nf_conntrack_checksum=1`)이 CHECKSUM_UNNECESSARY가 아닌 packet의 checksum을 검증하고 INPUT의 `--ctstate INVALID -j DROP`이 TCP 전에 버리므로, application까지 오지 않고 `TcpInCsumErrors`는 0이다. Sender가 재전송한다. 1500바이트 frame 기준 실측 rate는 100 GiB당 r8169에서 약 280, r8125에서 약 406이다.
- Application까지 새는 것은 checksum-neutral 손상뿐으로 실측 100 GiB당 약 0.07–0.2다. 캠페인의 baseline 사건은 우연히 checksum이 유지된 10바이트 복사 2건과, checksum이 보존되는 짝수 바이트 shift(±2/4/6, 0 padding으로 이동) 8건이다. Shift 사건이 같은 기제인지는 미확증이다.
- 배제·불요(코드·증거 확인): ZFS 2.4.1 zvol 경로·ZFS 압축, nvme-tcp/nvmet-tcp와 LIO target 코드·DKMS patch, 6.1.84 TCP·GRO 경로, initiator 소프트웨어, 송신 측(macmini 수신자는 rock5bp sender 포함 같은 sender에서 clean), 케이블·PHY(FCS 오류 0), PCIe 링크(LCRC·RASDES 카운터 0)·Relaxed Ordering, arm64 DMA 코드, Cilium BPF, 온도·전원, rock5bp CPU/DRAM copy(9.7 TiB 검사 0건), TCP 손실 복구(1% 유도 손실에서 0건).
- 기제 추정 [INFERENCE]: RTL8125B + RK3588 PCIe의 non-coherent DMA에서 frame의 마지막 DMA write가 처리 시점에 CPU에 보이지 않는다. 2026-10-05 사건의 "정확히 256×1448바이트 전 데이터 복사"는 ring 한 바퀴 전 같은 RX buffer의 stale byte와 일치한다.
- 조치: pillar-csi v0.5.4부터 모든 pillar volume이 NVMe/TCP header·data digest를 쓴다. 캠페인 중 digest error 2건(실험 arm n1 1건, 운영 volume 1건 — rpi5 host, controller reset 후 write 재시도됨)을 잡았다. Digest가 없던 iSCSI 경로는 모든 volume을 pillar-csi로 옮긴 뒤 제거했다. TLS와 S3 SigV4 streaming도 본문 손상을 잡는다.
- 완화: rock5bp의 `eth0` IRQ 전부를 A55 cluster(cpu0-3)에 고정한다. 4회 약 161 GiB에서 tail splice가 약 200분의 1로 줄었다. 설치·검증·rollback은 아래 "eth0 IRQ 고정 (rock5bp)" 절.
- 주의: rock5bp에서 r8169를 쓸 때 rx checksum을 끄지 않는다. r8169는 checksum이 꺼지면 모든 packet을 CHECKSUM_UNNECESSARY로 표시해 kernel이 아무것도 검증하지 않고, 실험에서 손상이 100 GiB당 약 282건으로 application까지 도달했다.
- 결함 A의 패치 시험으로 결론이 나지 않을 때의 실험(승인 필요): hardware isolation — PCIe MPS/MRRS 변경, PCIe Gen1 강제, RX buffer alignment 변경, 다른 NIC(USB 또는 M.2 i226) 장착.
- 상시 감시: `prometheus/storage-canary`가 rock5bp가 아닌 노드에서 `ssd-ha` volume에 하루 약 120 GiB를 쓰고 검증한다. Digest가 켜진 지금은 canary mismatch보다 `dmesg`의 `digest error`가 먼저 드러날 가능성이 크다.

**숨은 손상률 측정·실험 장비:**

- rock5bp에서 conntrack INVALID counter로 잰다: `iptables -L INPUT -v -x`의 `ctstate INVALID` DROP rule packet 수를 구간 전후로 읽고 `100 × Δpkts / Δ수신 GiB`를 계산하면 100 GiB당 rate가 나온다. `TcpInCsumErrors`는 0을 유지하므로 상시 신호는 이 counter다(AF_PACKET 캡처는 손상 모양을 확인하는 데 쓴다). Bulk 수신 중에는 drop이 full-size frame에서 나오는지 `pkts`와 `bytes` 증가분으로 확인한다.
- 2026-10-08..11 실험 harness는 rock5bp의 `/root/exp385`에 있다(검증 receiver, sender script, NVMe/TCP arm n0/n1). 제거할 것: nvmet subsystem `nqn.2026-10.io.exp385:n0`/`n1`, zvol `fast/exp385-n0`/`n1`, HOMELAB_PILLAR chain의 comment `exp385-armT` ACCEPT rule(tcp dport 39385), rock5bp·n2p2·rpi5·macmini의 `~/exp385`.

**알림을 받으면 순서대로:**

1. 커널 로그를 저장한다(아래 runbook 1). rock5bp의 journal은 nvmet 로그가 많아 약 6일 치만 남는다.
2. Loki에서 `MISMATCH` 줄을 찾고(runbook 2) evidence를 꺼낸다(runbook 3).
3. #385 signature와 비교한다(runbook 4). 같은 손상이면, 지금까지 나온 결론과 다른 점(node, digest 여부, 위치)이 무엇인지 본다.
4. #385에 결과를 댓글로 남기고(runbook 5), 결론이 바뀌면 이 절의 "현재 상태"를 고친다.

**접근 방법:**

| 대상 | 방법 |
|---|---|
| Cluster | `kubectl --context homelab-backbone` |
| Node SSH | `nix eval --raw .#topology.nodes.<host>.sshTarget`가 주는 `bhyoo@<IP>`(rock5bp `192.168.219.6`, rpi5 `.5`, rpi4 `.7`, macmini `.8`, n2p1 `.3`, n2p2 `.4`). Hostname은 해석되지 않는다. |
| Prometheus/Thanos | `kubectl --context homelab-backbone get --raw "/api/v1/namespaces/prometheus/services/thanos-query:9090/proxy/api/v1/query?query=<urlencoded>"`. Port-forward는 rock5bp kubelet이 불안정할 때 끊긴다. |
| Loki | `kubectl --context homelab-backbone get --raw "/api/v1/namespaces/loki/services/loki:3100/proxy/loki/api/v1/query_range?query=<urlencoded>&since=24h"` |
| Canary evidence | PVC `prometheus/storage-canary`의 `/data/evidence` (runbook 3) |
| 실험 script | rock5bp에서 `tools/storage-canary/zvol-path-experiment.sh` ("원인 좁히기 실험") |

rock5bp는 NAS 상태를 가진 storage node다. 운영 volume, ZFS 설정, nvmet port를 바꾸거나 module을 reload하는 일은 사용자 승인 없이 하지 않는다. 실험은 전용 scratch zvol·NQN·iptables rule(comment 표기)로만 하고 끝나면 지운다(이전: `hot-data/t385-*`·`nqn.2026-10.com.example:t385-*`, #385 캠페인: `fast/exp385-*`·`nqn.2026-10.io.exp385:*`·comment `exp385-armT`).

## eth0 IRQ 고정 (rock5bp)

**이유:** [#385](https://github.com/isac322/homelab/issues/385) 2026-10-11 캠페인에서 RX IRQ와 NAPI가 A76 core(cpu4-7)에서 돌 때 수신 frame의 tail이 stale로 남는 일이 많았다(baseline 약 4–12건/GiB, 대부분 conntrack INVALID로 버려지고 드물게 checksum-neutral 손상이 application까지 샌다). `eth0` IRQ 32개를 모두 cpu0-3(A55, mask `0f`)에 고정하면 4회 약 161 GiB에서 약 200분의 1로 줄었다. 기본 mask `ff`에서는 GIC-ITS가 affinity를 쓸 때나 boot 때 고른 CPU에 따라 노출이 달라진다(RSS RX vector `eth0-0..3` = IRQ 191-194). 원인을 고치는 것이 아니라 발생률을 낮추는 조치이므로 digest와 canary 감시는 그대로 둔다.

**구현:** `nix/modules/linux/irq-affinity.nix`(`homelab.irqAffinity`, `nix/hosts/rock5bp.nix`에서 `eth0`, `[ 0 1 2 3 ]`)가 oneshot `homelab-irq-affinity.service`를 만든다.

- `apply`: `/proc/interrupts`에서 이름이 `eth0` 또는 `eth0-*`인 IRQ를 찾는다. Driver(r8125)는 link를 열 때 IRQ를 요청하므로 최대 120초 기다린다. 각 `/proc/irq/<n>/smp_affinity_list`에 `0,1,2,3`을 쓰고 IRQ 집합이 안정될 때까지 반복한 뒤 `verify`를 실행한다.
- `verify`: 모든 IRQ의 `smp_affinity_list`가 정확히 0-3이고 `effective_affinity_list`가 0-3 안에 있으며 `irqbalance` process가 없어야 한다. 아니면 IRQ별 오류를 journal(stderr)에 남기고 non-zero로 끝나 unit이 `failed`가 된다.
- `reset`(`ExecStop`): 모든 `eth0` IRQ를 `/proc/irq/default_smp_affinity`(`ff`)로 되돌린다.
- `WantedBy=multi-user.target sys-subsystem-net-devices-eth0.device`, `BindsTo=`/`After=sys-subsystem-net-devices-eth0.device`: NIC가 사라지면 unit이 멈추고, 다시 probe되면 device unit이 다시 시작한다. 같은 device의 link down/up은 IRQ descriptor와 사용자가 쓴 affinity를 유지한다. `ExecReload`는 `apply`라 system-manager가 바뀐 unit을 reload로 갱신한다.
- `irqbalance.service`는 mask한다(rock5bp에는 설치되어 있지 않다).

**설치 (full activation 없이, reboot 없이):** firewall unit과 같은 `/usr/local/lib/systemd/system` interim 방식이다(README "Service ownership"). `/etc/systemd/system`에 직접 link를 만들지 않는다. exp385 harness의 `irq` arm이 돌고 있으면 먼저 끝낸다. `rev`는 review된 commit이다. Merge 전 PR branch commit이면 flake URL에 `&ref=<branch>`를 붙인다.

```sh
ssh bhyoo@192.168.219.6
rev=<commit>
sudo -n env PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin rev="$rev" sh -euc '
  unit=homelab-irq-affinity.service
  root=/nix/var/nix/gcroots/homelab-irq-affinity-unit
  dir=/usr/local/lib/systemd/system
  /nix/var/nix/profiles/default/bin/nix --extra-experimental-features "nix-command flakes" --accept-flake-config \
    build --out-link "$root" \
    "git+https://github.com/isac322/homelab?rev=$rev#systemConfigs.rock5bp.config.systemd.units.\"$unit\".unit"
  mkdir -p "$dir/sys-subsystem-net-devices-eth0.device.wants" "$dir/system-manager.target.wants"
  ln -sfn "$(readlink -f "$root")/$unit" "$dir/$unit"
  ln -sfn "../$unit" "$dir/sys-subsystem-net-devices-eth0.device.wants/$unit"
  ln -sfn "../$unit" "$dir/system-manager.target.wants/$unit"
  systemctl daemon-reload
  systemctl start "$unit"
'
```

첫 full activation 뒤 handoff는 README의 firewall 절차와 같다. State의 `.fileTree.files`에 `/etc/systemd/system/homelab-irq-affinity.service`, `/etc/systemd/system/sys-subsystem-net-devices-eth0.device.wants/homelab-irq-affinity.service`, `/etc/systemd/system/system-manager.target.wants/homelab-irq-affinity.service`가 있는지, `.services["homelab-irq-affinity.service"]`가 새 unit store path를 가리키는지, `FragmentPath`가 `/etc/systemd/system/homelab-irq-affinity.service`인지 확인하고, `systemctl reload homelab-irq-affinity.service`와 아래 `verify`가 성공한 뒤에만 `/usr/local` link 세 개를 지우고 `daemon-reload`한 다음 GC root를 지운다.

**검증:**

```sh
systemctl is-active homelab-irq-affinity.service
journalctl -u homelab-irq-affinity.service -b --no-pager   # "32 eth0 IRQs pinned to CPUs 0,1,2,3 (irq:effective 191:0 ...)"
grep eth0 /proc/interrupts                                  # 새 interrupt 수가 CPU0-3 열에서만 늘어야 한다
for i in $(awk '$NF ~ /^eth0(-|$)/ {sub(":", "", $1); print $1}' /proc/interrupts); do
  echo "$i $(cat /proc/irq/$i/smp_affinity_list) $(cat /proc/irq/$i/effective_affinity_list)"
done                                                        # 32줄, 모두 "<irq> 0-3 <0..3 중 하나>"
"$(awk -F'[= ]' '/^ExecStart=/ {print $2}' "$(systemctl show -p FragmentPath --value homelab-irq-affinity.service)")" verify
```

효과 확인은 위 "숨은 손상률 측정"의 conntrack INVALID rate(100 GiB당)를 고정 전후로 비교한다.

**Rollback (reboot 없이):** `systemctl stop`이 `ExecStop=reset`으로 IRQ를 기본 mask `ff`로 되돌린다. 그 뒤 GIC-ITS가 다시 CPU를 고르므로 A76에 놓일 수 있다.

```sh
# interim install 되돌리기
sudo -n env PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin sh -euc '
  unit=homelab-irq-affinity.service
  dir=/usr/local/lib/systemd/system
  systemctl stop "$unit"
  rm -f "$dir/$unit" "$dir/sys-subsystem-net-devices-eth0.device.wants/$unit" "$dir/system-manager.target.wants/$unit"
  systemctl daemon-reload
  rm -f /nix/var/nix/gcroots/homelab-irq-affinity-unit
'
# unit 없이 즉시 되돌리기(unit stop이 실패할 때)
for i in $(awk '$NF ~ /^eth0(-|$)/ {sub(":", "", $1); print $1}' /proc/interrupts); do
  echo ff | sudo -n tee /proc/irq/$i/smp_affinity >/dev/null
done
```

Full activation 뒤에는 `nix/hosts/rock5bp.nix`에서 `homelab.irqAffinity.enable = false`로 새 generation을 activate한다. 그 사이 임시로 끄려면 `systemctl stop homelab-irq-affinity.service`만 해도 되지만 다음 boot, NIC re-probe, activation에서 다시 적용된다.

## 탐지 장치

### Canary

- Deployment `prometheus/storage-canary` (1 replica, `Recreate`). rock5bp에는 두지 않는다. rock5bp에서는 volume이 loopback으로 연결되는데, 이 경로는 2026-10-07 실험에서 재현되지 않았다. 원격 initiator와 네트워크를 거치는 경로를 감시해야 한다.
- Manifests: `apps/objects/storage-integrity/` (ArgoCD Application `argocd/apps/storage-integrity.yaml`)
- Source: `tools/storage-canary/`
- Image: `ghcr.io/isac322/storage-canary` (linux/arm64), `.github/workflows/storage-canary.yaml`가 빌드한다. Tag는 빌드한 commit SHA 앞 12자리이며 manifest는 `tag@sha256:digest`로 고정한다.

동작:

1. 시작 시 Thanos bucket에서 deletion/no-compact mark가 없는 최신 block의 chunk segment 중 256 MiB 이상인 것 6개를 고르고, S3에서 각각 두 번 받아 sha256을 계산해 manifest로 삼는다. 6시간마다, 그리고 download가 not-found를 반환하면 즉시 다시 고른다.
2. 반복마다 Thanos compactor와 같은 코드 경로인 objstore `DownloadFile`로 객체를 pillar-csi `ssd-ha` PVC(`storage-canary`, 4Gi, `/data`)의 `/data/work/<iter>/`에 받는다.
3. fsync, `fadvise(DONTNEED)` 후 `O_DIRECT`로 다시 읽어 sha256을 manifest와 비교한다.
4. 불일치하면 한 번 더 읽고, S3에서 새로 받은 stream을 다시 hash하고, 다른 byte 구간을 diff해 `/data/evidence`에 report와 1 MiB window를 저장한 뒤 `msg=MISMATCH` 로그를 남긴다.
5. iteration 디렉터리를 지운다.

Download와 검증 read가 rate limiter 하나(`-mbps 3`, 3 MB/s)를 공유하므로 하루 약 125 GiB를 검증한다. 관측 빈도대로라면 하루에 약 1건을 기대할 수 있다.

Metrics (`:9090/metrics`, port `metrics`, PodMonitor `storage-canary`):

| Metric | 의미 |
|---|---|
| `storage_canary_verified_bytes_total{arm}` | 검증 완료한 byte 수 |
| `storage_canary_iterations_total{arm,result}` | `result` = `ok` 또는 `mismatch` |
| `storage_canary_errors_total{arm,stage}` | `stage` = `select`, `download`, `fsync`, `verify` |
| `storage_canary_last_verified_timestamp_seconds{arm}` | 마지막 검증 성공 시각(unix seconds) |
| `storage_canary_last_mismatch_timestamp_seconds{arm}` | 마지막 불일치 시각 |
| `storage_canary_source_objects` | 현재 manifest의 객체 수 |

Go/process 기본 collector도 함께 노출한다.

```promql
# 하루 검증량(GiB)
sum by (arm) (increase(storage_canary_verified_bytes_total[1d])) / 2^30

# 최근 7일 불일치 횟수
sum by (arm) (increase(storage_canary_iterations_total{result="mismatch"}[7d]))
```

### Alerts

PrometheusRule `prometheus/storage-integrity`(`apps/objects/storage-integrity/prometheusrule.yaml`). Firing alert는 Grafana forwarding rule `infra-storage-integrity-alerts`(`ALERTS{alertname=~"StorageIntegrity.*", alertstate="firing"}`)를 통해 Telegram으로 간다.

| Alert | 조건과 의미 |
|---|---|
| `StorageIntegrityCanaryMismatch` | 6h 안에 `result="mismatch"` 증가(critical). canary가 읽은 데이터가 원본 sha256과 다르다. 아래 runbook 수행. |
| `StorageIntegrityCanaryStalled` | arm에서 2h 동안 검증 성공 없음. S3, PVC, 노드 상태 확인. |
| `StorageIntegrityCanaryAbsent` | `storage_canary_last_verified_timestamp_seconds`가 1h 동안 없음. Pod 미실행, scrape 실패, 또는 아직 한 번도 검증 못 함(시작 직후 object 선택에 약 30분 걸림). |
| `StorageIntegrityThanosCompactionFailures` | 1h 안에 `thanos_compact_group_compactions_failures_total` 증가. |
| `StorageIntegrityThanosBlockMarkedCorrupt` | 1h 안에 reason `block-index-out-of-order-chunk`인 no-compact mark 발생. compactor가 block을 읽다 이상을 발견한 것으로, 원인이 storage 손상인지는 따로 확인해야 한다. |
| `StorageIntegrityStoreBlockLoadFailures` | 1h 안에 `thanos_bucket_store_block_load_failures_total` 증가. store gateway가 block을 못 읽었다. |
| `StorageIntegrityPrometheusChunkCorruption` | 1h 안에 `prometheus_tsdb_mmap_chunk_corruptions_total` 증가. |
| `StorageIntegrityPrometheusCompactionFailures` | 1h 안에 `prometheus_tsdb_compactions_failed_total` 증가. |

같은 탐지 범위에 속하는 기존 Grafana rule도 있다.

- `infra-thanos-compactor-halted`: `thanos_compact_halted`(Thanos compactor halt).
- `infra-prometheus-wal-failure`: Prometheus WAL corruption.

## 손상이 잡혔을 때 (runbook)

### 1. kernel log 즉시 확보

Node kernel log는 Loki로 가지 않는다(Alloy는 pod log만 수집). Node journal은 영구 저장이지만 크기 제한으로 오래된 것부터 지워진다. rock5bp는 nvmet 로그가 많아 2026-10-07 기준 약 6일 치만 남았다. rock5bp(target)와 canary pod가 있던 node(initiator, Loki 줄의 `node` label) 둘 다 저장한다. `journalctl -k`는 현재 boot만 보므로 `_TRANSPORT=kernel`을 쓴다.

```bash
since="2026-10-07 09:00"  # 불일치 시각 2시간 전, KST
for t in 192.168.219.6 <initiator IP>; do
  ssh -o BatchMode=yes bhyoo@$t "sudo journalctl _TRANSPORT=kernel --since '$since' --no-pager -o short-iso" \
    > "kernel-$t-$(date -u +%Y%m%dT%H%M%SZ).log" </dev/null
done
```

불일치 시각 전후의 `nvmet`, `nvme_tcp`/`nvme`, `r8125`/`eth0`, ZFS, block layer 메시지를 본다. 특히 `digest error`, controller reset·reconnect, NIC link 변화를 찾는다.

### 2. 로그로 요약 확인

```logql
{namespace="prometheus", app="storage-canary"} |= "MISMATCH"
```

로그 줄에는 `arm`, `iter`, `object`, 다른 구간 수(`ranges`), `persistent`, `source_ok`, report 경로(`report`)가 있다. 구간 offset과 내용은 report 파일에만 있다.

### 3. Evidence 파일 회수

Image가 distroless라 `ls`나 `tar`가 없어 `kubectl exec ... ls`와 `kubectl cp`를 쓸 수 없다. PVC는 RWO이므로 canary를 멈추고 임시 pod에 붙여 꺼낸다.

1. ArgoCD Application `storage-integrity`의 auto-sync를 잠시 끈다(selfHeal이 replica를 되돌린다).
2. `kubectl -n prometheus scale deploy/storage-canary --replicas=0`
3. PVC `storage-canary`를 read-only로 mount하는 임시 pod를 띄운다.

   ```yaml
   apiVersion: v1
   kind: Pod
   metadata:
     name: storage-canary-evidence
     namespace: prometheus
   spec:
     restartPolicy: Never
     containers:
       - name: shell
         image: busybox:1.37.0@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
         command: ["sleep", "3600"]
         volumeMounts:
           - name: data
             mountPath: /data
             readOnly: true
     volumes:
       - name: data
         persistentVolumeClaim:
           claimName: storage-canary
           readOnly: true
   ```

4. `kubectl cp prometheus/storage-canary-evidence:/data/evidence ./evidence`
5. 임시 pod를 지우고 replica를 1로 되돌린 뒤 auto-sync를 다시 켠다.

파일은 `/data/evidence`에 평평하게 저장된다. Tag는 `<UTC 시각>-<arm>-<iter>-<object의 /를 _로 바꾼 이름>`이다.

- `<tag>.json`: report
- `<tag>-<rangeOffset>-src-<windowStart>.bin`, `<tag>-<rangeOffset>-local-<windowStart>.bin`: 다른 구간 최대 8개에 대한 원본/로컬 1 MiB window. Evidence 디렉터리가 512 MiB를 넘으면 window는 저장하지 않는다(`windows_saved=false`).

### 4. #385 signature와 비교

Report 주요 field:

- `manifest`, `first_read`, `second_read`, `fresh_s3`: 각 sha256.
- `persistent`: `second_read == first_read`. `true`면 다시 읽어도 같은 손상이 나오므로 disk에 기록된 손상이다. `false`면 read 경로에서 생긴 일시적 손상이다.
- `source_ok`: `fresh_s3 == manifest`. `false`면 S3 원본이 바뀐 것이므로 storage 손상으로 보지 않는다.
- `range_count`: 다른 구간의 전체 개수. `ranges[{offset,len,source,local}]`에는 첫 128개까지 기록하며, `source`와 `local`은 각 구간의 첫 64바이트를 hex로 기록한다. 예전 report에 `range_count`가 없으면 `ranges`의 길이를 본다.
- `time`, `node`, `pod`, `kernel`, `mount_point`, `mount_source`, `mount_fstype`.

`local`이 `source`를 ±2/±4바이트 민 모양이고 빈 자리가 0이면, 또는 같은 파일의 거리 D만큼 떨어진 위치 바이트와 같으면 #385와 같은 현상이다. 거리 D는 window 파일에서 `local` 바이트를 검색해 구한다.

### 5. #385에 기록

시각, node, pod, `mount_source`/`mount_fstype`, ranges(offset, len, shift 또는 거리 D), `persistent`/`source_ok`, kernel 버전, ZFS 버전, pillar-csi 버전, 확보한 dmesg 발췌를 남긴다.

## 원인 좁히기 실험

Script `tools/storage-canary/zvol-path-experiment.sh`는 rock5bp에서 실행한다. Subcommand는 `setup`, `start`, `status`, `teardown`이고 환경변수는 `POOL`, `SIZE`, `DIR`, `MBPS`, `TARGET_GIB`, `MKFS`, `CANARY`다. 같은 `storage-canary` binary를 `-mode run`으로 arm 3개에 동시에 돌린다.

| Arm | 경로 |
|---|---|
| `direct` | zvol을 rock5bp에 직접 mount |
| `nvmet` | 기존 nvmet TCP port 4420으로 export, loopback 연결, digest 없음 |
| `digest` | `nvmet`과 같되 `hdr_digest`, `data_digest` 사용 |

결과 해석:

| 결과 | 결론 |
|---|---|
| `nvmet`만 손상 | target 경로가 필요조건 |
| `digest` arm에서 kernel `data digest error` 발생 | TCP 수신 측에서 손상 |
| `digest` arm은 digest error 없이 데이터만 손상 | initiator의 digest 계산 이전, 또는 target과 zvol 사이에서 손상 |

Digest가 실제로 협상됐는지는 ICResp PDU의 `dgst` byte가 `0x3`(header와 data digest 모두 사용)인지로 확인한다.

준비 사항:

- rock5bp에는 `mkfs.xfs`와 `nvme-cli`가 없다. `mkfs.xfs`는 `apt-get download xfsprogs libinih1 liburcu8`로 받은 deb를 `dpkg -x`로 풀고 `LD_LIBRARY_PATH`를 맞춰 `MKFS`로 지정한다.
- `CANARY` binary는 image에서 꺼내거나 `tools/storage-canary`에서 `CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build`로 만든다.
- Manifest는 `-mode select`로 만든다.
- `objstore.yml`은 Secret `prometheus/thanos-objstore-config`에서 꺼내되, host가 cluster DNS를 해석하지 못하므로 endpoint를 versitygw-hdd ClusterIP로 바꾼다.
- pillar-agent는 자기 것이 아닌 NQN과 `hot-data/k8s` 밖의 dataset을 무시한다. 그래서 scratch zvol `hot-data/t385-*`와 NQN `nqn.2026-10.com.example:t385-*`는 안전하다.
- 끝나면 반드시 `teardown`을 실행한다.

부하: 측정 시 arm당 약 12 MB/s였고 arm당 450 GiB에 약 10시간이 걸렸다. 실행 중에는 NAS HDD와 rock5bp `nvme0` 사용률을 지켜본다.

2026-10-07 실행 결과: 세 arm 모두 약 453 GiB에서 0건, digest 오류 0건이었다. rock5bp 안의 target 경로만으로는 재현되지 않으므로 다음 실험은 initiator를 원격 노드(예: macmini)로 옮긴다. rock5bp에서 같은 방식으로 scratch zvol과 NQN을 export하되, 원격 노드에서 `/dev/nvme-fabrics`에 `traddr=<rock5bp IP>`로 연결한다. 한 arm은 digest 없이, 다른 arm은 `hdr_digest,data_digest`로 연결하고 같은 `storage-canary -mode run`을 원격 노드에서 돌린다. 해석은 같다. digest arm에서 `data digest error`가 나면 원격 initiator와 rock5bp 사이 네트워크·NIC 구간이고, digest 오류 없이 digest arm 데이터도 손상되면 initiator 쪽(digest 계산 이전)이다. 원격 노드의 digest 오류는 그 노드의 `dmesg`(`nvme_tcp`)와 rock5bp의 `dmesg`(`nvmet_tcp`) 양쪽에서 확인한다.

이후 2026-10-08..11에 이 원격 접근 방식을 넓힌 factorial 캠페인이 손상을 rock5bp NIC 수신 경로로 좁혔다. 원격 NVMe/TCP arm(cell마다 sub-arm당 약 55 GiB)은 0건이었고, digest는 실험 arm에서 1건·운영 volume에서 1건을 잡았다. 결과와 측정 방법은 "이어받기"의 현재 상태를 본다.

## 수정 후 확인

Kernel 업그레이드, ZFS 버전 변경, `zvol_request_sync` 같은 zvol parameter 변경, digest 활성화 등 어떤 수정을 하든 canary를 계속 돌리고, 검증량 대비 불일치 비율을 수정 전후로 비교한다. 관측 빈도(90–150 GiB당 1건)를 생각하면 수정 후 최소 수백 GiB, 즉 며칠 분량을 검증해야 의미가 있다.

```promql
# 100 GiB당 불일치 수 (14일 window)
sum(increase(storage_canary_iterations_total{result="mismatch"}[14d]))
  / (sum(increase(storage_canary_verified_bytes_total[14d])) / 2^30) * 100
```

수정 시각 전후 구간을 Grafana에서 나란히 놓거나 `offset`으로 비교한다.
