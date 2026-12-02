@echo off
rem ダブルクリックで Tello Connect を起動します（Windows 用）。
rem 最新版を取ってきて、必要なものを入れ、ブラウザを開きます。終了はこの画面で Ctrl+C。
chcp 65001 >nul
cd /d "%~dp0"

set PY=
where py >nul 2>nul && set PY=py -3
if not defined PY where python >nul 2>nul && set PY=python
if not defined PY (
  echo Python 3 が見つかりません。https://www.python.org/downloads/ から入れてから、もう一度開いてください。
  pause
  exit /b 1
)

if exist .git (
  where git >nul 2>nul && (
    echo 最新版を確認しています…
    git pull --ff-only || echo （最新版を取れませんでした。今あるままで起動します）
  )
)

if not exist .venv\Scripts\python.exe (
  echo はじめての準備をしています（少し時間がかかります）…
  %PY% -m venv .venv || (echo 準備に失敗しました & pause & exit /b 1)
)
.venv\Scripts\python.exe -m pip install -q --disable-pip-version-check -r requirements.txt || (echo 必要なものを入れられませんでした。ネットにつながっているか確認してください & pause & exit /b 1)

start "" cmd /c "timeout /t 2 >nul & start http://127.0.0.1:5050"
.venv\Scripts\python.exe app.py
pause
