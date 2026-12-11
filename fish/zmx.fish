set -g __zmx_tracked_envs DISPLAY,SSH_AUTH_SOCK,SSH_AGENT_PID,SSH_CONNECTION,WINDOWID,XAUTHORITY,KITTY_LISTEN_ON,KITTY_PID,KITTY_WINDOW_ID,ZMX_MURDER_TOKEN

function __zmx_murder_dir
  if set -q ZMX_DIR
    printf '%s/murder\n' "$ZMX_DIR"
  else if set -q XDG_RUNTIME_DIR
    printf '%s/zmx-murder\n' "$XDG_RUNTIME_DIR"
  else
    set -l runtime_dir /tmp
    if set -q TMPDIR
      set runtime_dir (string trim -r -c / -- "$TMPDIR")
    end
    printf '%s/zmx-murder-%s\n' "$runtime_dir" (id -u)
  end
end

function __zmx_terminate_shell
  command kill -TERM "$fish_pid"
end

function __zmx_attach
  set -l session $argv[1]
  set -l attach_arguments "$session"
  if test "$argv[2]" = true
    set attach_arguments --labels startup_ephemeral=1 "$session"
    set -fx ZMX_STARTUP_EPHEMERAL 1
  end
  set -l token "$fish_pid-"(random)"-"(random)"-"(date +%s)
  set -l murder_dir (__zmx_murder_dir)
  set -l marker "$murder_dir/$token"

  command mkdir -p -- "$murder_dir"
  command chmod 700 "$murder_dir"
  command rm -f -- "$marker"

  env \
    ZMX_MURDER_TOKEN="$token" \
    ZMX_TRACK_ENV="$__zmx_tracked_envs" \
    ZMX_SESSION_PREFIX= \
    zmx attach $attach_arguments
  set -l attach_status $status
  set -l sessions (env ZMX_SESSION_PREFIX= zmx list --short 2>/dev/null)

  if test -e "$marker"
    command rm -f -- "$marker"
    __zmx_terminate_shell
  end

  if not contains -- "$session" $sessions
    __zmx_terminate_shell
  end

  return $attach_status
end

function __zmx_promote_startup_session_on_command --on-event fish_preexec
  if not set -q ZMX_SESSION ZMX_STARTUP_EPHEMERAL
    if set -q ZMX_SESSION
      functions --erase __zmx_promote_startup_session_on_command
    end
    return
  end

  env ZMX_SESSION_PREFIX= zmx set . startup_ephemeral=
  if test $status -ne 0
    echo "zmx: could not preserve startup session '$ZMX_SESSION'" >&2
    return
  end

  set -e ZMX_STARTUP_EPHEMERAL
  functions --erase __zmx_promote_startup_session_on_command
end

function __zmx-cycle
  if not set -q ZMX_SESSION
    echo "zmx: not inside a zmx session" >&2
    return 1
  end

  set -l sessions (zmx list --short 2>/dev/null)
  set -l current_index (contains -i -- "$ZMX_SESSION" $sessions)
  if test -z "$current_index"
    echo "zmx: current session '$ZMX_SESSION' is not active" >&2
    return 1
  end

  if test (count $sessions) -eq 1
    return 0
  end

  set -l target_index
  switch $argv[1]
    case next
      set target_index (math "$current_index % "(count $sessions)" + 1")
    case prev
      set target_index (math "($current_index - 2 + "(count $sessions)") % "(count $sessions)" + 1")
    case '*'
      echo "zmx: expected next or prev" >&2
      return 2
  end

  set -l murder_token (env ZMX_SESSION_PREFIX= zmx print-env . ZMX_MURDER_TOKEN 2>/dev/null)
  env \
    ZMX_MURDER_TOKEN="$murder_token" \
    ZMX_TRACK_ENV="$__zmx_tracked_envs" \
    ZMX_SESSION_PREFIX= \
    zmx attach "$sessions[$target_index]"
end

function __zmx-picker-clear-viewport
  printf '\033[2J\033[H'
end

