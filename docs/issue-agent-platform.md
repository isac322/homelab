# Agent Platform (Temporal) 구현·운영 설계

## 개요

`apps/objects/agent-platform/`는 기존 `bulgasaribot`(이슈·구현·PR)과 `haechibot`(독립 PR 리뷰)을 단일 Temporal 워크플로 런타임으로 통합한 플랫폼이다. 모든 GitHub 쓰기·push·PR·리뷰 반영은 `control-worker`가 전담하며, 코딩/리뷰 워커는 읽기 전용 토큰과 구조화된 JSON 계약(`TriageResult` / `ImplementResult` / `CodexPrReviewOutput`)만 반환한다.

## 네임스페이스 및 아키텍처

| 네임스페이스 | Pod Security | 워크로드 | 배치 / 저장소 | 역할 |
| :--- | :--- | :--- | :--- | :--- |
| `agent-control` | `restricted` | `agent-webhook`, `temporal`, `temporal-ui`, `cnpg-temporal`, `control-worker` | `control-worker`·`temporal` `NotIn [rock5bp]`, `cnpg-temporal` `nodeSelector: rock5bp` (`20Gi+20Gi` PVC), `tmp 4Gi` | Flareway 인테이크(`/webhooks/github`, `/webhooks/github/bulgasaribot`), Temporal 상태/스케줄, GitHub API 쓰기·push, VersityGW Presigned URL 중개 |
| `agent-sandbox` | `restricted` | `haechibot-worker` (`haechi-sandbox`) | `macmini`와 `rock5bp`만 허용, 배치 시 `macmini` 우선, 임시 저장 공간 합계 3GiB, Git 캐시 전용 `ssd-ha` PVC 8GiB | PR head 기준 읽기 전용 코드 리뷰 (`Codex` SDK + `CodeGraph` MCP) |
| `agent-builder` | `privileged` (`audit/warn: restricted`) | `bulgasaribot-worker` (`bulgasari-builder`) + `dockerd` sidecar | `nodeSelector: rock5bp`, `bulgasaribot-worktrees` `80Gi`, `bulgasaribot-docker` `60Gi`, `tmp 16Gi` | 이슈 triage/implement/followup/pr_repair (`Codex` SDK, `CodeGraph` MCP, `sccache`, `Go`/`rustup`, Docker + `/dev/dri`) |

## 실행 흐름과 아티팩트 전달

1. **Webhook Intake (`agent-webhook`)**:
   - `/webhooks/github` (`haechibot` 전용, 외부 포크 PR 자동 리뷰 비활성화·신뢰 메인테이너 멘션만 허용)과 `/webhooks/github/bulgasaribot` (`bulgasaribot` App `5063990` 전용)을 각각 전용 HMAC 시크릿(`agent-webhook-secret`, `bulgasari-webhook-secret`)으로 검증한다.
   - `collaborators` 권한(600초 캐시, 조회 실패 시 `503`), `owner_issue_ignored`, 비신뢰 `issues.opened` 차단(collaborator 전용), `agent:open-discussion`, `@bulgasaribot` 멘션, 관리 PR(`bulgasaribot/issue-<N>`) 이벤트를 `issue-lifecycle:<repo>#<n>` 또는 `pr-review:<repo>#<n>` Temporal 워크플로로 라우팅한다(`merge_ready` 상태 도달 시 담당자 할당 및 알림 후 수동 머지를 대기하며 자동 머지는 수행하지 않는다).
2. **작업 실행 & 하이브리드 세션 (`bulgasari-worker`)**:
   - `/home/agent/checkouts/<owner>/<repo>-worktrees/issue-<n>` 영구 워크트리와 `/home/agent/.codex-issues/<owner>__<repo>__issue-<n>/` 격리 `$CODEX_HOME`을 사용한다.
   - 4턴/24시간/`<4M` 입력 토큰 조건 내에서 `resumeThread`로 기존 Codex 스레드를 재개하고, 초과/실패 시 구조화된 핸드오프로 새 스레드를 시작한다.
   - 완료된 로컬 커밋(`git bundle`)과 시각 증거(`visual_paths` 매니페스트, `O_NOFOLLOW`/매직바이트/SHA-256/`source_sha` 조상 검증)를 `control-worker`가 발급한 VersityGW Presigned PUT URL로 업로드한다.
