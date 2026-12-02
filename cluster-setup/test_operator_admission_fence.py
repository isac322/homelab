"""Integration tests for a disposable K3s 1.36 Docker server with metadata audit logging at /audit.log.

Run: OPERATOR_FENCE_TEST_CONTAINER=<container> python3 -B cluster-setup/test_operator_admission_fence.py
The container must use --network none and --label org.isac322.homelab.task=operator-fence.
"""

import json
import os
from pathlib import Path
import subprocess
import time
import unittest


CONTAINER = os.getenv("OPERATOR_FENCE_TEST_CONTAINER")
POLICY = Path(__file__).resolve().parents[1] / "apps/objects/operator-admission-fence/policy.yaml"
POLICY_NAME = "operator-admission-fence"
HERMES, FLAREWAY, CNPG = (
    "system:serviceaccount:hermes-operator:hermes-operator",
    "system:serviceaccount:flareway-system:flareway-controller-manager",
    "system:serviceaccount:cnpg-system:cnpg-operator-cloudnative-pg",
)
NAMESPACE_WARNING = "may only write to its managed namespaces"
ACCOUNT_WARNING = "must use an allowed service account"
ROLE_WARNING = "may only reference namespaced Roles"


def docker(*args, payload=None):
    result = subprocess.run(["docker", *args], input=payload, capture_output=True, text=True, timeout=15)
    if result.returncode:
        raise AssertionError(f"docker {' '.join(args)}: {result.stderr.strip()}")
    return result


def kubectl(*args, payload=None):
    return docker("exec", "-i", CONTAINER, "kubectl", "--kubeconfig=/etc/rancher/k3s/k3s.yaml", *args, payload=payload)


def resource(api, kind, name, namespace=None, **fields):
    metadata = {"name": name, **({"namespace": namespace} if namespace else {})}
    return {"apiVersion": api, "kind": kind, "metadata": metadata, **fields}


def workload(kind, namespace, name="fence-probe", **pod_fields):
    labels = {"app": name}
    pod = {"containers": [{"name": "fixture", "image": "busybox"}], **pod_fields}
    template = {"metadata": {"labels": labels}, "spec": pod}
    if kind == "Pod":
        api, spec = "v1", pod
    elif kind == "CronJob":
        api = "batch/v1"
        spec = {"schedule": "0 0 * * *", "jobTemplate": {"spec": {"template": template}}}
        pod["restartPolicy"] = "Never"
    elif kind == "Job":
        api, spec = "batch/v1", {"template": template}
        pod["restartPolicy"] = "Never"
    else:
        api, spec = "apps/v1", {"selector": {"matchLabels": labels}, "template": template}
        if kind != "DaemonSet":
            spec["replicas"] = 0
        if kind == "StatefulSet":
            spec["serviceName"] = name
    return resource(api, kind, name, namespace, spec=spec)


def dry_create(identity, obj):
    return kubectl(f"--as={identity}", "create", "--dry-run=server", "-f", "-", payload=json.dumps(obj)).stderr


