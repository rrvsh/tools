#!/usr/bin/env python3
"""Sign and atomically publish the Life Events Android application."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

PACKAGE_NAME = "sh.rrvsh.lifeevents"
PACKAGE_PATTERN = re.compile(
    r"package: name='([^']+)' versionCode='([0-9]+)' versionName='([^']*)'"
)
CERTIFICATE_PATTERN = re.compile(r"certificate SHA-256 digest: ([0-9a-fA-F]+)")


def run(*arguments: str, environment: dict[str, str] | None = None) -> str:
    result = subprocess.run(
        arguments,
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env=environment,
    )
    return result.stdout


def file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_current_release(releases: Path, current: dict[str, object]) -> None:
    sha256 = current.get("sha256")
    if not isinstance(sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", sha256):
        raise ValueError("invalid current release SHA-256")
    apk = releases / f"{sha256}.apk"
    if (
        apk.is_symlink()
        or not apk.is_file()
        or apk.stat().st_size != current.get("size")
        or file_hash(apk) != sha256
    ):
        raise ValueError("current release APK is missing or corrupt")


def publish(args: argparse.Namespace) -> tuple[dict[str, object], bool]:
    output = args.output.expanduser().resolve()
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Lock the stable directory, not latest.json, which is replaced during publication.
    lock_fd = os.open(output, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        return _publish_locked(args, output)
    finally:
        os.close(lock_fd)


def _publish_locked(args: argparse.Namespace, output: Path) -> tuple[dict[str, object], bool]:
    releases = output / "releases"
    releases.mkdir(exist_ok=True, mode=0o700)
    token = args.token.read_text().strip()
    password = args.keystore_password.read_text().strip()
    if not token or not password:
        raise ValueError("signing token and keystore password must not be empty")
    unsigned_sha256 = file_hash(args.unsigned_apk)
    publication_input = hashlib.sha256(
        f"{unsigned_sha256}\0{token}\0{args.certificate.lower()}".encode()
    ).hexdigest()
    latest_path = output / "latest.json"
    current = None
    if latest_path.exists():
        current = json.loads(latest_path.read_text())
        if current.get("_publication_input_sha256") == publication_input:
            verify_current_release(releases, current)
            return current, False

    with tempfile.TemporaryDirectory(prefix="life-events-publish-", dir=output) as temporary:
        temporary_path = Path(temporary)
        injected = temporary_path / "injected.apk"
        aligned = temporary_path / "aligned.apk"
        signed = temporary_path / "signed.apk"
        shutil.copyfile(args.unsigned_apk, injected)
        with zipfile.ZipFile(injected, "a", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(
                "assets/private-config.json",
                json.dumps({"token": token}, separators=(",", ":")),
            )

        run(str(args.zipalign), "-f", "4", str(injected), str(aligned))
        signing_environment = os.environ.copy()
        signing_environment["LIFE_EVENTS_KEYSTORE_PASSWORD"] = password
        run(
            str(args.apksigner),
            "sign",
            "--ks",
            str(args.keystore),
            "--ks-key-alias",
            "life-events",
            "--ks-pass",
            "env:LIFE_EVENTS_KEYSTORE_PASSWORD",
            "--key-pass",
            "env:LIFE_EVENTS_KEYSTORE_PASSWORD",
            "--out",
            str(signed),
            str(aligned),
            environment=signing_environment,
        )
        certificate_output = run(
            str(args.apksigner), "verify", "--verbose", "--print-certs", str(signed)
        )
        certificate = CERTIFICATE_PATTERN.search(certificate_output)
        if certificate is None or certificate.group(1).lower() != args.certificate.lower():
            raise ValueError("signed APK certificate does not match the configured fingerprint")

        package_output = run(str(args.aapt2), "dump", "badging", str(signed))
        package = PACKAGE_PATTERN.search(package_output)
        if package is None or package.group(1) != PACKAGE_NAME:
            raise ValueError("signed APK has an unexpected package identity")
        version_code = int(package.group(2))
        version_name = package.group(3)
        sha256 = file_hash(signed)
        destination = releases / f"{sha256}.apk"
        metadata = {
            "package_name": PACKAGE_NAME,
            "version_code": version_code,
            "version_name": version_name,
            "sha256": sha256,
            "size": signed.stat().st_size,
            "download_path": f"/v1/android/releases/{sha256}.apk",
            "unsigned_sha256": unsigned_sha256,
            "_publication_input_sha256": publication_input,
        }

        if current is not None:
            if current.get("sha256") == sha256:
                verify_current_release(releases, current)
                return current, False
            if version_code < int(current["version_code"]):
                raise ValueError("refusing to publish an Android version downgrade")

        if destination.exists():
            if file_hash(destination) != sha256:
                raise ValueError("existing release does not match its filename")
        else:
            temporary_release = releases / f".{sha256}.tmp"
            shutil.copyfile(signed, temporary_release)
            temporary_release.chmod(0o600)
            os.replace(temporary_release, destination)

        temporary_metadata = output / ".latest.json.tmp"
        temporary_metadata.write_text(json.dumps(metadata, separators=(",", ":")) + "\n")
        temporary_metadata.chmod(0o600)
        os.replace(temporary_metadata, latest_path)
        old_releases = sorted(
            (path for path in releases.glob("*.apk") if path != destination),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
        for old_release in old_releases[1:]:
            old_release.unlink()
        return metadata, True


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--unsigned-apk", type=Path, required=True)
    parser.add_argument("--token", type=Path, required=True)
    parser.add_argument("--keystore", type=Path, required=True)
    parser.add_argument("--keystore-password", type=Path, required=True)
    parser.add_argument("--certificate", required=True)
    parser.add_argument("--aapt2", type=Path, required=True)
    parser.add_argument("--zipalign", type=Path, required=True)
    parser.add_argument("--apksigner", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    os.umask(0o077)
    metadata, changed = publish(parser.parse_args())
    action = "published" if changed else "already current"
    print(
        f"{action}: Life Events Android "
        f"{metadata['version_name']} ({metadata['sha256']})",
        flush=True,
    )


if __name__ == "__main__":
    main()
