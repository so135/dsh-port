@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo ================================================
echo  DeepSeek Harness 历史对话导出
echo ================================================
if not exist "%~dp0out" mkdir "%~dp0out"
set /p STAMP=输出文件名（回车用默认 dsh-bundle.zip）:
if "%STAMP%"=="" set STAMP=dsh-bundle.zip
python "%~dp0dsh-port.py" export -o "%~dp0out\%STAMP%"
echo.
echo 包已生成到: %~dp0out\%STAMP%
pause
