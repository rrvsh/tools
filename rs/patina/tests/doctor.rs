use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::{fs::PermissionsExt, net::UnixListener},
    path::PathBuf,
    process::Command,
};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        // Short path for Darwin's sockaddr_un, private HOME and stub-only PATH.
        let dir = Command::new("mktemp")
            .args(["-d", "/tmp/zd.XXXXXXXX"])
            .output()
            .unwrap();
        assert!(dir.status.success());
        let fixture = Self(String::from_utf8(dir.stdout).unwrap().trim().into());
        for name in ["hostname", "ssh", "zmx", "uptime", "tailscale", "curl"] {
            let path = fixture.0.join(name);
            fs::write(&path, r##"#!/bin/sh
set -eu
cmd=${0##*/}
printf '%s %s\n' "$cmd" "$*" >> "$HOME/log"
echo private-stderr >&2
case $cmd in
    hostname) echo here ;;
    ssh)
        while [ "$1" != -- ]; do shift; done
        [ "$2" = there ] || exit 22
        [ "$CASE" != refused ] || exit 255
        case $3 in
            'env LC_ALL=C uptime') cmd=uptime ;;
            'env ZMX_SESSION_PREFIX= zmx list') cmd=zmx ;;
            'zmx-pickerd peer')
                read -r request
                [ "$request" = '{"op":"local"}' ] || exit 23
                if [ "$CASE" = malformed ]; then
                    echo '{"name":"there","local":true,"state":{"Unreachable":"private-error"},"sessions":[]}'
                else
                    echo '{"name":"there","local":true,"state":"Reachable","sessions":[]}'
                fi
                exit 0 ;;
            *) exit 24 ;;
        esac ;;
    zmx) [ "$*" = list ] && [ "$ZMX_SESSION_PREFIX" = '' ] || exit 25 ;;
    tailscale)
        [ "$*" = 'status --json' ] || exit 26
        if [ "$CASE" = ambiguous ]; then
            echo '{"BackendState":"Running","Peer":{"one":{"DNSName":"there.test.","TailscaleIPs":["100.64.0.2"]},"two":{"DNSName":"there.other.","TailscaleIPs":["100.64.0.3"]}}}'
        else
            echo '{"BackendState":"Running","Self":{"DNSName":"here.test.","TailscaleIPs":["100.64.0.1"]},"Peer":{"one":{"DNSName":"there.test.","TailscaleIPs":["100.64.0.2"]}}}'
        fi ;;
    curl) if [ "$CASE" = malformed ]; then printf 302; else printf 200; fi ;;
esac
case $cmd:$CASE in
    uptime:malformed) echo private-output ;;
    uptime:*) echo '10:02 up 1 day,  1:30,  1 user,  load average: private' ;;
    zmx:malformed) printf 'name=private\ninvalid-private\n' ;;
    zmx:labelled) printf 'name=private\tpid=42\tclients=1\tcreated=100\terr=Timeout\tstatus=unreachable\n' ;;
    zmx:timeout|zmx:mixed-timeout)
        if [ "$CASE" = mixed-timeout ]; then printf 'name=ok\tpid=42\n'; fi
        printf 'name=private\terr=Timeout\tstatus=unreachable\n' ;;
    zmx:stale|zmx:mixed-stale)
        printf 'name=private\terr=ConnectionRefused\tstatus=cleaning up\n'
        if [ "$CASE" = mixed-stale ]; then printf 'name=ok\tpid=42\n'; fi ;;
    zmx:*) printf 'name=private\tpicker=hidden\n' ;;