function __zmx-picker-pi-marker
  set -l state $argv[1]
  set -l pid $argv[2]
  set -l heartbeat $argv[3]
  set -l observed_at $argv[4]

  if not contains -- "$state" working waiting
    printf '  '
    return
  end
  if not string match -qr '^[1-9][0-9]*$' -- "$pid"
    printf '  '
    return
  end
  if not string match -qr '^[0-9]+$' -- "$heartbeat"; or not string match -qr '^[0-9]+$' -- "$observed_at"
    printf '  '
    return
  end

  set -l age (math "$observed_at - $heartbeat")
  if test "$age" -lt -5; or test "$age" -gt 30
    printf '  '
    return
  end

  if test "$state" = working
    printf '… '
  else
    printf '! '
  end
end

function __zmx-picker-host-rows
  set -l anchor $argv[1]
  set -l current_host $argv[2]
  set -l host $argv[3]
  set -l preview_directory $argv[4]
  set -l observed_at (date +%s)

  set -l sessions
  if test "$host" = "$current_host"
    set sessions (env ZMX_SESSION_PREFIX= zmx list 2>/dev/null)
  else
    set sessions (
      ssh \
        -o BatchMode=yes \
        -o ConnectTimeout=3 \
        -o ControlMaster=auto \
        -o ControlPersist=60 \
        -o "ControlPath=$ZMX_SELECT_CONTROL_PATH" \
        "$host" \
        env ZMX_SESSION_PREFIX= zmx list 2>/dev/null
    )
  end
  set -l list_status $status
  if test $list_status -ne 0
    return $list_status
  end

  set -l absent_rows
  set -l waiting_rows
  set -l working_rows
  for metadata in $sessions
    set -l session (string match -r -g 'name=([^\t]+)' -- "$metadata")
    if test -z "$session"
      continue
    end

    set -l label (string match -r -g '(?:^|\t)title=([^\t]*)' -- "$metadata")
    if test -z "$label"
      set label $session
    end

    set -l key "$host/$session"
    set -l selection_marker '  '
    if test "$key" = "$anchor"
      set selection_marker '→ '
    end

    set -l pi_state (string match -r -g '(?:^|\t)pi_state=([^\t]*)' -- "$metadata")
    set -l pi_pid (string match -r -g '(?:^|\t)pi_pid=([^\t]*)' -- "$metadata")
    set -l pi_heartbeat (string match -r -g '(?:^|\t)pi_heartbeat=([^\t]*)' -- "$metadata")
    set -l pi_marker (__zmx-picker-pi-marker "$pi_state" "$pi_pid" "$pi_heartbeat" "$observed_at")

    set -l encoded_session (printf '%s' "$session" | base64 | string join '')
    set -l preview_file
    if test -n "$preview_directory"
      set -l preview_key (string replace -a / _ -- "$encoded_session")
      set preview_file "$preview_directory/$preview_key"
    end
    set -l row (printf '%s\t%s\t%s\t%s%s%s\t%s\t%s' "$host" "$session" "$encoded_session" "$selection_marker" "$pi_marker" "$label" "$preview_file" "$label")
    switch "$pi_marker"
      case '! '
        set -a waiting_rows "$row"
      case '… '
        set -a working_rows "$row"
      case '*'
        set -a absent_rows "$row"
    end
  end

  for row in $absent_rows $waiting_rows $working_rows
    printf '%s\n' "$row"
  end
end

function __zmx-picker-status-row
  set -l host $argv[1]
  set -l state $argv[2]
  set -l session_count $argv[3]

  switch "$state"
    case local
      printf '%s\t\t\t%s: local · %s sessions\n' "$host" "$host" "$session_count"
    case reachable
      printf '%s\t\t\t%s: reachable · %s sessions\n' "$host" "$host" "$session_count"
    case unreachable
      printf '%s\t\t\t%s: unreachable\n' "$host" "$host"
    case connecting
      printf '%s\t\t\t%s: connecting\n' "$host" "$host"
  end
end

function __zmx-picker-reload
  set -l reload_command $argv[1]
  set -l socket $argv[2]

  for attempt in (seq 20)
    if curl \
        --silent \
        --fail \
        --unix-socket "$socket" \
        http://localhost \
        --data-binary "reload-sync($reload_command)+refresh-preview" \
        >/dev/null 2>&1
      return
    end
    sleep 0.05
  end
end

