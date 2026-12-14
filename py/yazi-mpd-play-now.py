#!/usr/bin/env python3

import argparse
import os
import socket
import sys
from pathlib import Path


class MpdError(Exception):
    pass


class MpdClient:
    def __init__(self, socket_path: Path):
        self._socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._socket.connect(str(socket_path))
        self._stream = self._socket.makefile("rwb", buffering=0)
        greeting = self._readline()
        if not greeting.startswith("OK MPD "):
            raise MpdError(f"Unexpected MPD greeting: {greeting}")

    def close(self):
        self._stream.close()
        self._socket.close()

    def command(self, name: str, *args: str):
        command = " ".join([name, *(self._quote(argument) for argument in args)])
        self._stream.write(f"{command}\n".encode())
        response = []
        while True:
            line = self._readline()
            if line == "OK":
                return response
            if line.startswith("ACK "):
                raise MpdError(line)
            response.append(line)

    def _readline(self):
        line = self._stream.readline()
        if not line:
            raise MpdError("MPD closed the connection")
        return line.decode().rstrip("\n")

    @staticmethod
    def _quote(value: str):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'


def fields(lines):
    result = {}
    for line in lines:
        key, separator, value = line.partition(": ")
        if separator:
            result[key] = value
    return result


def path_candidates(path: Path, music_root: Path):
    absolute_path = Path(os.path.abspath(path))
    absolute_root = Path(os.path.abspath(music_root))
    try:
        relative_path = absolute_path.relative_to(absolute_root)
    except ValueError:
        return [str(absolute_path)]
    # Prefer the indexed library identity, but allow a newly arrived file to
    # play through its absolute path before MPD's database update completes.
    return [str(relative_path), str(absolute_path)]


def play_now(client: MpdClient, candidates):
    status = fields(client.command("status"))
    current = fields(client.command("currentsong"))
    active = status.get("state") in {"play", "pause"} and "songid" in status

    if active and current.get("file") in candidates:
        # Playback may advance after status. Use the ID returned with the matching file.
        current_id = current.get("Id")
        if current_id is None:
            raise MpdError("MPD did not return an id for the current song")
        client.command("seekid", current_id, "0")
        client.command("playid", current_id)
        return

    position = "+0" if active else None
    error = None
    for candidate in candidates:
        arguments = [candidate] if position is None else [candidate, position]
        try:
            response = fields(client.command("addid", *arguments))
        except MpdError as candidate_error:
            error = candidate_error
            continue

        song_id = response.get("Id")
        if song_id is None:
            raise MpdError("MPD did not return an id for the queued song")
        client.command("playid", song_id)
        return

    raise error or MpdError("MPD rejected the selected file")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True, type=Path)
    parser.add_argument("--music-root", required=True, type=Path)
    parser.add_argument("path", type=Path)
    args = parser.parse_args()

    if not args.path.is_file():
        return 2

    client = None
    try:
        client = MpdClient(args.socket)
        play_now(client, path_candidates(args.path, args.music_root))
    except (MpdError, OSError) as error:
        print(error, file=sys.stderr)
        return 1
    finally:
        if client is not None:
            client.close()

    print(args.path.name)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