esac
"##).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        fixture
    }

    fn run(&self, args: &[&str], case: &str, exit: i32) -> (String, String) {
        let log = self.0.join("log");
        fs::write(&log, "").unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_zmx-picker"))
            .arg("doctor")
            .args(args)
            .env_clear()
            .env("PATH", &self.0)
            .env("HOME", &self.0)
            .env("ZMX_PICKER_HOSTS", "there,other,-bad,bad@other,127.0.0.1")
            .env("ZMX_SESSION_PREFIX", "private")
            .env("CASE", case)
            .output()
            .unwrap();
        let report = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.status.code(), Some(exit), "{report}");
        assert!(!report.contains("private") && !report.contains('\x1b'));
        (report, fs::read_to_string(log).unwrap())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn remote_doctor_only_reads_the_requested_target() {
    let (report, log) = Fixture::new().run(&["there"], "ok", 0);
    assert!(report.contains("SSH: confirmed") && report.contains("uptime: 1530 min"));
    assert!(report.contains("0 visible sessions") && report.contains("0 observed chats"));
    assert!(report.contains("passive HTTP /style.css (not chat health): HTTP 200"));
    assert_eq!(log.lines().count(), 6);
    assert_eq!(log.matches("ssh ").count(), 3);
    for line in log.lines().filter(|s| s.starts_with("ssh ")) {
        for required in [
            "-T",
            "BatchMode=yes",
            "StrictHostKeyChecking=yes",
            "ForwardAgent=no",
            "ControlPath=none",
            "-- there ",
        ] {
            assert!(line.contains(required), "{line}");
        }
    }
    assert!(log.lines().any(|s| s == "curl -q --silent --noproxy * --max-redirs 0 --output /dev/null --write-out %{http_code} --resolve there:8444:100.64.0.2 http://there:8444/style.css"));
}

#[test]
fn local_doctor_uses_local_socket_and_raw_list_without_ssh() {
    let fixture = Fixture::new();
    let dir = fixture.0.join(".local/state/zmx-threads");
    fs::create_dir_all(&dir).unwrap();
    let listener = UnixListener::bind(dir.join("patina-v1.sock")).unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut line = String::new();
        BufReader::new(&stream).read_line(&mut line).unwrap();
        assert_eq!(line, "{\"op\":\"local\"}\n");
        stream
            .write_all(
                b"{\"name\":\"here\",\"local\":true,\"state\":\"Reachable\",\"sessions\":[]}\n",
            )
            .unwrap();
    });
    let (report, log) = fixture.run(&["here"], "ok", 0);
    server.join().unwrap();
    assert!(report.contains("SSH: not applicable (local)"));
    assert!(log.contains("zmx list") && !log.contains("ssh "));
    assert!(log.contains("--resolve here:8444:100.64.0.1 http://here:8444/style.css"));
}

#[test]
fn invalid_targets_cannot_start_probes() {
    let fixture = Fixture::new();
    for args in [
        &[][..],
        &["there", "other"],
        &["unlisted"],
        &["-bad"],
        &["bad@other"],
        &["127.0.0.1"],
        &["there;id"],
    ] {
        let (report, log) = fixture.run(args, "ok", 2);
        assert!(report.contains("usage:"));
        assert!(log.is_empty() || log == "hostname -s\n");
    }
}

#[test]
fn healthy_session_can_have_error_and_status_labels() {
    let (report, _) = Fixture::new().run(&["there"], "labelled", 0);
    assert!(report.contains("direct ZMX: 1 visible sessions; eligible fresh Pi: unknown"));
}

#[test]
fn successful_list_with_socket_errors_never_reports_partial_counts() {
    let fixture = Fixture::new();
    for case in ["timeout", "stale", "mixed-timeout", "mixed-stale"] {
        let (report, _) = fixture.run(&["there"], case, 1);
        assert!(report.contains("direct ZMX: unknown (malformed or incomplete listing)"));
        assert!(!report.contains("visible sessions") && !report.contains("eligible fresh Pi"));
        assert!(report.contains("SSH: confirmed") && report.contains("0 observed chats"));
    }
}

#[test]
fn failed_probes_never_become_empty_counts_or_bridge_diagnoses() {
    let fixture = Fixture::new();
    let (report, _) = fixture.run(&["there"], "malformed", 1);
    assert!(report.contains("SSH: confirmed") && report.contains("uptime: unknown"));
    assert!(report.contains("direct ZMX: unknown") && report.contains("discovery unavailable"));
    assert!(!report.contains("0 observed chats") && !report.contains("bridge"));
    assert!(report.contains("HTTP 302"));
    let (report, _) = fixture.run(&["there"], "refused", 1);
    assert!(report.contains("SSH: not confirmed") && report.contains("255"));
    assert!(report.contains("HTTP 200"));
    let (report, log) = fixture.run(&["there"], "ambiguous", 1);
    assert!(report.contains("no unique Tailscale destination") && !log.contains("curl"));
}