function __zmx-picker-refresh-host
  set -l anchor $argv[1]
  set -l current_host $argv[2]
  set -l host $argv[3]
  set -l row_file $argv[4]
  set -l status_file $argv[5]
  set -l reload_command $argv[6]
  set -l socket $argv[7]
  set -l preview_directory $argv[8]
  set -l temporary_rows "$row_file.$fish_pid"
  set -l temporary_status "$status_file.$fish_pid"

  if test -n "$preview_directory"
    command mkdir -p -m 700 "$preview_directory"
  end

  __zmx-picker-host-rows "$anchor" "$current_host" "$host" "$preview_directory" >"$temporary_rows"
  set -l list_status $status
  set -l session_count (string split \n <"$temporary_rows" | string match -r '.+' | count)
  if test $list_status -eq 0
    set -l host_state reachable
    if test "$host" = "$current_host"
      set host_state local
    end
    __zmx-picker-status-row "$host" "$host_state" "$session_count" >"$temporary_status"
  else
    __zmx-picker-status-row "$host" unreachable >"$temporary_status"
  end

  set -l changed false
  if not command cmp -s "$temporary_rows" "$row_file"
    command mv "$temporary_rows" "$row_file"
    set changed true
  else
    command rm "$temporary_rows"
  end
  if not command cmp -s "$temporary_status" "$status_file"
    command mv "$temporary_status" "$status_file"
    set changed true
  else
    command rm "$temporary_status"
  end
  if test "$changed" = true
    __zmx-picker-reload "$reload_command" "$socket"
  end
  return $list_status
end

function __zmx-picker-refresh-previews
  set -l anchor $argv[1]
  set -l host $argv[2]
  set -l row_file $argv[3]
  set -l socket $argv[4]
  set -l preview_lines $argv[5]
  set -l rows (string split \n <"$row_file" | string match -r '.+')
  set -l prioritized_rows
  set -l remaining_rows

  for row in $rows
    set -l fields (string split \t -- "$row")
    if test "$fields[1]/$fields[2]" = "$anchor"
      set -a prioritized_rows "$row"
    else
      set -a remaining_rows "$row"
    end
  end

  for row in $prioritized_rows $remaining_rows
    set -l fields (string split \t -- "$row")
    set -l encoded_session $fields[3]
    set -l preview_file $fields[5]
    if test -z "$preview_file"; or test -e "$preview_file"
      continue
    end

    set -l temporary_preview "$preview_file.$fish_pid"
    set -l remote_command "
      set session (printf '%s' '$encoded_session' | base64 --decode)
      env ZMX_SESSION_PREFIX= zmx history \"\$session\" | tail -n '$preview_lines'
      exit \$pipestatus[1]
    "
    ssh \
      -o BatchMode=yes \
      -o ConnectTimeout=3 \
      -o ControlMaster=auto \
      -o ControlPersist=60 \
      -o "ControlPath=$ZMX_SELECT_CONTROL_PATH" \
      "$host" \
      "$remote_command" >"$temporary_preview" 2>&1
    if test $status -ne 0
      printf 'Could not load preview from %s.\n' "$host" >"$temporary_preview"
    end
    command mv "$temporary_preview" "$preview_file"
    curl \
      --silent \
      --fail \
      --unix-socket "$socket" \
      http://localhost \
      --data-binary refresh-preview \
      >/dev/null 2>&1
  end
end

function __zmx-picker-watch-host
  set -l anchor $argv[1]
  set -l current_host $argv[2]
  set -l host $argv[3]
  set -l row_file $argv[4]
  set -l status_file $argv[5]
  set -l reload_command $argv[6]
  set -l socket $argv[7]
  set -l preview_directory $argv[8]
  set -l preview_lines $argv[9]

  while true
    __zmx-picker-refresh-host \
      "$anchor" \
      "$current_host" \
      "$host" \
      "$row_file" \
      "$status_file" \
      "$reload_command" \
      "$socket" \
      "$preview_directory"
    set -l refresh_status $status
    if test $refresh_status -eq 0; and test "$host" != "$current_host"
      __zmx-picker-refresh-previews "$anchor" "$host" "$row_file" "$socket" "$preview_lines"
    end
    sleep 2
  end
end

