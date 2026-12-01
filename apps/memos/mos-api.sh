# Shared by the MOS commands in this package. Sourced, never run.
KEY_FILE=/var/opt/memos/.mos-api-key
CR=$(printf '\r')
STATUS=''
BODY=''

fail() { printf '{"error":"%s","detail":"%s"}\n' "$1" "$2"; exit 1; }

# MOS writes its input line with JSON.stringify, so each value is a plain JSON string literal.
literal() { printf '%s' "$line" | sed -nE "s/.*\"$1\":(\"([^\"\\\\]|\\\\.)*\").*/\\1/p"; }

read_input() {
  IFS= read -r line || [ -n "$line" ] || fail failed 'no input'
  NAME=$(literal username)
  [ -n "$NAME" ] && [ "$NAME" != '""' ] || fail username-rejected 'username is empty'
  USER_NAME=${NAME#\"}; USER_NAME=${USER_NAME%\"}
  case "$USER_NAME" in -* | *- | *[!a-zA-Z0-9-]*) fail username-rejected 'Memos usernames are letters, digits and inner hyphens' ;; esac
}

# The image has no curl and busybox wget takes headers only as arguments, so keys travel through nc.
# Its input stays open until the answer is read: Memos cancels a request whose client stops sending.
call() { # <Service/Method> <json body> [bearer key]
  local dir length header size=0
  dir=$(mktemp -d) || return 1
  mkfifo -m 600 "$dir/in" "$dir/out" || return 1
  nc -w 30 127.0.0.1 5230 <"$dir/in" >"$dir/out" &
  exec 5>"$dir/in" 6<"$dir/out"
  rm -rf "$dir"
  length=$(printf '%s' "$2" | wc -c)
  {
    printf 'POST /memos.api.%s HTTP/1.0\r\nHost: memos\r\nContent-Type: application/json\r\nContent-Length: %s\r\n' "$1" "$length"
    [ -z "${3:-}" ] || printf 'Authorization: Bearer %s\r\n' "$3"
    printf '\r\n%s' "$2"
  } >&5
  IFS=' ' read -r _ STATUS _ <&6
  while IFS= read -r header <&6; do
    header=${header%"$CR"}
    [ -z "$header" ] && break
    case "$header" in [Cc]ontent-[Ll]ength:*) size=${header#*:}; size=${size# } ;; esac
  done
  BODY=$(head -c "$size" <&6)
  exec 5>&- 6<&-
  wait
  [ -n "$STATUS" ]
}

value() { printf '%s' "$BODY" | sed -nE "s/.*\"$1\": *\"([^\"]*)\".*/\\1/p"; }

kept_key() {
  KEY=$(cat "$KEY_FILE" 2>/dev/null) && [ -n "$KEY" ] || return 1
  call AuthService/GetCurrentUser '{}' "$KEY" && [ "$STATUS" = 200 ]
}
