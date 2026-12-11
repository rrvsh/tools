#!/usr/bin/env python3

import argparse
import asyncio
import os
from pathlib import Path
import sys
from urllib.parse import urlparse
from urllib.request import url2pathname

from dbus_next.aio import MessageBus
from dbus_next.service import ServiceInterface, method

BUS_NAME = "org.freedesktop.FileManager1"
OBJECT_PATH = "/org/freedesktop/FileManager1"
WINDOW_TITLE = "nemesis-yazi-file-manager"


def local_paths(entries: list[str]) -> list[str]:
    paths: list[str] = []

    for entry in entries:
        parsed = urlparse(entry)
        if parsed.scheme == "file":
            if parsed.netloc not in ("", "localhost"):
                continue
            path = Path(url2pathname(parsed.path))
        elif parsed.scheme == "":
            path = Path(entry)
        else:
            continue

        if path.is_absolute():
            paths.append(str(path))

    return paths


def ghostty_command(ghostty: str, yazi: str, entries: list[str]) -> list[str] | None:
    paths = local_paths(entries)
    if not paths:
        return None

    return [
        ghostty,
        f"--title={WINDOW_TITLE}",
        "-e",
        yazi,
        *paths,
    ]


class FileManager(ServiceInterface):
    def __init__(self, ghostty: str, yazi: str) -> None:
        super().__init__(BUS_NAME)
        self.ghostty = ghostty
        self.yazi = yazi
        self.children: set[asyncio.Task[None]] = set()

    def launch(self, entries: list[str]) -> None:
        command = ghostty_command(self.ghostty, self.yazi, entries)
        if command is None:
            return

        task = asyncio.create_task(self.run(command))
        self.children.add(task)
        task.add_done_callback(self.children.discard)

    async def run(self, command: list[str]) -> None:
        process = await asyncio.create_subprocess_exec(*command)
        await process.wait()

    @method()
    def ShowItems(self, uris: "as", startup_id: "s"):
        self.launch(uris)

    @method()
    def ShowFolders(self, uris: "as", startup_id: "s"):
        self.launch(uris)

    @method()
    def ShowItemProperties(self, uris: "as", startup_id: "s"):
        self.launch(uris)


async def serve(ghostty: str, yazi: str) -> None:
    bus = await MessageBus().connect()
    bus.export(OBJECT_PATH, FileManager(ghostty, yazi))
    await bus.request_name(BUS_NAME)
    await bus.wait_for_disconnect()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--ghostty", required=True)
    parser.add_argument("--yazi", required=True)

    subparsers = parser.add_subparsers(dest="command", required=True)
    open_parser = subparsers.add_parser("open")
    open_parser.add_argument("entries", nargs="+")
    subparsers.add_parser("service")

    return parser.parse_args()


def main() -> None:
    args = parse_args()

    if args.command == "service":
        asyncio.run(serve(args.ghostty, args.yazi))
        return

    command = ghostty_command(args.ghostty, args.yazi, args.entries)
    if command is None:
        return

    os.execv(command[0], command)


if __name__ == "__main__":
    main()
