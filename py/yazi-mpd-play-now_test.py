#!/usr/bin/env python3

import importlib.util
import os
import socket
import tempfile
import threading
import unittest
from pathlib import Path


MODULE_PATH = Path(
    os.environ.get(
        "YAZI_MPD_PLAY_NOW_MODULE",
        Path(__file__).with_name("yazi-mpd-play-now.py"),
    )
)
SPEC = importlib.util.spec_from_file_location("yazi_mpd_play_now", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FakeMpd:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.commands = []
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.socket_path = Path(self.temporary_directory.name) / "mpd.sock"
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(str(self.socket_path))
        self.server.listen(1)
        self.thread = threading.Thread(target=self._serve)
        self.thread.start()

    def close(self):
        self.thread.join(timeout=2)
        self.server.close()
        self.temporary_directory.cleanup()

    def _serve(self):
        connection, _ = self.server.accept()
        with connection, connection.makefile("rwb", buffering=0) as stream:
            stream.write(b"OK MPD 0.24.0\n")
            while line := stream.readline():
                command = line.decode().rstrip("\n")
                self.commands.append(command)
                response = next(self.responses)
                for response_line in response:
                    stream.write(f"{response_line}\n".encode())


class PlayNowTests(unittest.TestCase):
    def run_client(self, responses, candidates):
        server = FakeMpd(responses)
        try:
            client = MODULE.MpdClient(server.socket_path)
            try:
                MODULE.play_now(client, candidates)
            finally:
                client.close()
        finally:
            server.close()
        return server.commands

    def test_inserts_after_active_song_and_plays_returned_id(self):
        commands = self.run_client(
            [
                ["state: play", "songid: 7", "OK"],
                ["file: old.flac", "OK"],
                ["Id: 42", "OK"],
                ["OK"],
            ],
            ["new.flac"],
        )
        self.assertEqual(
            commands,
            [
                "status",
                "currentsong",
                'addid "new.flac" "+0"',
                'playid "42"',
            ],
        )

    def test_restarts_current_song_without_adding_duplicate(self):
        commands = self.run_client(
            [
                ["state: pause", "songid: 7", "OK"],
                ["file: current.flac", "Id: 7", "OK"],
                ["OK"],
                ["OK"],
            ],
            ["current.flac", "/music/current.flac"],
        )
        self.assertEqual(
            commands,
            [
                "status",
                "currentsong",
                'seekid "7" "0"',
                'playid "7"',
            ],
        )

    def test_restarts_selected_song_if_playback_advances_after_status(self):
        commands = self.run_client(
            [
                ["state: play", "songid: 7", "OK"],
                ["file: next.flac", "Id: 8", "OK"],
                ["OK"],
                ["OK"],
            ],
            ["next.flac"],
        )
        self.assertEqual(
            commands,
            ["status", "currentsong", 'seekid "8" "0"', 'playid "8"'],
        )

    def test_does_not_guess_id_when_current_song_has_none(self):
        with self.assertRaisesRegex(MODULE.MpdError, "current song"):
            self.run_client(
                [
                    ["state: play", "songid: 7", "OK"],
                    ["file: next.flac", "OK"],
                    ["OK"],
                    ["OK"],
                ],
                ["next.flac"],
            )

    def test_appends_and_plays_when_nothing_is_active(self):
        commands = self.run_client(
            [
                ["state: stop", "OK"],
                ["OK"],
                ["Id: 9", "OK"],
                ["OK"],
            ],
            ["new.flac"],
        )
        self.assertEqual(
            commands,
            [
                "status",
                "currentsong",
                'addid "new.flac"',
                'playid "9"',
            ],
        )

    def test_falls_back_to_absolute_path_when_file_is_not_indexed(self):
        commands = self.run_client(
            [
                ["state: play", "songid: 7", "OK"],
                ["file: old.flac", "OK"],
                ["ACK [50@0] {addid} No such song"],
                ["Id: 11", "OK"],
                ["OK"],
            ],
            ["_inbox/new.flac", "/music/_inbox/new.flac"],
        )
        self.assertEqual(
            commands,
            [
                "status",
                "currentsong",
                'addid "_inbox/new.flac" "+0"',
                'addid "/music/_inbox/new.flac" "+0"',
                'playid "11"',
            ],
        )

    def test_does_not_add_a_duplicate_when_playing_the_inserted_song_fails(self):
        server = FakeMpd(
            [
                ["state: play", "songid: 7", "OK"],
                ["file: old.flac", "OK"],
                ["Id: 11", "OK"],
                ["ACK [50@0] {playid} Failed to play"],
            ]
        )
        try:
            client = MODULE.MpdClient(server.socket_path)
            try:
                with self.assertRaises(MODULE.MpdError):
                    MODULE.play_now(
                        client,
                        ["new.flac", "/music/new.flac"],
                    )
            finally:
                client.close()
        finally:
            server.close()
        self.assertEqual(
            server.commands,
            [
                "status",
                "currentsong",
                'addid "new.flac" "+0"',
                'playid "11"',
            ],
        )

    def test_paths_inside_music_root_keep_symlink_facing_relative_identity(self):
        candidates = MODULE.path_candidates(
            Path("/music/DJ/linked.flac"),
            Path("/music"),
        )
        self.assertEqual(candidates, ["DJ/linked.flac", "/music/DJ/linked.flac"])

    def test_paths_outside_music_root_are_absolute(self):
        candidates = MODULE.path_candidates(
            Path("/downloads/track.flac"),
            Path("/music"),
        )
        self.assertEqual(candidates, ["/downloads/track.flac"])


if __name__ == "__main__":
    unittest.main()
