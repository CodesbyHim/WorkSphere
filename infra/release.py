#!/usr/bin/env python3
"""Small release evidence bundle; no third-party dependencies or credentials in output."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.request

IMAGES = ("web", "api", "analytics", "migrate")
CHECKS = {"Express", "Frontend", "Python", "Chromium core workflow"}
SHA = r"[0-9a-f]{40}"
DIGEST = r"sha256:[0-9a-f]{64}"


class ReleaseError(ValueError):
    """Safe operator message, containing no untrusted response body."""


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def gh(path):
    return json.loads(subprocess.check_output(["gh", "api", path], text=True))


def pages(path, key):
    for page in range(1, 101):
        batch = gh(f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")[key]
        yield from batch
        if len(batch) < 100:
            return
    raise ReleaseError("Evidence pagination limit exceeded")


def verify_ci(repository, sha):
    require(re.fullmatch(SHA, sha), "Invalid release SHA")
    # Use the latest main push run, including unsuccessful/in-progress reruns.
    runs = list(pages(f"repos/{repository}/actions/workflows/ci.yml/runs?head_sha={sha}&event=push&branch=main", "workflow_runs"))
    require(runs, "Missing main CI evidence")
    run = max(runs, key=lambda item: item["id"])
    require(run["head_sha"] == sha and run["head_branch"] == "main"
            and run["event"] == "push" and run["status"] == "completed"
            and run["conclusion"] == "success", "Main CI is not successful")
    jobs = list(pages(f"repos/{repository}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs", "jobs"))
    require(all(any(j["name"] == name and j["conclusion"] == "success" for j in jobs)
                for name in CHECKS), "Missing required successful CI job")
    return run["id"]


def validate(manifest, sha, repository):
    require(re.fullmatch(SHA, sha), "Invalid release SHA")
    require(manifest.get("version") == 1 and manifest.get("sha") == sha
            and manifest.get("repository") == repository.lower(), "Release identity mismatch")
    require(type(manifest.get("run_id")) is int and manifest["run_id"] > 0
            and type(manifest.get("ci_run_id")) is int and manifest["ci_run_id"] > 0,
            "Missing workflow provenance")
    require(set(manifest.get("images", {})) == set(IMAGES), "Four release images required")
    for name, ref in manifest["images"].items():
        require(re.fullmatch(rf"ghcr\.io/{re.escape(repository.lower())}/worksphere-{name}@{DIGEST}", ref),
                "Invalid image digest identity")
    return manifest


def verify_bundle(directory, sha, repository):
    directory = Path(directory)
    manifest = validate(json.loads((directory / "release.json").read_text()), sha, repository)
    for name, ref in manifest["images"].items():
        report = json.loads((directory / f"scan-{name}.json").read_text())
        require(report.get("SchemaVersion") == 2 and report.get("ArtifactType") == "container_image"
                and ref in report.get("Metadata", {}).get("RepoDigests", [])
                and isinstance(report.get("Results"), list) and report["Results"],
                f"Missing or mismatched scan evidence for {name}")
    return manifest


def registry_digest(repository, name, sha):
    """Only an authenticated 404 authorizes publishing; outages fail closed."""
    require(name in IMAGES and re.fullmatch(SHA, sha), "Invalid registry identity")
    image = f"{repository.lower()}/worksphere-{name}"
    credentials = base64.b64encode(f"{os.environ['GITHUB_ACTOR']}:{os.environ['GH_TOKEN']}".encode()).decode()
    request = urllib.request.Request(f"https://ghcr.io/token?service=ghcr.io&scope=repository:{image}:pull",
                                     headers={"Authorization": f"Basic {credentials}"})
    with urllib.request.urlopen(request, timeout=30) as response:
        token = json.load(response)["token"]
    request = urllib.request.Request(f"https://ghcr.io/v2/{image}/manifests/{sha}", headers={
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
    })
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            digest = response.headers.get("Docker-Content-Digest", "")
            require(re.fullmatch(DIGEST, digest), "Registry returned no valid digest")
            return f"ghcr.io/{image}@{digest}"
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return ""
        raise ReleaseError("Registry lookup failed; publication prohibited") from None


def main():
    command, *args = sys.argv[1:]
    repository = os.environ.get("GITHUB_REPOSITORY", "CodesbyHim/WorkSphere")
    if command == "ci":
        print(verify_ci(repository, args[0]))
    elif command == "registry":
        print(registry_digest(repository, *args))
    elif command == "bundle":
        directory, sha, ci_run = args
        root = Path(directory)
        images = {name: (root / f"image-{name}.txt").read_text().strip() for name in IMAGES}
        manifest = {"version": 1, "sha": sha, "repository": repository.lower(),
                    "run_id": int(os.environ["GITHUB_RUN_ID"]), "ci_run_id": int(ci_run), "images": images}
        validate(manifest, sha, repository)
        (root / "release.json").write_text(json.dumps(manifest, indent=2) + "\n")
        verify_bundle(root, sha, repository)
    elif command == "verify":
        verify_bundle(args[0], args[1], repository)
    elif command == "rollback":
        run_id, sha = args
        require(re.fullmatch(r"[1-9][0-9]*", run_id), "Invalid previous workflow run")
        run = gh(f"repos/{repository}/actions/runs/{run_id}")
        require(run["path"] == ".github/workflows/release.yml" and run["head_branch"] == "main"
                and run["event"] == "workflow_dispatch" and run["conclusion"] == "success",
                "Rollback requires a successful reviewed release workflow")
        manifest = verify_bundle("bundle", sha, repository)
        require(manifest["run_id"] == int(run_id), "Rollback bundle provenance mismatch")
        jobs = list(pages(f"repos/{repository}/actions/runs/{run_id}/jobs", "jobs"))
        require(all(any(j["name"] == name and j["conclusion"] == "success" for j in jobs)
                    for name in ("security_review", "staging")), "Previous review or staging evidence missing")
    elif command == "host-env":
        sha, encoded = args
        manifest = validate(json.loads(base64.b64decode(encoded, validate=True)), sha, repository)
        print(f"IMAGE_TAG={sha}")
        for name, ref in manifest["images"].items():
            print(f"{name.upper()}_IMAGE={ref}")
    else:
        raise ReleaseError("Unknown release command")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        # Never echo HTTP headers, credentials or downloaded bodies.
        detail = str(error) if isinstance(error, ReleaseError) else type(error).__name__
        print(f"Release evidence check failed: {detail}", file=sys.stderr)
        sys.exit(1)
