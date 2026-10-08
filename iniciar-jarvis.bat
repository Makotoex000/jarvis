@echo off
rem Abre o JARVIS como programa (janela propria, atalho global, gestos, bandeja).
rem O modo antigo, no navegador, continua em iniciar-jarvis-navegador.bat.
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
