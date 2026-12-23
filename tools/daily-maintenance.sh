#!/usr/bin/env bash
# DBのバックアップと、保存期間を過ぎたお問い合わせの削除（VPS上で毎日実行）
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

file=""
finish() {
  local status=$?
  [[ -z "$file" ]] || rm -f -- "$file.tmp"
  local webhook="$HOME/.config/boyscout-tajimi/discord-webhook"
  if [[ "$status" != 0 && -s "$webhook" ]]; then
    # URLをプロセス一覧に出さないように、設定として標準入力から渡す
    printf 'url = "%s"\n' "$(cat "$webhook")" | curl -fsS --max-time 20 -K - -H 'Content-Type: application/json' \
      -d '{"content":"❌ サイトの日次バックアップに失敗しました。VPSの ~/backups/boyscout-tajimi/daily.log を確認してください。"}' || true
  fi
}
trap finish EXIT

BACKUP_DIR="${BACKUP_DIR:-$HOME/backups/boyscout-tajimi}"
BACKUP_KEEP_DAYS=14

if [[ -z "${DATABASE_URL:-}" ]]; then
  DATABASE_URL="$(node -p "require('dotenv').parse(require('fs').readFileSync('.env')).DATABASE_URL || ''")"
fi
if [[ "$DATABASE_URL" != postgres* ]]; then
  echo "PostgreSQLの DATABASE_URL が見つかりません。" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
file="$BACKUP_DIR/db-$(date +%Y%m%d-%H%M%S).dump"
pg_dump --format=custom --no-owner --file="$file.tmp" --dbname="$DATABASE_URL"
pg_restore --list "$file.tmp" > /dev/null
mv -- "$file.tmp" "$file"
echo "バックアップを保存しました: $(basename "$file") ($(stat -c %s "$file") bytes)"
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'db-*.dump' -mtime "+$BACKUP_KEEP_DAYS" -delete

# バックアップに成功した場合だけ、1年を過ぎたお問い合わせを削除する
deleted="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qAtc \
  "WITH d AS (DELETE FROM contacts WHERE created_at < now() - interval '1 year' RETURNING 1) SELECT count(*) FROM d")"
echo "保存期間（1年）を過ぎたお問い合わせを削除しました: ${deleted}件"