function __zmx-picker-close-session
  set -l anchor $argv[1]
  set -l current_host $argv[2]
  set -l host $argv[3]
  set -l encoded_session $argv[4]
  set -l row_directory $argv[5]
  set -l reload_command $argv[6]
  set -l socket $argv[7]
  set -l preview_lines $argv[8]
  set -l preview_directory
  if test "$host" != "$current_host"
    set preview_directory "$row_directory/$host.previews"
  end

  if test -z "$encoded_session"
    return
  end

  set -l session (printf '%s' "$encoded_session" | base64 --decode)
  set -l kill_status
  if test "$host" = "$current_host"
    env ZMX_SESSION_PREFIX= zmx kill "$session"
    set kill_status $status
  else
    set -l remote_command "set session (printf '%s' '$encoded_session' | base64 --decode); env ZMX_SESSION_PREFIX= zmx kill \"\$session\""
    ssh \
      -o BatchMode=yes \
      -o ConnectTimeout=3 \
      -o ControlMaster=auto \
      -o ControlPersist=60 \
      -o "ControlPath=$ZMX_SELECT_CONTROL_PATH" \
      "$host" \
      "$remote_command"
    set kill_status $status
  end

  if test $kill_status -ne 0
    return $kill_status
  end

  __zmx-picker-refresh-host \
    "$anchor" \
    "$current_host" \
    "$host" \
    "$row_directory/$host.rows" \
    "$row_directory/$host.status" \
    "$reload_command" \
    "$socket" \
    "$preview_directory" \
    "$preview_lines"
end

function __zmx-new-session-name
  set -l prefix $argv[1]
  set -l sessions $argv[2..]
  set -l base (env LC_ALL=C date '+%d %b %y %H:%M' | string lower)
  set -l session $base
  set -l suffix 2

  while contains -- "$prefix$session" $sessions
    set session "$base ($suffix)"
    set suffix (math $suffix + 1)
  end

  printf '%s\n' "$session"
end

function zmx-new
  argparse 'e/ephemeral' -- $argv
  or return

  set -l session $argv[1]
  set -l prefix "$ZMX_SESSION_PREFIX"
  if test -z "$session"
    set -l sessions (env ZMX_SESSION_PREFIX= zmx list --short 2>/dev/null)
    set session (__zmx-new-session-name "$prefix" $sessions)
  end
  set -l effective_session "$prefix$session"
  set -l startup_ephemeral false
  if set -q _flag_ephemeral
    set startup_ephemeral true
  end

  set -g __zmx_selected_session (hostname -s)"/$effective_session"
  __zmx_attach "$effective_session" "$startup_ephemeral"
end

function zmx-murder
  if not set -q ZMX_SESSION
    echo 'zmx: not inside a zmx session' >&2
    return 1
  end

  set -l token (env ZMX_SESSION_PREFIX= zmx print-env . ZMX_MURDER_TOKEN 2>/dev/null)
  if test $status -ne 0; or test -z "$token"
    echo 'zmx: this client predates zmx-murder; attach from a fresh shell' >&2
    return 1
  end

  set -l murder_dir (__zmx_murder_dir)
  set -l marker "$murder_dir/$token"
  command mkdir -p -- "$murder_dir"
  command chmod 700 "$murder_dir"
  printf '' >"$marker"

  env ZMX_SESSION_PREFIX= zmx kill "$ZMX_SESSION"
  set -l kill_status $status
  if test $kill_status -ne 0
    command rm -f -- "$marker"
  end
  return $kill_status
end

function zmx-next
  __zmx-cycle next
end

function zmx-prev
  __zmx-cycle prev
end

