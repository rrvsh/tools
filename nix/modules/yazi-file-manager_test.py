#!/usr/bin/env python3

import importlib.util
import os
from pathlib import Path
import unittest

MODULE_PATH = Path(
    os.environ.get(
        "YAZI_FILE_MANAGER_MODULE",
        Path(__file__).with_name("yazi-file-manager.py"),
    )
)
SPEC = importlib.util.spec_from_file_location("yazi_file_manager", MODULE_PATH)
assert SPEC is not None
assert SPEC.loader is not None
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class LocalPathsTest(unittest.TestCase):
    def test_accepts_local_paths_and_decodes_file_uris(self) -> None:
        self.assertEqual(
            MODULE.local_paths(
                [
                    "/home/rafiq/Downloads/plain.txt",
                    "file:///home/rafiq/Downloads/space%20name.txt",
                    "file://localhost/home/rafiq/Downloads/%E9%9F%B3%E6%A5%BD.flac",
                ]
            ),
            [
                "/home/rafiq/Downloads/plain.txt",
                "/home/rafiq/Downloads/space name.txt",
                "/home/rafiq/Downloads/音楽.flac",
            ],
        )

    def test_rejects_remote_and_relative_entries(self) -> None:
        self.assertEqual(
            MODULE.local_paths(
                [
                    "https://example.com/file",
                    "file://server/share/file",
                    "relative/path",
                ]
            ),
            [],
        )

    def test_builds_direct_ghostty_yazi_command(self) -> None:
        self.assertEqual(
            MODULE.ghostty_command(
                "/bin/ghostty",
                "/bin/yazi",
                ["file:///home/rafiq/Downloads/example.pdf"],
            ),
            [
                "/bin/ghostty",
                "--title=nemesis-yazi-file-manager",
                "-e",
                "/bin/yazi",
                "/home/rafiq/Downloads/example.pdf",
            ],
        )


if __name__ == "__main__":
    unittest.main()
