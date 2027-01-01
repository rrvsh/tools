"""Keep Android pairing across logins; optionally retain the project key for automatic startup."""
import argparse
import getpass
import os
from pathlib import Path
import re
import secrets
import stat
import sys

parser = argparse.ArgumentParser()
mode = parser.add_mutually_exclusive_group()
mode.add_argument('--rotate', action='store_true', help='invalidate the current Android pairing')
mode.add_argument('--migrate', action='store_true', help='preserve the existing runtime pairing without displaying it')
mode.add_argument('--remember', action='store_true', help='save the project key in private local state for automatic startup')
args = parser.parse_args()
if not args.migrate and not sys.stdin.isatty():
    sys.exit('Run this from a private terminal.')
os.umask(0o077)
runtime = Path(os.environ['XDG_RUNTIME_DIR']) / 'pi-voice'
state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'pi-voice'
for root in (runtime, state):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = root.lstat()
    if not root.is_absolute() or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        sys.exit('Unsafe voice directory')

pair = state / 'pair'
legacy = runtime / 'pair'
code = None
for path in (pair, legacy):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        continue
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            sys.exit('Unsafe pairing file')
        value = f.read(35).rstrip(b'\r\n')
        if not re.fullmatch(b'[0-9a-f]{32}', value):
            sys.exit('Invalid pairing file')
        code = value.decode('ascii')
        break
if args.migrate and not code:
    sys.exit('No existing pairing to migrate')
already_paired = bool(code)
if not code or args.rotate:
    code = secrets.token_hex(16)
if not args.migrate:
    key = getpass.getpass('OpenAI project key (hidden): ').strip()
    if not key.startswith('sk-') or not key.isascii() or not key.isprintable() or ' ' in key:
        sys.exit('Expected a complete API key')
    destination = state if args.remember else runtime
    tmp = destination / secrets.token_hex(16)
    with tmp.open('x') as f:
        f.write(key)
    tmp.replace(destination / 'openai')
    if args.remember:
        (runtime / 'openai').unlink(missing_ok=True)
if args.rotate or not pair.exists():
    tmp = state / secrets.token_hex(16)
    with tmp.open('x') as f:
        f.write(code)
    if args.rotate:
        tmp.replace(pair)
    else:
        try:
            os.link(tmp, pair)
        finally:
            tmp.unlink()
if args.remember and already_paired:
    print('Project key saved. Keep the current Android pairing.')
elif not args.migrate:
    print('Private Android pairing code:', code)