3. **검증 및 GitHub 게시 (`control-worker`)**:
   - S3 스테이징에서 번들을 내려받아 SHA-256과 시크릿 패턴 스캔을 검증한 뒤, 전용 베어 미러에서 non-force 방식으로 `bulgasaribot/issue-<n>`(및 시각 증거 `issue-agent-visual/pr-<n>-head-<head>`)을 push하고 PR 생성/갱신·라벨(`LABEL_CATALOG` 12종·3개 배타 그룹)·코멘트를 반영한다(스테이징 오브젝트는 activity 재시도 안전성을 위해 `bulgasariMaintenanceWorkflow`의 24시간 TTL 스윕으로 정리한다).
   - 취약점 이슈는 공개 댓글·라벨 없이 비공개 GHSA draft를 생성하고 `securityAdvisoryLocked` 영구 락으로 보호한다.
   - `pr_repair`는 3중 루프 브레이커(`base`/`checks`/`review` streak 3, 지수 backoff `1h/4h/16h`, 24시간 상한 10회)를 적용하며, `haechibot`의 `REQUEST_CHANGES`에 `no_change`로 반박한 경우 `pr-review:<repo>#<n>`에 재리뷰 시그널을 보낸다.
4. **네트워크·컨테이너 격리 및 정리**:
   - `haechibot-worker`는 `/review-cache`에 저장소별 Git 객체 팩만 보관한다. 리뷰마다 로컬 `emptyDir`에서 `git index-pack --strict`로 검증하고 원격 변경분을 받는다. 팩이 손상되면 GitHub에서 다시 받는다. 팩당 512MiB, 전체 6GiB 한도로 사용한 지 가장 오래된 팩부터 정리한다.
   - `haechibot-review-cache`는 한 번에 한 노드에 연결된다. 노드 이동 시 볼륨을 다시 연결해야 하므로 스토리지 장애가 발생하면 워커 시작이 지연될 수 있다. 캐시 없이 운영하려면 Deployment에서 캐시 환경변수와 마운트, 볼륨 참조를 함께 제거한다.
   - `agent-builder` Cilium NetworkPolicy는 RFC1918 `:443` Egress를 차단하고, Temporal (`13`개 허용 RPC만 L7 허용)과 VersityGW (`PUT /<bucket>/staging/.*$`만 L7 허용)로 통신을 제한한다. `bulgasaribot-worker`에는 쓰기 토큰과 S3 키가 마운트되지 않는다.
   - `dockerd`는 Docker authz 정책(`/opt/issue-agent/bin/issue-agent-authz`), `issue-agent-chown-sweep`(루트 소유 `/run/issue-agent-janitor/status` `0644` 및 `ro` 마운트 분리), `/dev/dri/{card0,renderD128}` curated 마운트, `dockerd-janitor`(idle & 사용률 >=70% 시 20분 lease prune)로 동작한다.
   - Temporal Schedule(`bulgasari-maintenance-periodic`)은 30분 주기로 `bulgasariMaintenanceWorkflow`(S3 스테이징 객체 만료 스윕, 14일 초과 캐시 정리, `dockerd-janitor` prune 요청)를 실행한다. PR 상태 재조정·유휴 스윕은 각 `issueLifecycleWorkflow` 내부에서 수행하며(`checksPending` 시 5분, idle 시 6시간 `OPEN_PR_IDLE_SWEEP_MS`), `issues.closed` 웹훅 시 워크트리와 이슈별 `$CODEX_HOME`을 즉시 삭제한다.

## 운영 및 검증 명령

```bash
# 공개 webhook·경계·Cilium Gateway 검증
python3 cluster-setup/verify-public-webhooks.py --context homelab-backbone

# Docker authz 및 /dev/dri 스모크 테스트
kubectl --context homelab-backbone -n agent-builder exec deploy/bulgasaribot-worker -c bulgasaribot-worker -- /opt/issue-agent/bin/docker-smoke --policy

# 워크로드·로그 확인
kubectl --context homelab-backbone -n agent-control logs deployment/agent-webhook
kubectl --context homelab-backbone -n agent-control logs deployment/control-worker
kubectl --context homelab-backbone -n agent-builder logs deployment/bulgasaribot-worker -c bulgasaribot-worker
kubectl --context homelab-backbone -n agent-builder logs deployment/bulgasaribot-worker -c dockerd
kubectl --context homelab-backbone -n agent-sandbox logs deployment/haechibot-worker
```
