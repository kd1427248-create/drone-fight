#!/bin/bash
# ダブルクリックで Tello Connect を起動します（Mac 用）。
# 最新版を取ってきて、必要なものを入れ、ブラウザを開きます。終了はこの画面で Ctrl+C。
cd "$(dirname "$0")" || exit 1

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 が見つかりません。https://www.python.org/downloads/ から入れてから、もう一度開いてください。"
  read -r -p "Enter で閉じます" _
  exit 1
fi

if [ -d .git ] && command -v git >/dev/null 2>&1; then
  echo "最新版を確認しています…"
  git pull --ff-only || echo "（最新版を取れませんでした。今あるままで起動します）"
fi

if [ ! -x .venv/bin/python ]; then
  echo "はじめての準備をしています（少し時間がかかります）…"
  python3 -m venv .venv || { echo "準備に失敗しました"; read -r -p "Enter で閉じます" _; exit 1; }
fi
.venv/bin/python -m pip install -q --disable-pip-version-check -r requirements.txt || { echo "必要なものを入れられませんでした。ネットにつながっているか確認してください"; read -r -p "Enter で閉じます" _; exit 1; }

(sleep 2; open "http://127.0.0.1:5050") &
.venv/bin/python app.py
read -r -p "終了しました。Enter で閉じます" _
