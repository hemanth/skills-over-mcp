#!/usr/bin/env bash
#
# Mount `skills-over-mcp` as a read-only Linux FUSE filesystem via `openai/mcpfs`.
#
# Usage:
#   ./examples/mcpfs/mount-skills.sh [stdio|http] [MOUNT_DIR] [MCP_HTTP_URL]
#   ./examples/mcpfs/mount-skills.sh --demo [stdio|http] [MOUNT_DIR] [MCP_HTTP_URL]
#   ./examples/mcpfs/mount-skills.sh --unmount [MOUNT_DIR]
#
# Examples:
#   # 1. Local stdio:// mount (default, no separate server process needed)
#   ./examples/mcpfs/mount-skills.sh
#
#   # 2. Streamable HTTP mount (against a running `npm run server` or remote URL)
#   ./examples/mcpfs/mount-skills.sh http /tmp/skills-mcp http://localhost:3001/mcp
#
#   # 3. One-shot demo: mount -> ls / cat / rg / run tool -> unmount
#   ./examples/mcpfs/mount-skills.sh --demo
#
#   # 4. Unmount manually
#   ./examples/mcpfs/mount-skills.sh --unmount /tmp/skills-mcp

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

DEMO_MODE=0
UNMOUNT_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --demo)
      DEMO_MODE=1
      shift
      ;;
    --unmount)
      UNMOUNT_ONLY=1
      shift
      ;;
    -h|--help)
      sed -n '2,23p' "$0"
      exit 0
      ;;
    *)
      break
      ;;
  esac
done

unmount_dir() {
  local target="$1"
  if command -v fusermount3 >/dev/null 2>&1; then
    fusermount3 -u "$target" 2>/dev/null || true
  elif command -v fusermount >/dev/null 2>&1; then
    fusermount -u "$target" 2>/dev/null || true
  else
    umount "$target" 2>/dev/null || true
  fi
}

if [[ "$UNMOUNT_ONLY" -eq 1 ]]; then
  MOUNT_DIR="${1:-/tmp/skills-mcp}"
  echo "Unmounting ${MOUNT_DIR}..."
  unmount_dir "$MOUNT_DIR"
  echo "Done."
  exit 0
fi

MODE="${1:-stdio}"
MOUNT_DIR="${2:-/tmp/skills-mcp}"
MCP_HTTP_URL="${3:-${MCP_URL:-http://localhost:3001/mcp}}"
MCPFS_BIN="${MCPFS_BIN:-mcpfs-fusefs}"

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "error: openai/mcpfs requires Linux FUSE 3 (detected $(uname -s))." >&2
  echo "On macOS, run inside the included container recipe:" >&2
  echo "  docker build -f examples/mcpfs/Dockerfile.mcpfs -t skills-over-mcp-mcpfs ." >&2
  echo "  docker run --rm -it --device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor:unconfined skills-over-mcp-mcpfs" >&2
  exit 1
fi

if ! command -v "$MCPFS_BIN" >/dev/null 2>&1; then
  echo "error: '${MCPFS_BIN}' not found in PATH." >&2
  echo "Build it from https://github.com/openai/mcpfs or set MCPFS_BIN=/path/to/mcpfs-fusefs." >&2
  exit 1
fi

mkdir -p "$MOUNT_DIR"

run_demo_commands() {
  local mnt="$1"
  echo ""
  echo "==> Top-level mcpfs mount (${mnt})"
  ls -la "$mnt"

  local skills_root="${mnt}/skills"
  if [[ ! -d "$skills_root" && -d "${mnt}/resources" ]]; then
    skills_root="${mnt}/resources"
  fi

  echo ""
  echo "==> Listing mounted skills (${skills_root})"
  ls -la "$skills_root"

  if [[ -f "${skills_root}/git-workflow/SKILL.md" ]]; then
    echo ""
    echo "==> cat ${skills_root}/git-workflow/SKILL.md (first 20 lines)"
    head -n 20 "${skills_root}/git-workflow/SKILL.md"
  fi

  echo ""
  echo "==> Searching mounted skills for 'Conventional Commits'"
  if command -v rg >/dev/null 2>&1; then
    rg -n "Conventional Commits" "$skills_root" || true
  else
    grep -rn "Conventional Commits" "$skills_root" || true
  fi

  if [[ -x "${mnt}/tools/run_tests" ]]; then
    echo ""
    echo "==> Executing tool script: ${mnt}/tools/run_tests --suite unit"
    "${mnt}/tools/run_tests" --suite unit
  fi
}

mount_and_wait() {
  local pid=""
  if [[ "$MODE" == "stdio" ]]; then
    local server_cmd=()
    if [[ -f "${REPO_ROOT}/dist/server.js" ]]; then
      server_cmd=(node "${REPO_ROOT}/dist/server.js" --stdio)
    else
      server_cmd=(npx --prefix "$REPO_ROOT" tsx "${REPO_ROOT}/src/server.ts" --stdio)
    fi

    echo "Mounting skills-over-mcp (stdio://) at ${MOUNT_DIR}..."
    if [[ "$DEMO_MODE" -eq 1 ]]; then
      "$MCPFS_BIN" mount stdio:// "$MOUNT_DIR" -- "${server_cmd[@]}" &
      pid=$!
    else
      exec "$MCPFS_BIN" mount stdio:// "$MOUNT_DIR" -- "${server_cmd[@]}"
    fi
  elif [[ "$MODE" == "http" ]]; then
    echo "Mounting skills-over-mcp (${MCP_HTTP_URL}) at ${MOUNT_DIR}..."
    if [[ "$DEMO_MODE" -eq 1 ]]; then
      "$MCPFS_BIN" mount "$MCP_HTTP_URL" "$MOUNT_DIR" &
      pid=$!
    else
      exec "$MCPFS_BIN" mount "$MCP_HTTP_URL" "$MOUNT_DIR"
    fi
  else
    echo "error: unknown mode '${MODE}'. Expected 'stdio' or 'http'." >&2
    exit 1
  fi

  trap 'unmount_dir "$MOUNT_DIR"; kill "$pid" 2>/dev/null || true' EXIT INT TERM

  # Wait up to 10s for the FUSE mount to expose tools/ or skills/
  for _ in $(seq 1 40); do
    if [[ -d "${MOUNT_DIR}/tools" || -d "${MOUNT_DIR}/skills" || -d "${MOUNT_DIR}/resources" ]]; then
      break
    fi
    sleep 0.25
  done

  run_demo_commands "$MOUNT_DIR"

  echo ""
  echo "==> Unmounting ${MOUNT_DIR}"
  unmount_dir "$MOUNT_DIR"
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  trap - EXIT INT TERM
  echo "Demo complete."
}

mount_and_wait
