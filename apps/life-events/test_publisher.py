"""Exercise publication on disk without Android tools, signing keys or a service."""

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from unittest.mock import patch

import publisher


class PublisherTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.args = argparse.Namespace(
            output=self.root / "android",
            token=self.root / "token",
            keystore_password=self.root / "password",
            keystore=self.root / "unused",
            certificate="ab" * 32,
            zipalign=self.root / "fake-zipalign",
            apksigner=self.root / "fake-apksigner",
            aapt2=self.root / "fake-aapt2",
        )
        self.args.token.write_text("fixture-token\n")
        self.args.keystore_password.write_text("fixture-password\n")
        self.latest = self.args.output / "latest.json"
        self.releases = self.args.output / "releases"
        self.enterContext(patch.object(publisher, "run", self.android_tool))

    def candidate(self, code, package="sh.rrvsh.lifeevents"):
        apk = self.root / f"{package}-{code}.apk"
        with zipfile.ZipFile(apk, "w") as archive:
            archive.writestr(
                "badging",
                f"package: name='{package}' versionCode='{code}' versionName='fixture-{code}'",
            )
        return argparse.Namespace(**vars(self.args), unsigned_apk=apk)

    def android_tool(self, tool, *args, environment=None):
        if tool == str(self.args.zipalign):
            shutil.copyfile(args[-2], args[-1])
        elif tool == str(self.args.apksigner) and args[0] == "sign":
            self.assertEqual(environment["LIFE_EVENTS_KEYSTORE_PASSWORD"], "fixture-password")
            self.assertNotIn("fixture-password", args)
            shutil.copyfile(args[-1], args[args.index("--out") + 1])
        elif tool == str(self.args.apksigner) and args[0] == "verify":
            return "Signer #1 certificate SHA-256 digest: " + self.args.certificate
        elif tool == str(self.args.aapt2):
            with zipfile.ZipFile(args[-1]) as archive:
                return archive.read("badging").decode()
        else:
            self.fail(f"unexpected Android tool: {tool} {args}")

    def assert_current(self, expected):
        metadata = json.loads(self.latest.read_text())
        self.assertEqual(metadata, expected)
        apk = self.releases / f"{metadata['sha256']}.apk"
        self.assertEqual(metadata["sha256"], hashlib.sha256(apk.read_bytes()).hexdigest())
        self.assertEqual(metadata["size"], apk.stat().st_size)
        self.assertEqual(metadata["download_path"], f"/v1/android/releases/{apk.name}")
        for path in (self.latest, apk):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertFalse(list(self.args.output.glob("life-events-publish-*")))
        return apk

    def test_repeat_skips_tools_and_token_change_republishes_equal_version(self):
        candidate = self.candidate(10)
        first, changed = publisher.publish(candidate)
        self.assertTrue(changed)
        previous = self.assert_current(first)
        candidate.certificate = candidate.certificate.upper()
        with patch.object(publisher, "run", side_effect=AssertionError("unexpected rebuild")):
            self.assertEqual(publisher.publish(candidate), (first, False))
        self.args.token.write_text("replacement-token\n")
        second, changed = publisher.publish(candidate)
        self.assertTrue(changed)
        current = self.assert_current(second)
        self.assertNotEqual(previous, current)
        self.assertEqual(second["version_code"], first["version_code"])
        with zipfile.ZipFile(current) as archive:
            config = json.loads(archive.read("assets/private-config.json"))
            self.assertEqual(config, {"token": "replacement-token"})
        self.assertNotIn("replacement-token", self.latest.read_text())

    def test_cached_input_rejects_missing_or_damaged_apk_without_rebuilding(self):
        candidate = self.candidate(10)
        first, _ = publisher.publish(candidate)
        apk = self.assert_current(first)
        original = apk.read_bytes()
        metadata = self.latest.read_bytes()
        with patch.object(publisher, "run", side_effect=AssertionError("unexpected rebuild")):
            for damage in (b"truncated", b"X" + original[1:], None):
                with self.subTest(damage="missing" if damage is None else len(damage)):
                    if damage is None:
                        apk.unlink()
                    else:
                        apk.write_bytes(damage)
                    with self.assertRaisesRegex(ValueError, "current release"):
                        publisher.publish(candidate)
                    self.assertEqual(self.latest.read_bytes(), metadata)
                    self.assertEqual(apk.read_bytes() if apk.exists() else None, damage)

    def test_cached_input_rejects_invalid_digest_or_size(self):
        candidate = self.candidate(10)
        first, _ = publisher.publish(candidate)
        apk = self.assert_current(first)
        for field, value in (("sha256", "../invalid"), ("size", first["size"] + 1)):
            with self.subTest(field=field):
                damaged = json.dumps({**first, field: value})
                self.latest.write_text(damaged)
                with self.assertRaisesRegex(ValueError, "current release"):
                    publisher.publish(candidate)
                self.assertEqual(self.latest.read_text(), damaged)
                self.assertEqual(hashlib.sha256(apk.read_bytes()).hexdigest(), first["sha256"])

    def test_matching_signed_digest_also_requires_intact_release(self):
        candidate = self.candidate(10)
        first, _ = publisher.publish(candidate)
        apk = self.assert_current(first)
        signed = apk.read_bytes()
        # Force the second equality check without relying on ZIP timestamps.
        first.pop("_publication_input_sha256")
        self.latest.write_text(json.dumps(first))

        def repeat_signature(tool, *args, environment=None):
            if args[0] == "sign":
                Path(args[args.index("--out") + 1]).write_bytes(signed)
                return
            return self.android_tool(tool, *args, environment=environment)

        with patch.object(publisher, "run", repeat_signature):
            self.assertEqual(publisher.publish(candidate), (first, False))
            apk.unlink()
            with self.assertRaisesRegex(ValueError, "current release"):
                publisher.publish(candidate)
        self.assertFalse(apk.exists())
        self.assertEqual(json.loads(self.latest.read_text()), first)

    def overlap(self, first, second, pause_suffix):
        paused, contended = Event(), Event()
        replace, flock = os.replace, fcntl.flock

        def pause_before_replace(source, destination):
            if destination.suffix == pause_suffix:
                paused.set()
                self.assertTrue(contended.wait(5), "second writer did not contend")
            replace(source, destination)

        def observe_contention(fd, operation):
            # Probe the real kernel lock before releasing the first writer.
            with self.assertRaises(BlockingIOError):
                flock(fd, operation | fcntl.LOCK_NB)
            contended.set()
            flock(fd, operation)

        with patch.object(os, "replace", pause_before_replace), ThreadPoolExecutor(2) as pool:
            leader = pool.submit(publisher.publish, first)
            self.assertTrue(paused.wait(5), "first writer did not reach rename")
            with patch.object(fcntl, "flock", observe_contention):
                follower = pool.submit(publisher.publish, second)
                current, changed = leader.result()
                self.assertTrue(changed)
        return current, follower

    def test_concurrent_lower_version_cannot_rollback_newer_release(self):
        previous, _ = publisher.publish(self.candidate(10))
        old_apk = self.assert_current(previous)
        current, follower = self.overlap(self.candidate(12), self.candidate(11), ".apk")
        with self.assertRaisesRegex(ValueError, "downgrade"):
            follower.result()
        self.assertEqual(current["version_code"], 12)
        self.assertEqual(set(self.releases.glob("*.apk")), {old_apk, self.assert_current(current)})

    def test_concurrent_identical_writers_publish_once(self):
        candidate = self.candidate(10)
        with patch.object(publisher, "run", wraps=self.android_tool) as tools:
            current, follower = self.overlap(candidate, candidate, ".json")
        self.assertEqual(follower.result(), (current, False))
        self.assertEqual(sum(call.args[1] == "sign" for call in tools.call_args_list), 1)
        self.assertEqual(list(self.releases.glob("*.apk")), [self.assert_current(current)])
        self.assertFalse((self.args.output / ".latest.json.tmp").exists())

    def test_dirty_rebuild_replaces_same_version_and_keeps_previous_apk(self):
        first, _ = publisher.publish(self.candidate(10))
        # Avoid tied mtimes on filesystems with coarse timestamp resolution.
        os.utime(self.assert_current(first), (1, 1))
        candidate = self.candidate(11)
        clean, _ = publisher.publish(candidate)
        previous = self.assert_current(clean)
        with zipfile.ZipFile(candidate.unsigned_apk, "a") as archive:
            archive.writestr("payload", "local edit")
        dirty, changed = publisher.publish(candidate)
        self.assertTrue(changed)
        self.assertEqual(dirty["version_code"], 11)
        current = self.assert_current(dirty)
        self.assertNotEqual(previous, current)
        self.assertEqual(set(self.releases.glob("*.apk")), {previous, current})

    def test_rejections_leave_previous_release_visible(self):
        first, _ = publisher.publish(self.candidate(10))
        wrong_key = self.candidate(11)
        wrong_key.certificate = "cd" * 32
        for candidate, reason in [
            (wrong_key, "certificate"),
            (self.candidate(11, "other.package"), "package identity"),
            (self.candidate(9), "downgrade"),
        ]:
            with self.subTest(reason=reason):
                with self.assertRaisesRegex(ValueError, reason):
                    publisher.publish(candidate)
                self.assertEqual(list(self.releases.glob("*.apk")), [self.assert_current(first)])

    def test_failed_signing_preserves_current_and_allows_retry(self):
        first, _ = publisher.publish(self.candidate(10))
        candidate = self.candidate(11)

        def fail_signing(tool, *args, environment=None):
            if args[0] == "sign":
                raise subprocess.CalledProcessError(1, tool)
            return self.android_tool(tool, *args, environment=environment)

        with patch.object(publisher, "run", fail_signing):
            with self.assertRaises(subprocess.CalledProcessError):
                publisher.publish(candidate)
        self.assert_current(first)
        updated, changed = publisher.publish(candidate)
        self.assertTrue(changed)
        self.assertEqual(updated["version_code"], 11)
        self.assert_current(updated)

    def test_failed_metadata_replace_keeps_old_pointer_until_retry(self):
        first, _ = publisher.publish(self.candidate(10))
        candidate = self.candidate(11)
        replace = os.replace

        def fail_metadata(source, destination):
            if destination == self.latest:
                raise OSError("metadata replace failed")
            replace(source, destination)

        with patch.object(publisher.os, "replace", fail_metadata):
            with self.assertRaisesRegex(OSError, "metadata replace failed"):
                publisher.publish(candidate)
        self.assert_current(first)
        updated, changed = publisher.publish(candidate)
        self.assertTrue(changed)
        self.assertEqual(updated["version_code"], 11)
        self.assert_current(updated)
        self.assertFalse((self.args.output / ".latest.json.tmp").exists())
