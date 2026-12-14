#!/usr/bin/env fish

set -l serializer (path resolve (path dirname (status filename))/rmpc-remote-command.fish)

function assert_equal
  set -l expected $argv[1]
  set -l actual $argv[2]
  set -l message $argv[3]
  if test "$actual" != "$expected"
    printf 'FAIL: %s\nexpected: <%s>\nactual:   <%s>\n' "$message" "$expected" "$actual" >&2
    exit 1
  end
end

set -l stub_directory (mktemp -d)
function cleanup --on-event fish_exit
  command rm -rf "$stub_directory"
end

printf '%s\n' \
  '#!/usr/bin/env fish' \
  "printf 'argc=<%s>\\n' (count \$argv)" \
  'for argument in $argv' \
  "  printf 'arg=<%s>\\n' \"\$argument\"" \
  'end' >"$stub_directory/rmpc"
chmod +x "$stub_directory/rmpc"

function run_serialized --argument-names serializer stub_directory
  set -e argv[1..2]
  set -l remote_command (fish "$serializer" $argv | string collect)
  env PATH="$stub_directory:$PATH" fish -c "$remote_command" | string collect
end

set -l interactive_command (fish "$serializer" | string collect)
assert_equal rmpc "$interactive_command" 'interactive launch has no synthetic arguments'
assert_equal 'argc=<0>' (run_serialized "$serializer" "$stub_directory") 'interactive launch executes rmpc without arguments'
set -l option_output (run_serialized "$serializer" "$stub_directory" --help | string collect)
assert_equal (string join \n 'argc=<1>' 'arg=<--help>' | string collect) "$option_output" 'ordinary options remain arguments'

set -l marker "$stub_directory/injected"
set -l semicolon_argument "; touch $marker"
set -l metacharacter_argument "\$HOME * ? [x] | & > $marker"
set -l command_substitution_argument "\$(touch $marker)"
set -l expected (string join \n \
  'argc=<6>' \
  'arg=<two words>' \
  "arg=<it's preserved>" \
  "arg=<$semicolon_argument>" \
  "arg=<$metacharacter_argument>" \
  "arg=<$command_substitution_argument>" \
  'arg=<>' | string collect)
set -l actual (run_serialized "$serializer" "$stub_directory" \
  'two words' \
  "it's preserved" \
  "$semicolon_argument" \
  "$metacharacter_argument" \
  "$command_substitution_argument" \
  '' | string collect)
assert_equal "$expected" "$actual" 'remote Fish parsing preserves argument boundaries and metacharacters'

if test -e "$marker"
  printf 'FAIL: serialized metacharacters executed a command\n' >&2
  exit 1
end

printf 'rmpc remote command tests passed\n'
