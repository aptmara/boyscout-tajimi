#!/usr/bin/env bash
# 日次バックアップをVPSのcronに登録する（デプロイのたびに実行しても重複しない）
# 失敗通知に使うDiscord Webhook URLを標準入力から受け取る
set -euo pipefail
umask 077

script="$(cd "$(dirname "$0")" && pwd)/daily-maintenance.sh"
backup_dir="$HOME/backups/boyscout-tajimi"
config_dir="$HOME/.config/boyscout-tajimi"
for tool in crontab pg_dump pg_restore psql; do
  command -v "$tool" > /dev/null || { echo "$tool が見つかりません。" >&2; exit 1; }
done

mkdir -p "$backup_dir" "$config_dir"
cat > "$config_dir/discord-webhook"

marker='# boyscout-tajimi daily-maintenance'
{
  crontab -l 2>/dev/null | grep -vF "$marker" || true
  echo "17 3 * * * bash $script > $backup_dir/daily.log 2>&1 $marker"
} | crontab -
echo "日次バックアップを登録しました: 毎日 3:17 ($(date +%Z))"
