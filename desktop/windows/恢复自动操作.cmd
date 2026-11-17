@echo off
chcp 65001 >nul
ssh -T DEPLOY_USER@SERVER_PRIVATE_IP python3 /PATH/TO/ruanruan/desktop/manual_control.py release
pause