function __zmx-picker-attach-selected
  set -l anchor $argv[1]
  set -l current_host $argv[2]
  set -l host $argv[3]
  set -l session $argv[4]
  set -l selected_session "$host/$session"

  if test -n "$anchor"; and test "$selected_session" != "$anchor"
    set -l anchor_fields (string split -m 1 / -- "$anchor")
    if test "$anchor_fields[1]" = "$current_host"
      set -l anchor_session "$anchor_fields[2]"
      set -l local_sessions (env ZMX_SESSION_PREFIX= zmx list 2>/dev/null)
      if test $status -eq 0
        for metadata in $local_sessions
          set -l candidate (string match -r -g 'name=([^\t]+)' -- "$metadata")
          if test "$candidate" != "$anchor_session"
            continue
          end

          set -l clients (string match -r -g '(?:^|\t)clients=([0-9]+)' -- "$metadata")
          set -l ephemeral (string match -r -g '(?:^|\t)startup_ephemeral=([^\t]*)' -- "$metadata")
          set -l title (string match -r -g '(?:^|\t)title=([^\t]+)' -- "$metadata")
          set -l pi_state (string match -r -g '(?:^|\t)pi_state=([^\t]+)' -- "$metadata")
          if test "$clients" = 0; and test "$ephemeral" = 1; and test -z "$title"; and test -z "$pi_state"
            env ZMX_SESSION_PREFIX= zmx kill "$anchor_session"
          end
          break
        end
      end
    end
  end

  set -g __zmx_selected_session "$selected_session"
  if test "$host" = "$current_host"
    __zmx_attach "$session"
    return $status
  end

  set -l encoded_session (printf '%s' "$session" | base64 | string join '')
  set -l control_path "/tmp/zmx-picker-"(id -u)'-%C'
  if set -q ZMX_SELECT_CONTROL_PATH
    set control_path "$ZMX_SELECT_CONTROL_PATH"
  end
  set -l session_ended_status 200
  set -l token "$fish_pid-"(random)"-"(random)"-"(date +%s)
  set -l remote_command "
    set session (printf '%s' '$encoded_session' | base64 --decode)
    if set -q ZMX_DIR
      set murder_dir \"\$ZMX_DIR/murder\"
    else if set -q XDG_RUNTIME_DIR
      set murder_dir \"\$XDG_RUNTIME_DIR/zmx-murder\"
    else
      set runtime_dir /tmp
      if set -q TMPDIR
        set runtime_dir (string trim -r -c / -- \"\$TMPDIR\")
      end
      set murder_dir \"\$runtime_dir/zmx-murder-\"(id -u)
    end
    set marker \"\$murder_dir/$token\"
    command mkdir -p -- \"\$murder_dir\"
    command chmod 700 \"\$murder_dir\"
    command rm -f -- \"\$marker\"

    env \\
      ZMX_MURDER_TOKEN='$token' \\
      ZMX_TRACK_ENV='$__zmx_tracked_envs' \\
      ZMX_SESSION_PREFIX= \\
      zmx attach \"\$session\"
    set attach_status \$status
    set sessions (env ZMX_SESSION_PREFIX= zmx list --short 2>/dev/null)

    if test -e \"\$marker\"
      command rm -f -- \"\$marker\"
      exit $session_ended_status
    end

    if not contains -- \"\$session\" \$sessions
      exit $session_ended_status
    end

    exit \$attach_status
  "
  ssh \
    -t \
    -o BatchMode=yes \
    -o ConnectTimeout=3 \
    -o ControlMaster=auto \
    -o ControlPersist=60 \
    -o "ControlPath=$control_path" \
    "$host" \
    "$remote_command"
  set -l attach_status $status

  if test $attach_status -eq $session_ended_status
    __zmx_terminate_shell
  end

  return $attach_status
end

function __zmx-select-tui
  set -l anchor $argv[1]
  set -l current_host (hostname -s)
  set -l result_file (mktemp)
  if test $status -ne 0
    echo 'zmx: could not create picker result file' >&2
    return 1
  end

  zmx-picker --anchor "$anchor" --result-file "$result_file"
  set -l picker_status $status
  set -l selected (string split \n -- (string collect <"$result_file"))
  command rm -f "$result_file"
  if test $picker_status -ne 0
    return $picker_status
  end
  if test (count $selected) -lt 2
    return 130
  end

  __zmx-picker-attach-selected "$anchor" "$current_host" "$selected[1]" "$selected[2]"
end

function zmx-select
  if set -q ZMX_SESSION
    env ZMX_SESSION_PREFIX= zmx detach
    return $status
  end

  if command -sq zmx-picker; and test "$ZMX_PICKER" != fzf
    __zmx-select-tui $argv
    return $status
  end

  set -l current_host (hostname -s)
  set -l hosts alpha kikir nemesis
  if not contains -- "$current_host" $hosts
    set -p hosts "$current_host"
  end
  set -lx ZMX_SELECT_CONTROL_PATH "/tmp/zmx-select-"(id -u)'-%C'
  set -l anchor $argv[1]
  set -l preview_lines (tput lines 2>/dev/null)
  if not string match -qr '^[1-9][0-9]*$' -- "$preview_lines"
    set preview_lines 24
  end

  while true
    set -l local_rows (__zmx-picker-host-rows "$anchor" "$current_host" "$current_host")
    set -l anchor_label "$anchor"
    for row in $local_rows
      set -l fields (string split \t -- "$row")
      set -l session_key "$fields[1]/$fields[2]"
      if test "$session_key" = "$anchor"
        set anchor_label "$fields[6]"
      end
    end

    set -l header 'Enter: attach/new | Ctrl-R: rename | Ctrl-D: close | Esc/Ctrl-C: cancel'
    if test -n "$anchor"
      set header "Current: $anchor_label | Esc: return | Enter: attach/new | Ctrl-R: rename | Ctrl-D: close | Ctrl-C: cancel"
    end

    set -l row_directory (mktemp -d)
    if test $status -ne 0
      echo 'zmx: could not create picker row directory' >&2
      return 1
    end

    set -l display_files
    set -l display_hosts $current_host
    for host in $hosts
      if test "$host" != "$current_host"
        set -a display_hosts $host
      end
    end
    for host in $display_hosts
      set -l row_file "$row_directory/$host.rows"
      set -l status_file "$row_directory/$host.status"
      set -a display_files "$status_file" "$row_file"
      printf '' >"$row_file"
      if test "$host" = "$current_host"
        __zmx-picker-status-row "$host" local (count $local_rows) >"$status_file"
      else
        __zmx-picker-status-row "$host" connecting >"$status_file"
      end
    end
    if test (count $local_rows) -gt 0
      printf '%s\n' $local_rows >"$row_directory/$current_host.rows"
    end

    set -l worker_file "$row_directory/worker.fish"
    functions --no-details \
      __zmx-picker-pi-marker \
      __zmx-picker-host-rows \
      __zmx-picker-status-row \
      __zmx-picker-reload \
      __zmx-picker-refresh-host \
      __zmx-picker-refresh-previews \
      __zmx-picker-watch-host \
      __zmx-picker-close-session \
      >"$worker_file"
    printf '
switch $argv[1]
  case watch
    __zmx-picker-watch-host $argv[2..]
  case close
    __zmx-picker-close-session $argv[2..]
end
' >>"$worker_file"

    set -l socket "$row_directory/fzf.sock"
    set -l reload_command (string join ' ' cat $display_files)
    set -l close_command (
      string join ' ' \
        fish \
        (string escape -- "$worker_file") \
        close \
        (string escape -- "$anchor") \
        (string escape -- "$current_host") \
        '{1}' \
        '{3}' \
        (string escape -- "$row_directory") \
        (string escape -- "$reload_command") \
        (string escape -- "$socket") \
        (string escape -- "$preview_lines")
    )
    set -l watch_pids
    for host in $display_hosts
      set -l preview_directory
      if test "$host" != "$current_host"
        set preview_directory "$row_directory/$host.previews"
      end
      fish "$worker_file" \
        watch \
        "$anchor" \
        "$current_host" \
        "$host" \
        "$row_directory/$host.rows" \
        "$row_directory/$host.status" \
        "$reload_command" \
        "$socket" \
        "$preview_directory" \
        "$preview_lines" &
      set -a watch_pids $last_pid
    end

    set -l output (
      command cat $display_files |
        fzf \
          --listen-unsafe="$socket" \
          --with-shell='sh -c' \
          --track \
          --id-nth=1,2 \
          --print0 \
          --expect=ctrl-r,esc \
          --bind="ctrl-d:execute-silent($close_command)" \
          --cycle \
          --delimiter='\t' \
          --with-nth=4 \
          --height=80% \
          --reverse \
          --prompt='zmx> ' \
          --header="$header" \
          --preview='host={1}; encoded_session={3}; preview_file={5}; preview_lines=${FZF_PREVIEW_LINES:-24}; if [ -z "$encoded_session" ]; then printf "Enter to create a new session on %s\n" "$host"; else session="$(printf "%s" "$encoded_session" | base64 --decode)"; if [ "$host" = "$(hostname -s)" ]; then env ZMX_SESSION_PREFIX= zmx history "$session" | tail -n "$preview_lines"; elif [ -f "$preview_file" ]; then tail -n "$preview_lines" "$preview_file"; else printf "Loading preview from %s…\n" "$host"; fi; fi' \
          --preview-window=right,60%,follow |
        string split0
    )

    for watch_pid in $watch_pids
      kill "$watch_pid" 2>/dev/null
    end
    command rm -rf "$row_directory"

    if test (count $output) -eq 0
      return 130
    end

    set -l key
    set -l row $output[-1]
    if test (count $output) -ge 2; and contains -- "$output[1]" ctrl-r esc
      set key $output[1]
    end

    set -l fields (string split \t -- "$row")
    set -l host $fields[1]
    set -l session $fields[2]

    if test "$key" = esc
      if test -z "$anchor"
        return 130
      end

      set -l anchor_fields (string split -m 1 / -- "$anchor")
      set host $anchor_fields[1]
      set session $anchor_fields[2]
      set -l anchor_rows (__zmx-picker-host-rows '' "$current_host" "$host")
      set -l anchor_status $status
      if test $anchor_status -ne 0
        echo "zmx: could not reach current session host '$host'" >&2
        continue
      end

      set -l anchor_exists false
      for anchor_row in $anchor_rows
        set -l anchor_row_fields (string split \t -- "$anchor_row")
        if test "$anchor_row_fields[2]" = "$session"
          set anchor_exists true
          break
        end
      end
      if test "$anchor_exists" != true
        echo "zmx: current session '$anchor' no longer exists" >&2
        set anchor
        continue
      end
    else if test "$key" = ctrl-r
      if test -z "$session"
        echo 'zmx: select a session to rename' >&2
        continue
      end

      read --prompt-str='zmx title (empty clears): ' --local title
      set -l read_status $status
      __zmx-picker-clear-viewport
      if test $read_status -ne 0
        continue
      end

      set -l rename_output
      if test "$host" = "$current_host"
        set rename_output (env ZMX_SESSION_PREFIX= zmx set "$session" "title=$title" startup_ephemeral= 2>&1)
      else
        set -l encoded_session (printf '%s' "$session" | base64 | string join '')
        set -l encoded_title (printf '%s' "$title" | base64 | string join '')
        set -l remote_command "set session (printf '%s' '$encoded_session' | base64 --decode); set title (printf '%s' '$encoded_title' | base64 --decode); env ZMX_SESSION_PREFIX= zmx set \"\$session\" \"title=\$title\" startup_ephemeral="
        set rename_output (
          ssh \
            -o BatchMode=yes \
            -o ConnectTimeout=3 \
            -o ControlMaster=auto \
            -o ControlPersist=60 \
            -o "ControlPath=$ZMX_SELECT_CONTROL_PATH" \
            "$host" \
            "$remote_command" 2>&1
        )
      end
      if test $status -ne 0
        printf '%s\n' "$rename_output" >&2
        read --prompt-str='Press Enter to continue' --local ignored
        __zmx-picker-clear-viewport
      end
      continue
    end

    if test -z "$session"
      set -l session_rows (__zmx-picker-host-rows '' "$current_host" "$host")
      if test $status -ne 0
        echo "zmx: could not list sessions on $host" >&2
        continue
      end

      set -l session_names
      for session_row in $session_rows
        set -l session_fields (string split \t -- "$session_row")
        set -a session_names $session_fields[2]
      end
      set session (__zmx-new-session-name '' $session_names)
    end

    __zmx-picker-attach-selected "$anchor" "$current_host" "$host" "$session"
    return $status
  end
end

function __zmx_auto_attach --on-event fish_prompt
  functions --erase __zmx_auto_attach
  if set -q ZMX_SESSION; or set -q ZMX_NO_AUTO_ATTACH
    return
  end

  set -g __zmx_selected_session
  zmx-new --ephemeral
  if test $status -ne 0
    return
  end

  while true
    zmx-select "$__zmx_selected_session"
    if test $status -eq 130
      break
    end
  end
end
