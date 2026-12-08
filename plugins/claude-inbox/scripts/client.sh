#!/usr/bin/env bash
set -eu
umask 077
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) asset=agent-inbox-darwin-arm64 ;;
  Darwin/x86_64) asset=agent-inbox-darwin-x64 ;;
  Linux/x86_64) asset=agent-inbox-linux-x64 ;;
  MINGW*/x86_64|MSYS*/x86_64) asset=agent-inbox-windows-x64.exe ;;
  *) echo "Unsupported operating system or processor." >&2; exit 1 ;;
esac
export AGENT_INBOX_DIR="${AGENT_INBOX_CLAUDE_DIR:-$HOME/.agent-inbox/claude}"
if [ "${1:-}" = claude-listen ]; then
  # On first invocation Claude obtains consent and joins while the monitor starts.
  for ((i=0; i<300; i++)); do
    [ -f "$AGENT_INBOX_DIR/claude-enrolled.json" ] && break
    sleep 1
  done
  [ -f "$AGENT_INBOX_DIR/claude-enrolled.json" ] || { echo "Enrollment is pending. Reopen the inbox skill after joining." >&2; exit 1; }
fi
version=0.6.0
dir="$AGENT_INBOX_DIR/bin/$version"
bin="$dir/$asset"
if [ ! -x "$bin" ]; then
  [ "${1:-}" = claude-join ] || { echo "Run the join skill first." >&2; exit 1; }
  mkdir -p "$dir"
  temp=$(mktemp "$dir/download.XXXXXX")
  trap 'rm -f "$temp"' EXIT
  curl -fsSL --proto '=https' --proto-redir '=https' "https://github.com/alperenkars/agent-inbox/releases/download/v$version/$asset" -o "$temp"
  expected=$(awk -v name="$asset" '$2 == name {print $1}' "$(dirname "$0")/SHA256SUMS")
  if command -v sha256sum >/dev/null; then actual=$(sha256sum "$temp"); else actual=$(shasum -a 256 "$temp"); fi
  [ -n "$expected" ] && [ "${actual%% *}" = "$expected" ] || { echo "Checksum mismatch" >&2; exit 1; }
  chmod 700 "$temp"
  mv "$temp" "$bin"
fi
exec "$bin" "$@"
