!macro customUnInstall
  IfFileExists "$APPDATA\@woopos\desktop\woopos-local.sqlite" ask_woopos_backup 0
  IfFileExists "$APPDATA\Fadron WooPOS\woopos-local.sqlite" ask_woopos_backup skip_woopos_backup

  ask_woopos_backup:
    MessageBox MB_YESNO|MB_ICONQUESTION "Would you like to create a restorable encrypted backup of your WooPOS database before uninstalling?" IDNO skip_woopos_backup
    ExecWait '"$INSTDIR\Fadron WooPOS.exe" --uninstall-backup'

  skip_woopos_backup:
!macroend
