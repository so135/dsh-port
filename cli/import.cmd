@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo ================================================
echo  DeepSeek Harness 历史对话导入
echo ================================================
echo 请先完全退出 DeepSeek Harness。
set /p BUNDLE=迁移包路径（可直接把 zip 拖进来）:
set BUNDLE=%BUNDLE:"=%
set /p CWD=目标工作区绝对路径（例如 D:\work\my-workspace）:
set CWD=%CWD:"=%
echo.
echo 即将导入：%BUNDLE%
echo 工作目录：%CWD%
set /p OK=继续？(y/N):
if /i not "%OK%"=="y" goto :eof
python "%~dp0dsh-port.py" import "%BUNDLE%" --cwd "%CWD%" --attach-workspace
echo.
echo 完成后重新打开 DeepSeek Harness 即可在侧栏看到历史会话。
pause
