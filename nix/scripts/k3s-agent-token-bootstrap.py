import argparse
import base64
import csv
from datetime import datetime
import hashlib
import http.client
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import tempfile


SERVER = Path("/var/lib/rancher/k3s/server")
SECRETS = Path("/var/lib/homelab-secrets")
RUNTIME = Path("/run/rancher/k3s-managed")
K3S = "/usr/local/bin/k3s"
TOKEN = re.compile(r"K10([a-f0-9]{64})::server:([^\r\n]+)\n?")
VERSION = "v1.36.6+k3s1"
AGENT = re.compile(rb"[a-f0-9]{64}\n?")


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def atomic_write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        candidate = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
            candidate.replace(path)
        finally:
            candidate.unlink(missing_ok=True)


def server_password(token):
    parsed = TOKEN.fullmatch(token)
    require(parsed, "Expected the canonical CA-pinned K3s server token")
    return parsed[2]


def agent_password(value):
    require(AGENT.fullmatch(value), "Expected a generated K3s agent password")
    return value.strip().decode()


def decrypt(credential, generation="active"):
    return subprocess.check_output([
        "systemd-creds", "decrypt", f"--name={credential}",
        str(SECRETS / generation / f"{credential}.cred"), "-",
    ])


def read_passwd(data):
    rows = list(csv.reader(io.StringIO(data.decode())))
    for name, role in (("node", "k3s:agent"), ("server", "k3s:server")):
        matched = [row for row in rows if len(row) == 4 and row[1] == name]
        require(len(matched) == 1 and matched[0][3] == role, f"Unexpected K3s {name} passwd entry")
    return rows


def password(rows, name):
    return next(row[0] for row in rows if len(row) == 4 and row[1] == name)


def replace_node(data, agent):
    rows = read_passwd(data)
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    for row in rows:
        if len(row) == 4 and row[1] == "node":
            row[0] = agent
        writer.writerow(row)
    return out.getvalue().encode()


def candidate_id(agent):
    return hashlib.sha256(agent.encode()).hexdigest().encode() + b"\n"


def proof_path():
    return SECRETS / "k3s-agent-token-bootstrap"


def request(server, path, body=None, *, peer="127.0.0.1"):
    ca = ssl.create_default_context(cafile=SERVER / "tls/server-ca.crt")
    connection = http.client.HTTPSConnection(peer, 6443, context=ca, timeout=15)
    headers = {
        "Authorization": "Basic " + base64.b64encode(f"server:{server}".encode()).decode(),
        "Content-Type": "application/json",
    }
    try:
        connection.request("PUT" if body is not None else "GET", path, body, headers)
        response = connection.getresponse()
        require(response.status == 200, f"K3s supervisor request returned HTTP {response.status}")
        return response.read()
    finally:
        connection.close()


def stored_passwd(server, *, peer="127.0.0.1"):
    payload = json.loads(request(server, "/v1-k3s/server-bootstrap", peer=peer))["PasswdFile"]
    return base64.b64decode(payload["Content"], validate=True), datetime.fromisoformat(payload["Timestamp"])


def configure():
    # This runs before K3s, so a staged token cannot rewrite passwd ahead of etcd.
    credential = SECRETS / "active/k3s-agent-token.cred"
    proof = proof_path()
    if credential.exists():
        value = decrypt("k3s-agent-token")
        agent = agent_password(value)
        # A fresh server has no local bootstrap to conflict with. K3s validates both
        # supplied credentials against its join endpoint during enrollment.
        if not proof.exists() and not (SERVER / "db/etcd").exists() and not (SERVER / "cred/passwd").exists():
            atomic_write(proof, candidate_id(agent))
        require(proof.is_file() and proof.read_bytes() == candidate_id(agent),
                "K3s agent credential has not been seeded in etcd; finish the token separation runbook")
        directory = RUNTIME / "config.yaml.d"
        directory.mkdir(exist_ok=True, mode=0o700)
        path = RUNTIME / "agent-token"
        atomic_write(path, value)
        atomic_write(directory / "90-agent-token.yaml", f"agent-token-file: {path}\n".encode())
    else:
        require(not proof.exists(), "Seeded K3s agent credential is missing; do not restore a legacy secret generation")
    (RUNTIME / "token-split-v1").touch()


