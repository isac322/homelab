import contextlib
from datetime import datetime, timezone
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("bootstrap", Path(__file__).with_name("k3s-agent-token-bootstrap.py"))
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)

SERVER_PASS = "fixture-server-password"
AGENT_PASS = "e" * 64
OLD = f"{SERVER_PASS},node,node,k3s:agent\n{SERVER_PASS},server,server,k3s:server\n".encode()
NEW = f"{AGENT_PASS},node,node,k3s:agent\n{SERVER_PASS},server,server,k3s:server\n".encode()


class BootstrapMigration(unittest.TestCase):
    def setUp(self):
        ctx = self.enterContext(contextlib.ExitStack())
        work = Path(ctx.enter_context(tempfile.TemporaryDirectory()))
        ctx.enter_context(patch.multiple(bootstrap, SERVER=work / "server", RUNTIME=work / "run", SECRETS=work / "secrets"))
        bootstrap.RUNTIME.mkdir()
        (bootstrap.SECRETS / "active").mkdir(parents=True)
        self.passwd = bootstrap.SERVER / "cred/passwd"
        self.passwd.parent.mkdir(parents=True)
        self.passwd.write_bytes(OLD)
        self.staged = bootstrap.SECRETS / "active/k3s-agent-token.cred"
        self.proof = bootstrap.proof_path()
        self.decrypt = ctx.enter_context(patch.object(bootstrap, "decrypt", return_value=AGENT_PASS.encode()))

    def test_compat_generation_does_not_add_a_legacy_override(self):
        bootstrap.configure()
        self.assertFalse((bootstrap.RUNTIME / "config.yaml.d").exists())
        self.assertEqual(self.passwd.read_bytes(), OLD)

    def test_premature_roll_cannot_mutate_passwd_or_pass_token_to_k3s(self):
        self.staged.touch()
        with self.assertRaisesRegex(SystemExit, "has not been seeded in etcd"):
            bootstrap.configure()
        self.assertFalse((bootstrap.RUNTIME / "config.yaml.d").exists())
        self.assertEqual(self.passwd.read_bytes(), OLD)

    def test_accepted_split_is_used_by_compat_generation_and_survives_rollback(self):
        self.staged.touch()
        self.proof.write_bytes(bootstrap.candidate_id(AGENT_PASS))
        bootstrap.configure()
        dropin = (bootstrap.RUNTIME / "config.yaml.d/90-agent-token.yaml").read_text().strip()
        path = Path(dropin.removeprefix("agent-token-file: "))
        self.assertEqual(path.read_bytes(), AGENT_PASS.encode())
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.passwd.read_bytes(), OLD)
        self.staged.unlink()
        with self.assertRaisesRegex(SystemExit, "do not restore a legacy secret generation"):
            bootstrap.configure()

    def test_seed_changes_only_node_row_and_uses_unchanged_server_password(self):
        timestamp = datetime.now(timezone.utc)
        with patch.object(bootstrap, "stored_passwd", return_value=(OLD, timestamp)), \
             patch.object(bootstrap, "request") as request, patch.object(bootstrap.subprocess, "run"):
            bootstrap.seed(SERVER_PASS, AGENT_PASS)
        self.assertEqual(self.passwd.read_bytes(), NEW)
        self.assertEqual(request.call_args.args[:2], (SERVER_PASS, "/v1-k3s/token"))
        self.assertEqual(bootstrap.json.loads(request.call_args.args[2]), {"newToken": SERVER_PASS})
        self.assertFalse(self.proof.exists(), "seed writer must not authorize its own restart")

    def test_witness_rejects_stale_datastore_and_local_fallback(self):
        timestamp = datetime.now(timezone.utc)
        with patch.object(bootstrap, "stored_passwd", return_value=(OLD, timestamp)):
            with self.assertRaisesRegex(SystemExit, "does not have the expected"):
                bootstrap.check_persisted(SERVER_PASS, AGENT_PASS, witness=True)
        with patch.object(bootstrap, "stored_passwd", return_value=(NEW, timestamp)):
            bootstrap.check_persisted(SERVER_PASS, AGENT_PASS, witness=True)
            self.passwd.write_bytes(NEW)
            with self.assertRaisesRegex(SystemExit, "old local passwd"):
                bootstrap.check_persisted(SERVER_PASS, AGENT_PASS, witness=True)

    def test_newer_local_passwd_is_not_marked_safe(self):
        with patch.object(bootstrap, "stored_passwd", return_value=(NEW, datetime(2000, 1, 1, tzinfo=timezone.utc))):
            with self.assertRaisesRegex(SystemExit, "newer than persisted"):
                bootstrap.check_persisted(SERVER_PASS, AGENT_PASS)


if __name__ == "__main__":
    unittest.main()
