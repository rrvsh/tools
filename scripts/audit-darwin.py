"""Inventory a local Tools Mac without installing software or running cleanup."""

from collections import defaultdict
import configparser
import json
import os
from pathlib import Path
import platform
import plistlib
import shutil
import subprocess

if platform.system() != "Darwin":
    raise SystemExit("Run this on the Mac being inspected.")

home = Path.home()
# Non-interactive shells may omit the macOS administration utilities.
os.environ["PATH"] = os.pathsep.join([os.environ["PATH"], "/usr/sbin", "/sbin"])
os.environ.update(HOMEBREW_NO_AUTO_UPDATE="1", HOMEBREW_NO_ANALYTICS="1")


def inspect(*argv):
    if not shutil.which(argv[0]):
        print(f"Unavailable: {argv[0]}")
        return None
    result = subprocess.run(argv, capture_output=True, text=True)
    if result.returncode:
        print(f"Unavailable: {' '.join(argv[:2])} (exit {result.returncode})")
        return None
    return result.stdout.strip()


host = subprocess.check_output(["scutil", "--get", "LocalHostName"], text=True).strip().lower()
print(host, platform.mac_ver()[0], platform.machine(), inspect("uptime"))
print(inspect("sysctl", "machdep.cpu.brand_string", "hw.memsize", "hw.ncpu", "vm.swapusage"))
print(inspect("df", "-h", "/", "/nix"))
print("APFS: shared free space, not additive")
for line in (inspect("diskutil", "apfs", "list") or "").splitlines():
    if "Name:" in line or "Capacity" in line:
        print(line.strip())
print("Active:", Path("/run/current-system").resolve())
print("System generations:", len(list(Path("/nix/var/nix/profiles").glob("system-*-link"))))
# Listing dead paths can prune stale GC roots. Keep that operation outside this audit.
print("Optional GC estimate: nix-collect-garbage --dry-run (can prune stale root metadata)")
spec = inspect(
    "nix", "eval", "--offline", "--no-write-lock-file", "--json",
    f".#darwinConfigurations.{host}.config", "--apply",
    """c: let
      user = c.home-manager.users.${c.system.primaryUser};
      names = builtins.attrNames;
    in {
      casks = map (x: x.name) c.homebrew.casks;
      formulae = map (x: x.name) c.homebrew.brews;
      labels = map (x: x.config.Label) (builtins.attrValues user.launchd.agents)
        ++ map (x: x.serviceConfig.Label) (builtins.attrValues
          (c.launchd.daemons // c.launchd.user.agents));
    }""",
)
declared = json.loads(spec) if spec else None
print("Checkout:", inspect("git", "rev-parse", "HEAD"))
version = inspect("darwin-version", "--json")
print("Active revision:", json.loads(version).get("configurationRevision") if version else "unknown")
for kind, flags in [("casks", ["--cask"]), ("formulae", ["--formula", "--installed-on-request"])]:
    output = inspect("brew", "list", *flags)
    if output is not None:
        installed = set(output.splitlines())
        print(kind, sorted(installed))
        if declared:
            expected = set(declared[kind])
            print("  extra:", sorted(installed - expected), "missing:", sorted(expected - installed))

print("\nApplication bundles (including backups and Home Manager links)")
bundles = defaultdict(list)
for root in [Path("/Applications"), home / "Applications"]:
    for app in sorted([*root.glob("*.app"), *root.glob("*/*.app")]):
        bundles[app.stem].append(str(app))
for name, paths in sorted(bundles.items()):
    print("multiple:" if len(paths) > 1 else " ", *paths, sep="  ")

print("\nFirefox desktop launch targets (Browse uses a separate profile)")
spotlight = inspect("mdfind", 'kMDItemFSName == "Firefox.app"c')
if spotlight is not None:
    matches = spotlight.splitlines()
    print("Spotlight:", len(matches), *matches)
dock = inspect("defaults", "export", "com.apple.dock", "-")
if dock:
    for tile in plistlib.loads(dock.encode()).get("persistent-apps", []):
        data = tile.get("tile-data", {})
        if data.get("bundle-identifier") == "org.mozilla.firefox":
            print("Dock:", data.get("file-data", {}).get("_CFURLString", "unknown"))
registry = configparser.ConfigParser(interpolation=None)
try:
    with (home / "Library/Application Support/Firefox/profiles.ini").open() as file:
        registry.read_file(file)
    profiles = [s for s in registry if s.startswith("Profile")]
    defaults = {registry[s].get("Default") for s in registry if s.startswith("Install")}
    print("Registered profiles:", len(profiles), "distinct install defaults:", len(defaults))
except (configparser.Error, UnicodeError, OSError):
    print("Unreadable Firefox profile registry")

print("\nLocal launch plists (vendor helpers may be intentional)")
for root in [home / "Library/LaunchAgents", Path("/Library/LaunchAgents"), Path("/Library/LaunchDaemons")]:
    for path in sorted(root.glob("*.plist")):
        try:
            label = plistlib.loads(path.read_bytes()).get("Label")
        except (OSError, ValueError, plistlib.InvalidFileException):
            print("Unreadable:", path)
            continue
        owner = "unknown" if not declared else "declared" if label in declared["labels"] else "review"
        print(owner, path.name)
print("\nUser jobs: PID / last exit / label")
jobs = {}
for line in (inspect("launchctl", "list") or "").splitlines():
    fields = line.split(maxsplit=2)
    if len(fields) == 3 and fields[0].isdigit():
        jobs[fields[0]] = fields[2]
    if "com.apple." not in line:
        print(line)
print("\nGlobal npm package directories and mise installs")
for root in [Path("/opt/homebrew/lib/node_modules"), Path("/usr/local/lib/node_modules"),
             home / ".local/share/mise/installs"]:
    if root.is_dir():
        print(root, sorted(p.name for p in root.iterdir() if not p.name.startswith(".")))
# Attribute a launchd job by its actual PID, not just an executable name.
processes = []
for row in (inspect("ps", "-axo", "rss=,pcpu=,pid=,comm=") or "").splitlines():
    fields = row.split(maxsplit=3)
    if len(fields) != 4:
        continue
    rss, cpu, pid, command = fields
    label = jobs.get(pid)
    if label and declared and label in declared["labels"]:
        source = f"declared job: {label}"
    elif command.startswith("/nix/store/"):
        source = "Nix executable"
    else:
        source = label or "-"
    processes.append((int(rss), float(cpu), pid, Path(command).name, source))
for column, title in enumerate(["resident memory", "CPU"]):
    print(f"\nTop by {title}: RSS KiB (shared pages may repeat), CPU %, PID, name, source")
    for process in sorted(processes, key=lambda item: item[column], reverse=True)[:15]:
        print(*process)
print("\nSystem jobs (unprivileged summary)")
for line in (inspect("launchctl", "print", "system") or "").splitlines():
    fields = line.split()
    if len(fields) == 3 and fields[2].startswith(("org.nixos.", "com.tailscale.", "io.macfuse.")):
        print(*fields)
print("\nVisible TCP listeners (unprivileged snapshot)")
print(inspect("lsof", "-nP", "-iTCP", "-sTCP:LISTEN"))