def staged():
    agent = agent_password(decrypt("k3s-agent-token"))
    token = (SERVER / "token").read_bytes()
    server = server_password(token.decode())
    require(agent_password(decrypt("k3s-agent-token", "previous")) == agent,
            "Stage the split K3s credential into both active and previous generations")
    for generation in ("active", "previous"):
        require(decrypt("k3s-token", generation) == token,
                "Staged server token differs from the running server token")
    require(agent != server, "K3s server and agent passwords must differ")
    return server, agent


def preflight():
    require((RUNTIME / "token-split-v1").is_file(), "Roll out the compatible K3s server unit first")
    version = subprocess.check_output([K3S, "--version"], text=True).splitlines()[0].split()
    require(VERSION in version, "The bootstrap migration requires the tested K3s version")
    subprocess.run([K3S, "kubectl", "get", "--raw=/readyz"], check=True, stdout=subprocess.DEVNULL)
    server, agent = staged()
    print(hashlib.sha256(f"{server}\n{agent}".encode()).hexdigest())


def seed(server, agent):
    path = SERVER / "cred/passwd"
    persisted, _ = stored_passwd(server)
    rows = read_passwd(persisted)
    require(password(rows, "server") == server, "Persisted K3s server password differs from the running token")
    local = path.read_bytes()
    if password(rows, "node") == agent:
        if local == persisted and not proof_path().is_file():
            # A GET can fall back to the writer's disk copy on a datastore read failure.
            request(server, "/v1-k3s/token", json.dumps({"newToken": server}).encode())
        return
    require(password(rows, "node") == server, "A different K3s agent password is already persisted")
    replacement = replace_node(persisted, agent)
    require(local in (persisted, replacement), "Local K3s passwd has unexpected differences; stop before seeding")
    if local == persisted:
        subprocess.run([K3S, "etcd-snapshot", "save", "--name", "pre-agent-token-separation"], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        atomic_write(path, replacement)
    # The token endpoint's same-password path leaves the bootstrap key unchanged
    # and forces Save(..., true). The request body carries no new server password.
    request(server, "/v1-k3s/token", json.dumps({"newToken": server}).encode())


def check_persisted(server, agent, *, witness=False, peer="127.0.0.1"):
    path = SERVER / "cred/passwd"
    if witness and not proof_path().is_file() and path.exists():
        local = read_passwd(path.read_bytes())
        require(password(local, "node") == server,
                "The bootstrap witness must still hold the old local passwd")
    persisted, timestamp = stored_passwd(server, peer=peer)
    rows = read_passwd(persisted)
    require(password(rows, "server") == server and password(rows, "node") == agent,
            "The K3s datastore does not have the expected server and agent passwords")
    if path.exists() and path.read_bytes() != persisted:
        require(int(path.stat().st_mtime) - int(timestamp.timestamp()) < 3,
                "Local K3s passwd is newer than persisted bootstrap. Follow the runbook recovery before restarting.")


def check_stage(preseed):
    agent = agent_password(sys.stdin.buffer.read(66))
    if preseed:
        require((RUNTIME / "token-split-v1").is_file(),
                "Roll out the compatible K3s server unit before staging")
    initialized = (SERVER / "db/etcd").exists() or (SERVER / "cred/passwd").exists()
    if proof_path().exists() or (not preseed and initialized):
        require(proof_path().is_file() and proof_path().read_bytes() == candidate_id(agent),
                "Seed the split K3s agent credential in etcd before a guarded host activation")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("configure", "preflight", "seed", "witness", "accept",
                                            "check-stage", "check-preseed"))
    parser.add_argument("--peer", type=ipaddress.ip_address, help="healthy peer IP for offline accept")
    args = parser.parse_args()
    if args.peer is not None and args.command != "accept":
        parser.error("--peer is only valid with accept")
    try:
        if args.command == "configure":
            configure()
            return
        if args.command in ("check-stage", "check-preseed"):
            check_stage(args.command == "check-preseed")
            return
        if args.command == "preflight":
            preflight()
            return
        server, agent = staged()
        if args.command == "seed":
            seed(server, agent)
        else:
            check_persisted(server, agent, witness=args.command == "witness",
                            peer=str(args.peer) if args.peer else "127.0.0.1")
            atomic_write(proof_path(), candidate_id(agent))
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, http.client.HTTPException):
        raise SystemExit(f"K3s agent token bootstrap {args.command} failed; stop the rollout") from None


if __name__ == "__main__":
    main()
