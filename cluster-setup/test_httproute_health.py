"""Run against the rendered argocd-cm: python3 cluster-setup/test_httproute_health.py CM.yaml.

Optionally pass a JSON HTTPRoute list as the second argument to check live objects
with the proposed config without installing it.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory


def condition(kind, status="True", generation=2):
    return {"type": kind, "status": status, "observedGeneration": generation}


def parent(ref, *conditions):
    return {"parentRef": ref, "conditions": conditions}


def route(refs, *parents):
    return {
        "apiVersion": "gateway.networking.k8s.io/v1",
        "kind": "HTTPRoute",
        "metadata": {"name": "probe", "namespace": "default", "generation": 2},
        "spec": {"parentRefs": refs},
        "status": {"parents": parents},
    }


def cases():
    first = {"name": "public"}
    second = {"name": "private", "sectionName": "https", "namespace": "gateway"}
    a, r = condition("Accepted"), condition("ResolvedRefs")
    good = parent(first, a, r)
    normalized = {**first, "kind": "Gateway", "namespace": "default", "group": "gateway.networking.k8s.io"}
    yield "defaulted parent", "Healthy", route([first], parent(normalized, a, r))
    yield "multiple healthy parents", "Healthy", route([first, second], good, parent(second, a, r))
    yield "no parent status", "Progressing", route([first])
    yield "missing parent", "Progressing", route([first, second], good)
    yield "wrong listener", "Progressing", route([second], parent({**second, "sectionName": "http"}, a, r))
    yield "missing resolved references", "Progressing", route([first], parent(first, a))
    yield "unknown acceptance", "Progressing", route([first], parent(first, condition("Accepted", "Unknown"), r))
    yield "stale failure", "Progressing", route([first], parent(first, condition("Accepted", "False", 1), r))
    yield "rejected parent", "Degraded", route([first], parent(first, condition("Accepted", "False"), r))
    yield "bad references with another parent pending", "Degraded", route([first, second], parent(second, a, condition("ResolvedRefs", "False")))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("argocd_cm", type=Path)
    parser.add_argument("routes", type=Path, nargs="?")
    args = parser.parse_args()
    checks = list(cases())
    if args.routes:
        for obj in json.loads(args.routes.read_text())["items"]:
            meta = obj["metadata"]
            checks.append((f"{meta['namespace']}/{meta['name']}", "Healthy", obj))

    with TemporaryDirectory() as directory:
        def check(pair):
            index, (name, expected, obj) = pair
            fixture = Path(directory) / f"route-{index}.json"
            fixture.write_text(json.dumps(obj))
            result = subprocess.run(
                ["argocd", "admin", "settings", "resource-overrides", "health", str(fixture),
                 "--argocd-cm-path", str(args.argocd_cm), "--loglevel", "error"],
                capture_output=True, text=True, check=True, timeout=8,
            )
            actual = next(line.removeprefix("STATUS: ") for line in result.stdout.splitlines() if line.startswith("STATUS: "))
            return f"{name}: {actual}, expected {expected}" if actual != expected else None

        with ThreadPoolExecutor(max_workers=4) as pool:
            failures = [error for error in pool.map(check, enumerate(checks)) if error]
    if failures:
        raise SystemExit("\n".join(failures))
    print(f"{len(checks)} HTTPRoute health checks passed")


if __name__ == "__main__":
    main()