@unittest.skipUnless(CONTAINER, "requires an explicitly selected disposable K3s container")
class OperatorAdmissionFenceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        (config,) = json.loads(docker("inspect", "--type=container", CONTAINER).stdout)
        if config["Config"]["Labels"].get("org.isac322.homelab.task") != "operator-fence" or config["HostConfig"]["NetworkMode"] != "none":
            raise ValueError("Expected a labeled, network-isolated test container")

        rbac = "rbac.authorization.k8s.io/v1"
        group = "rbac.authorization.k8s.io"
        access = {"apiGroup": group, "kind": "ClusterRole", "name": "fence-test-access"}
        fixtures = [resource("v1", "Namespace", ns) for ns in ("hermes", "immich", "hindsight", "flareway-system", "cnpg-system")]
        fixtures.extend(resource("v1", "ServiceAccount", sa, ns) for ns, sa in (("hermes", "isacmes"), ("immich", "cnpg-immich")))
        for role in ("fence-test-empty", "cluster-admin", "admin", "edit"):
            fixtures.append(resource(rbac, "Role", role, "hermes", rules=[]))
        fixtures.append(resource(rbac, "Role", "fence-test-empty", "cnpg-system", rules=[]))
        fixtures.extend([
            resource(rbac, "ClusterRole", "fence-test-empty", rules=[]),
            resource(rbac, "ClusterRole", "fence-test-access", rules=[
                {"apiGroups": [""], "resources": ["pods"], "verbs": ["create"]},
                {"apiGroups": [""], "resources": ["secrets"], "verbs": ["get", "create", "patch"]},
                {"apiGroups": ["apps"], "resources": ["deployments"], "verbs": ["get", "create", "patch"]},
                {"apiGroups": ["apps"], "resources": ["statefulsets", "daemonsets", "replicasets"], "verbs": ["create"]},
                {"apiGroups": ["batch"], "resources": ["jobs", "cronjobs"], "verbs": ["create", "patch"]},
                {"apiGroups": [group], "resources": ["rolebindings", "clusterrolebindings"], "verbs": ["create"]},
            ]),
            resource(rbac, "ClusterRoleBinding", "fence-test-access", roleRef=access, subjects=[
                {"apiGroup": group, "kind": "User", "name": user} for user in (HERMES, FLAREWAY, CNPG, "fence-test-unrelated")
            ]),
            workload("Deployment", "immich", "fence-update", serviceAccountName="cnpg-immich"),
            resource("v1", "Secret", "cnpg-webhook-cert", "cnpg-system"),
        ])
        kubectl("apply", "--server-side", "-f", "-", payload=json.dumps({"apiVersion": "v1", "kind": "List", "items": fixtures}))
        kubectl("apply", "--server-side", "-f", "-", payload=POLICY.read_text())
        policy = f"validatingadmissionpolicy/{POLICY_NAME}"
        generation = kubectl("get", policy, "-o", "jsonpath={.metadata.generation}").stdout
        kubectl("wait", f"--for=jsonpath={{.status.observedGeneration}}={generation}", "--timeout=10s", policy)
        status = json.loads(kubectl("get", policy, "-o", "json").stdout)["status"]
        if status["typeChecking"].get("expressionWarnings"):
            raise AssertionError(status["typeChecking"])
        deadline = time.monotonic() + 5
        while NAMESPACE_WARNING not in dry_create(HERMES, workload("Deployment", "kube-system")):
            if time.monotonic() >= deadline:
                raise AssertionError("The API server did not activate the warning binding")
            time.sleep(0.1)

    def test_namespace_and_identity(self):
        for user in (HERMES, FLAREWAY, CNPG):
            with self.subTest(user=user):
                self.assertIn(NAMESPACE_WARNING, dry_create(user, workload("Deployment", "kube-system")))
                self.assertIn(NAMESPACE_WARNING, dry_create(user, resource("v1", "Secret", "fence-probe", "kube-system")))
        self.assertEqual(dry_create("fence-test-unrelated", workload("Deployment", "kube-system")), "")
        self.assertEqual(dry_create(CNPG, resource("v1", "Secret", "fence-probe", "hindsight")), "")
        self.assertIn(NAMESPACE_WARNING, dry_create(HERMES, workload("Deployment", "immich", serviceAccountName="cnpg-immich")))

    def test_cnpg_operator_certificate_secrets(self):
        secret = resource("v1", "Secret", "cnpg-ca-secret", "cnpg-system")
        self.assertEqual(dry_create(CNPG, secret), "")
        result = kubectl(
            f"--as={CNPG}", "-n", "cnpg-system", "patch", "secret/cnpg-webhook-cert",
            "--type=merge", "--dry-run=server", "-p", '{"stringData":{"rotation-probe":"fixture"}}',
        )
        self.assertEqual(result.stderr, "")
        self.assertIn(NAMESPACE_WARNING, dry_create(HERMES, secret))
        self.assertIn(NAMESPACE_WARNING, dry_create(CNPG, workload("Deployment", "cnpg-system")))
        binding = resource(
            "rbac.authorization.k8s.io/v1", "RoleBinding", "fence-probe", "cnpg-system",
            roleRef={"apiGroup": "rbac.authorization.k8s.io", "kind": "Role", "name": "fence-test-empty"},
        )
        self.assertIn(NAMESPACE_WARNING, dry_create(CNPG, binding))

    def test_workload_service_accounts(self):
        for kind in ("Pod", "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"):
            with self.subTest(kind=kind):
                self.assertEqual(dry_create(HERMES, workload(kind, "hermes", serviceAccountName="isacmes")), "")
                self.assertIn(ACCOUNT_WARNING, dry_create(HERMES, workload(kind, "hermes", serviceAccountName="default")))
        self.assertEqual(dry_create(CNPG, workload("Pod", "immich", serviceAccountName="cnpg-immich")), "")
        self.assertIn(ACCOUNT_WARNING, dry_create(CNPG, workload("Deployment", "immich", serviceAccountName="cnpg-hindsight")))
        self.assertIn(ACCOUNT_WARNING, dry_create(HERMES, workload("Deployment", "hermes", serviceAccount="default")))
        self.assertEqual(dry_create(FLAREWAY, workload("Deployment", "flareway-system", automountServiceAccountToken=False)), "")
        self.assertIn(ACCOUNT_WARNING, dry_create(FLAREWAY, workload("Deployment", "flareway-system")))
        self.assertIn(ACCOUNT_WARNING, dry_create(FLAREWAY, workload("Deployment", "flareway-system", serviceAccountName="flareway-controller-manager", automountServiceAccountToken=False)))

    def test_workload_update(self):
        for account, warning in (("cnpg-immich", ""), ("default", ACCOUNT_WARNING)):
            with self.subTest(account=account):
                patch = {"spec": {"template": {"spec": {"serviceAccountName": account}}}}
                result = kubectl(f"--as={CNPG}", "-n", "immich", "patch", "deployment/fence-update", "--type=merge", "--dry-run=server", "-p", json.dumps(patch))
                if warning:
                    self.assertIn(warning, result.stderr)
                else:
                    self.assertEqual(result.stderr, "")

    def test_binding_role_refs(self):
        rbac = "rbac.authorization.k8s.io/v1"
        for kind, ns, role_kind, role, expected in (
            ("RoleBinding", "hermes", "Role", "fence-test-empty", ""),
            ("RoleBinding", "hermes", "Role", "cluster-admin", ROLE_WARNING),
            ("RoleBinding", "hermes", "Role", "admin", ROLE_WARNING),
            ("RoleBinding", "hermes", "Role", "edit", ROLE_WARNING),
            ("RoleBinding", "hermes", "ClusterRole", "fence-test-empty", ROLE_WARNING),
            ("ClusterRoleBinding", None, "ClusterRole", "fence-test-empty", NAMESPACE_WARNING),
        ):
            with self.subTest(kind=kind, role=role):
                ref = {"apiGroup": "rbac.authorization.k8s.io", "kind": role_kind, "name": role}
                warning = dry_create(HERMES, resource(rbac, kind, "fence-probe", ns, roleRef=ref))
                if expected:
                    self.assertIn(expected, warning)
                else:
                    self.assertEqual(warning, "")

    def test_audit_annotation(self):
        self.assertIn(NAMESPACE_WARNING, dry_create(CNPG, workload("Deployment", "kube-system", "fence-audit-probe")))
        events = docker("exec", CONTAINER, "cat", "/audit.log").stdout.splitlines()
        key = "validation.policy.admission.k8s.io/validation_failure"
        self.assertTrue(any(
            event.get("stage") == "ResponseComplete"
            and event.get("impersonatedUser", {}).get("username") == CNPG
            and event.get("objectRef", {}).get("name") == "fence-audit-probe"
            and event.get("responseStatus", {}).get("code") == 201
            and any(
                failure.get("policy") == POLICY_NAME and set(failure.get("validationActions", [])) == {"Audit", "Warn"}
                for failure in json.loads(event.get("annotations", {}).get(key, "[]"))
            )
            for event in map(json.loads, events)
        ), "no audit annotation for the impersonated warning")


if __name__ == "__main__":
    unittest.main(verbosity=2)
