#!/usr/bin/env bash
WALLPAPER="$HOME/Pictures/wallpaper.png"

# hyprpaperのIPCが応答するようになるまで待つ(最大10秒)
for i in $(seq 1 50); do
  if hyprctl hyprpaper listloaded >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

hyprctl hyprpaper preload "$WALLPAPER"

# 今つながってる全モニターに設定(家でも学校でもそのまま動く)
for MON in $(hyprctl monitors -j | jq -r '.[].name'); do
  hyprctl hyprpaper wallpaper "$MON,$WALLPAPER"
done
